import { Worker } from 'worker_threads'
import {
  FilterInterface,
  EventEmitterInterface,
  WorkerMessage,
} from '../constants/types'
import {
  createFilterAsync as createFilter,
  deleteFilterAsync as deleteFilter,
  upsertFilterRunAsync as upsertFilterRun,
  getTableCountAsync,
  getProcessedSourceIdsAsync,
  deleteFilterRunAsync,
  countIdsUpToAsync,
} from '../main/dbAsync'
import { getWorkerExecArgv } from '../lib'
import { REPLAY_READING_FILTERS, traitsOf } from './filterTraits'

import { createSlices, type Slice } from './slices'

export default class Filter {
  id: string
  label: string
  type: string
  isProcessed: boolean
  params: Record<string, any>
  results: number | null
  inputId?: string
  lastRunMs?: number
  locked?: boolean
  private _activeSlices: Slice[] | null = null

  constructor(filterJSON: FilterInterface) {
    this.id = filterJSON.id
    this.label = filterJSON.label
    this.type = filterJSON.type
    this.isProcessed = filterJSON.isProcessed
    this.params = filterJSON.params
    this.results = filterJSON.results
    this.inputId = filterJSON.inputId
    this.lastRunMs = filterJSON.lastRunMs
    this.locked = filterJSON.locked === true ? true : undefined
  }

  async init(dbPath: string) {
    await createFilter(dbPath, this.id)
  }

  async delete(dbPath: string) {
    await deleteFilter(dbPath, this.id)
  }

  getWorkerStatus(): Array<{
    workerId: number
    completed: number
    total: number
  }> | null {
    if (!this._activeSlices) return null
    return this._activeSlices.map((s, i) => ({
      workerId: i,
      completed: s.completed,
      total: s.top - s.bottom + 1,
    }))
  }

  async run3(
    dbPath: string,
    prevTableId: string,
    numFilterThreads: number,
    eventEmitter: EventEmitterInterface,
    abortSignal?: AbortSignal,
    options?: {
      resume?: boolean
      resumeFromProgress?: number
      /**
       * Append run (appendRun.ts): read only the input rows with an id above this, and add
       * their results to the ones already there (nothing is cleared).
       */
      afterInputId?: number
      /** Replay library folder, for the detector cache (detectionCache.ts). */
      libraryFolder?: string
    },
  ): Promise<{
    terminated: boolean
    // The run could not do its work (e.g. a resume that couldn't start).
    // Never mark such a run processed.
    failed?: boolean
    errors: string[]
    logs?: string[]
    lastProgress?: number
    missing?: number
    corrupt?: number
    examples?: string[]
    durationMs?: number
  }> {
    const startedAt = Date.now()
    // Lunar Database clips are added, not computed (clipSearch.ts): "running"
    // keeps them as they are.
    // A locked step's results are fixed (types.ts): running keeps them too.
    if (traitsOf(this.type).run === 'supplied' || this.locked) {
      this.isProcessed = true
      return { terminated: false, errors: [], durationMs: 0 }
    }
    // Sort, sample, range and dedupe depend on the whole input: a resume of a
    // partial run would append duplicates, so they start again from nothing.
    // Steps that need their whole input at once (sort, sample, range, dedupe) can't append.
    const append =
      typeof options?.afterInputId === 'number' &&
      !traitsOf(this.type).restartOnResume
    const resume =
      !append &&
      options?.resume === true &&
      !traitsOf(this.type).restartOnResume
    const prevResultsLength = await getTableCountAsync(dbPath, prevTableId)
    let maxFiles = prevResultsLength
    // An append run reads only the input rows after the ones already read: positions
    // skipped + 1 .. the end (new input rows always have larger ids).
    const skippedPositions = append
      ? await countIdsUpToAsync(dbPath, prevTableId, options!.afterInputId!)
      : 0
    if (append) maxFiles = Math.max(0, prevResultsLength - skippedPositions)

    if (
      !append &&
      this.params.maxFiles !== undefined &&
      this.params.maxFiles !== ''
    ) {
      const parsed = parseInt(this.params.maxFiles, 10)
      if (!Number.isNaN(parsed) && parsed >= 0) {
        maxFiles = Math.min(prevResultsLength, parsed)
      }
    }

    // Build skip set for resume mode
    let skipSourceIds: number[] = []
    if (resume) {
      try {
        skipSourceIds = await getProcessedSourceIdsAsync(dbPath, this.id)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          terminated: false,
          failed: true,
          errors: [`Resume failed: ${msg}`],
          logs: [],
        }
      }
    } else if (append) {
      // Append: keep every result there is (the table exists if the step ever ran).
      await createFilter(dbPath, this.id)
    } else {
      // Fresh run: clear the output table
      await deleteFilter(dbPath, this.id)
      await createFilter(dbPath, this.id)
    }

    // Record that this filter run is in progress
    try {
      await upsertFilterRun(
        dbPath,
        this.id,
        JSON.stringify(this.params),
        maxFiles,
      )
    } catch (err) {
      console.error('Failed to record filter run:', err)
    }

    if (maxFiles === 0) {
      this.isProcessed = true
      // Nothing new to add: no run is left in progress.
      if (append) await deleteFilterRunAsync(dbPath, this.id)
      return { terminated: false, errors: [] }
    }

    const minThreads = Math.max(1, numFilterThreads)
    // sort, randomSample and range must see the whole input on ONE worker: sort
    // needs a true global ordering, randomSample a uniform sample of the entire
    // set, and range counts global positions (N workers would each count from 1
    // within their own slice, so "clip 3050" would be meaningless).
    const threadCount = traitsOf(this.type).singleWorker
      ? 1
      : Math.min(minThreads, maxFiles)
    const slices = createSlices(maxFiles, threadCount, skippedPositions)
    this._activeSlices = slices
    const workerResults = new Array(slices.length).fill(0)
    const workerSkipped = new Array(slices.length).fill(0)
    let missing = 0
    let corrupt = 0
    const examples: string[] = []
    const workers: Worker[] = []
    const errors: string[] = []
    const logs: string[] = []
    let terminated = false
    let lastProgress = -1

    const abortHandler = () => {
      terminated = true
      workers.forEach((worker) => worker.terminate())
    }

    if (abortSignal) {
      abortSignal.addEventListener('abort', abortHandler)
      if (abortSignal.aborted) abortHandler()
    }

    // On resume, report existing result count so UI doesn't flash to zero
    let existingResultCount = 0
    if (resume) {
      try {
        existingResultCount = await getTableCountAsync(dbPath, this.id)
      } catch (_) {
        // non-critical
      }
    }
    // On resume, offset progress so counter starts from where it left off
    // Use the saved progress count (actual files processed), not skipSourceIds.length
    // (which only counts files that produced results)
    const progressOffset = resume ? (options?.resumeFromProgress ?? 0) : 0
    eventEmitter({
      current: progressOffset,
      total: maxFiles,
      newItemCount: existingResultCount,
    })

    try {
      const workerExecArgv = getWorkerExecArgv()
      const promises = slices.map((slice, i) => {
        // Slow I/O filters (edgeguard, actionStateFilter, etc.) load full .slp
        // frame data via SlippiGame.getFrames(), which can be 20-40 MB per file.
        // Worker threads default to a small heap (~48-64 MB) so we bump it.
        const resourceLimits = REPLAY_READING_FILTERS.has(this.type)
          ? { maxOldGenerationSizeMb: 1024 }
          : undefined

        const worker = new Worker(new URL('./Worker.ts', import.meta.url), {
          workerData: {
            dbPath,
            prevTableId,
            nextTableId: this.id,
            type: this.type,
            slice,
            params: this.params,
            skipSourceIds,
            libraryFolder: options?.libraryFolder,
          },
          stderr: true,
          ...(workerExecArgv ? { execArgv: workerExecArgv } : {}),
          ...(resourceLimits ? { resourceLimits } : {}),
        })

        workers.push(worker)

        return new Promise<void>((resolve) => {
          let workerDone = false

          // Heartbeat: if no progress/done message in 5 minutes, kill the worker
          const IDLE_TIMEOUT = 5 * 60 * 1000
          let idleTimer = setTimeout(onIdle, IDLE_TIMEOUT)
          function resetIdle() {
            clearTimeout(idleTimer)
            idleTimer = setTimeout(onIdle, IDLE_TIMEOUT)
          }
          function onIdle() {
            if (!workerDone && !terminated) {
              if (errors.length < 10)
                errors.push(`Worker ${i} timed out (no progress for 5 min)`)
              worker.terminate()
            }
          }

          worker.on('message', (e: WorkerMessage) => {
            if (e.type === 'progress') {
              resetIdle()
              slices[i].completed = e.current
              if (e.results !== undefined) workerResults[i] = e.results
              if (e.skipped !== undefined) workerSkipped[i] = e.skipped
              const totalCompleted = slices.reduce(
                (acc, s) => acc + s.completed,
                0,
              )
              if (totalCompleted !== lastProgress) {
                lastProgress = totalCompleted
                const totalResults =
                  existingResultCount + workerResults.reduce((a, b) => a + b, 0)
                // On resume: progress = saved offset + newly processed items
                // (totalCompleted - totalSkipped = items actually worked on)
                const totalSkipped = workerSkipped.reduce(
                  (a: number, b: number) => a + b,
                  0,
                )
                // Never past the total: a resumed run's saved offset counts
                // games that produced no output, which the skip list cannot.
                const displayProgress = Math.min(
                  maxFiles,
                  progressOffset + (totalCompleted - totalSkipped),
                )
                eventEmitter({
                  current: displayProgress,
                  total: maxFiles,
                  newItemCount: totalResults,
                })
              }
            }

            if (e.type === 'error') {
              if (errors.length < 10) errors.push(e.message)
            }

            if (e.type === 'logs') {
              if (Array.isArray(e.logs)) {
                for (const l of e.logs) {
                  if (logs.length < 500) logs.push(l)
                }
              }
            }

            if (e.type === 'done') {
              if (e.missing) missing += e.missing
              if (e.corrupt) corrupt += e.corrupt
              if (Array.isArray(e.examples)) {
                for (const ex of e.examples) {
                  if (examples.length < 3) examples.push(ex)
                }
              }
              workerDone = true
              clearTimeout(idleTimer)
              resolve()
              worker.terminate()
            }
          })

          let workerStderr = ''
          worker.stderr?.on('data', (chunk: Buffer) => {
            workerStderr += chunk.toString()
          })

          // A crash fires 'error' and then 'exit': say it once.
          let crashReported = false
          worker.on('error', (error) => {
            crashReported = true
            clearTimeout(idleTimer)
            console.error('Worker error:', error)
            const detail = workerStderr
              ? `${error.message}\n${workerStderr.slice(-500)}`
              : error.message
            if (errors.length < 10)
              errors.push(`Worker ${i} crashed: ${detail}`)
            resolve()
          })

          worker.on('exit', (code) => {
            clearTimeout(idleTimer)
            if (code !== 0 && !workerDone && !terminated && !crashReported) {
              console.log(
                `Worker ${i} exited with code ${code}`,
                workerStderr.slice(-500),
              )
              const detail = workerStderr
                ? `Worker ${i} exited with code ${code}: ${workerStderr.slice(-500)}`
                : `Worker ${i} exited with code ${code}`
              if (errors.length < 10) errors.push(detail)
            }
            resolve()
          })
        })
      })

      await Promise.all(promises)
    } finally {
      this._activeSlices = null

      if (abortSignal) {
        abortSignal.removeEventListener('abort', abortHandler)
      }

      // Ensure all workers are terminated even if something threw
      workers.forEach((worker) => {
        try {
          worker.terminate()
        } catch (_) {
          // empty
        }
      })
    }

    // Capture final progress before slices are cleared
    const finalProgress = lastProgress >= 0 ? lastProgress : 0

    if (terminated) {
      this.isProcessed = false
      // Leave run record as-is so resume is available
      return {
        terminated: true,
        errors,
        logs,
        lastProgress: finalProgress,
        missing,
        corrupt,
        examples,
      }
    }

    // A worker crashed or exited early: partial results, like a stop. Keep the
    // run record so FilterExecutor can save how far it got and offer Resume
    // (deleting it here lost the resume point after a crash).
    if (errors.length > 0) {
      return {
        terminated: false,
        failed: true,
        errors,
        logs,
        lastProgress: finalProgress,
        missing,
        corrupt,
        examples,
      }
    }

    // Successful completion: remove run record (via DbWorker for WAL consistency)
    await deleteFilterRunAsync(dbPath, this.id)
    this.isProcessed = true
    const durationMs = Date.now() - startedAt
    this.lastRunMs = durationMs
    return {
      terminated: false,
      errors,
      logs,
      lastProgress: finalProgress,
      missing,
      corrupt,
      examples,
      durationMs,
    }
  }
}
