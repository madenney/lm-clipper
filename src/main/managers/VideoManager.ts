import { app, BrowserWindow, IpcMainEvent, shell } from 'electron'
import { execFile } from 'child_process'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import fs, { promises as fsPromises } from 'fs'
import {
  play,
  dolphinStatus,
  type PlayResult,
  type RunnerWarning,
} from 'slippi-dolphin-runner'
import { characters } from '../../constants/characters'
import { stages } from '../../constants/stages'
import { GAME_START_FRAME } from '../../constants/frames'
import { gameEndFrame } from '../../lib/lastFrame'
import { track } from '../telemetry'
import { errorKind, renderSettings } from '../usageEvents'
import { dolphinVersionProblem } from '../dolphinVersion'
import {
  ArchiveInterface,
  ClipInterface,
  FileInterface,
  ConfigInterface,
  ReplayInterface,
  VideoFolder,
} from '../../constants/types'
import Archive from '../../models/Archive'
import slpToVideo, {
  VideoJobController,
  buildPlaybackProfile,
  resolveFilenamePattern,
  concatClips,
  probeFilesInfo,
  getEffectiveFFMPEGPath,
  listConcatInputs,
} from '../slpToVideo'
import ManifestWriter, { ManifestData, ManifestClip } from '../manifestWriter'
import { buildReplayVars } from '../../lib/overlayTokens'
import {
  detectPlaybackDolphin,
  detectMeleeIso,
  detectSlippiReplayDir,
  resolveDolphinExecutable,
  stripPathQuotes,
} from '../slippiDetect'
import { createOutputDirectory } from '../util'
import { dolphinTempRoot } from '../diskSpace'
import { getMetaData, selectionIdsAsync } from '../dbAsync'
import { Selection, type SelectionWire } from '../../lib/selection'
import { rowTableFor } from '../../lib/rowTable'
import { logMain, getLogPath } from '../logger'
import {
  judgeTestRun,
  dolphinErrorHint,
  checkDolphinPath,
} from '../dolphinCheck'
import { RequestEnvelope, unpackRequest, reply } from '../ipcUtils'
import { errorMessage, shownError } from '../errorText'
import type ConsoleManager from './ConsoleManager'
import { playableSlp } from '../slpCache'
import { holdAwake } from '../powerSave'
import {
  freeVideoPath,
  planVideoJob,
  resolveVideoFiles,
  scanVideoFolders,
  videoExtOf,
} from '../videoTools'

type ClipPayload = {
  path?: string
  startFrame?: number
  endFrame?: number
  lastFrame?: number
}

const resolveClipFrames = (payload: ClipPayload) => {
  const hasStart =
    typeof payload.startFrame === 'number' && payload.startFrame !== 0
  // endFrame -123 is an older game row with no known length: no end.
  const hasEnd =
    typeof payload.endFrame === 'number' &&
    payload.endFrame !== 0 &&
    payload.endFrame > GAME_START_FRAME
  // hasStart/hasEnd already proved these are numbers; assert past the
  // separate-boolean narrowing limitation so the result is {number, number}.
  const startFrame = hasStart ? payload.startFrame! : GAME_START_FRAME
  const endFrame = hasEnd ? payload.endFrame! : gameEndFrame(payload.lastFrame)
  return { startFrame, endFrame }
}

/**
 * The rows a play or record names, in display order: a tray selection
 * (lib/selection.ts; Select All is resolved here, never sent as ids) or a list of
 * ids. Null when nothing is named.
 */
async function selectedItems(
  archive: {
    path: string
    getItemsByIds?: (_filterId: string, _ids: number[]) => Promise<any[]>
  },
  filterId: string,
  selection: SelectionWire | undefined,
  selectedIds: string[] | undefined,
): Promise<any[] | null> {
  let ids: number[]
  if (selection) {
    const sel = Selection.fromWire(selection)
    if (sel.isEmpty) return null
    ids =
      sel.explicitIds() ??
      Array.from(await selectionIdsAsync(archive.path, filterId, selection))
  } else {
    ids = (selectedIds ?? [])
      .map((id) => parseInt(id, 10))
      .filter((n) => !Number.isNaN(n))
  }
  if (ids.length === 0) return null
  return (await archive.getItemsByIds?.(filterId, ids)) ?? []
}

/** What a play or record was asked for, for the log (no paths). */
function selectionSummary(
  selection: SelectionWire | undefined,
  selectedIds: string[] | undefined,
) {
  if (selectedIds)
    return { ids: selectedIds.slice(0, 20), count: selectedIds.length }
  if (!selection) return { nothing: true }
  const sel = Selection.fromWire(selection)
  const ids = sel.explicitIds()
  return ids
    ? { ids: ids.slice(0, 20), count: ids.length }
    : { all: true, count: sel.count }
}

/** Remove a temp folder; Windows may still hold a file a moment after Dolphin exits. */
async function rmDirWithRetries(dir: string) {
  await fsPromises
    .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    .catch((err) => logMain('could not remove temp folder', { dir, err }))
}

export default class VideoManager {
  private mainWindow: BrowserWindow
  private getArchive: () => ArchiveInterface | null
  private setArchive: (_archive: ArchiveInterface | null) => void
  private getConfig: () => ConfigInterface
  private consoleManager: ConsoleManager
  /** The recording's entry in the console's status zone. */
  private videoConsoleId: number | undefined

  activeVideoJob: VideoJobController | null
  // True when the current video job's promise rejection was caused by the user
  // pressing Stop/Cancel (vs a real ffmpeg/Dolphin failure) — lets us surface
  // genuine errors instead of silently swallowing them as "stopped".
  private videoStopRequested = false
  // The preview Dolphin running now; aborting it kills its whole tree.
  activePlayback: AbortController | null
  playbackAborted: boolean
  activeTmpDirs: Set<string>

  constructor(
    mainWindow: BrowserWindow,
    deps: {
      getArchive: () => ArchiveInterface | null
      setArchive: (_archive: ArchiveInterface | null) => void
      getConfig: () => ConfigInterface
      consoleManager: ConsoleManager
    },
  ) {
    this.mainWindow = mainWindow
    this.getArchive = deps.getArchive
    this.setArchive = deps.setArchive
    this.getConfig = deps.getConfig
    this.consoleManager = deps.consoleManager

    this.activeVideoJob = null
    this.activePlayback = null
    this.playbackAborted = false
    this.activeTmpDirs = new Set()
  }

  /** A recording (the whole run, or one clip) is starting or running: a second
   *  would orphan the first (Stop/Cancel only reach the stored job) and its
   *  completion would end the wrong one's state (launch review CR-2). */
  private recordingBusy = false

  /** Say why a Record/Play is refused while one is running. */
  private refuseWhileRecording(
    event: IpcMainEvent,
    channel: string,
    requestId: string | undefined,
  ) {
    this.mainWindow.webContents.send(
      'videoMsg',
      'A recording is already running. Wait for it to finish, or stop it first.',
    )
    return reply(event, channel, requestId)
  }

  private get recordingActive() {
    return this.recordingBusy || this.activeVideoJob !== null
  }

  async generateVideo(
    event: IpcMainEvent,
    data?: RequestEnvelope<{
      filterId: string
      selectedIds?: string[]
      selection?: SelectionWire
    }>,
  ) {
    if (this.recordingActive)
      return this.refuseWhileRecording(
        event,
        'generateVideo',
        unpackRequest<unknown>(data).requestId,
      )
    this.recordingBusy = true
    // Hours of recording: the computer must not sleep under it (a sleeping laptop
    // makes Dolphin's frame clock jump and the clip is judged stalled).
    const letSleep = holdAwake('recording')
    try {
      return await this.generateVideoInner(event, data)
    } finally {
      this.recordingBusy = false
      letSleep()
    }
  }

  /**
   * A record that ends before any job starts: the message stays on screen (an "Error:" notice) and the
   * footer is told the job is over, or it keeps its spinner and Stop/Cancel (3.0.4 did).
   */
  private endBeforeStart(
    event: IpcMainEvent,
    requestId: string | undefined,
    msg: string,
  ) {
    logMain('generateVideo: ended before starting', { msg })
    this.mainWindow.webContents.send('videoMsg', msg)
    this.mainWindow.webContents.send('videoJobFinished')
    return reply(event, 'generateVideo', requestId)
  }

  private async generateVideoInner(
    event: IpcMainEvent,
    data?: RequestEnvelope<{
      filterId: string
      selectedIds?: string[]
      selection?: SelectionWire
    }>,
  ) {
    const { requestId, payload } = unpackRequest<{
      filterId: string
      selectedIds?: string[]
      selection?: SelectionWire
    }>(data)
    const archive = this.getArchive()
    if (!archive || !archive.getAllItems) {
      return this.endBeforeStart(event, requestId, 'Error: no project is open.')
    }

    const config = this.getConfig()
    const {
      numCPUs,
      dolphinPath,
      ssbmIsoPath,
      gameMusic,
      hideHud,
      hideTags,
      hideNames,
      fixedCamera,
      enableChants,
      bitrateKbps,
      resolution,
      outputPath,
      addStartFrames,
      addEndFrames,
      slice,
      lastClipOffset,
      dolphinCutoff,
      disableScreenShake,
      noElectricSFX,
      noCrowdNoise,
      disableMagnifyingGlass,
    } = config

    const effectiveNumCPUs = numCPUs || 1

    try {
      await fsPromises.mkdir(outputPath, { recursive: true })
    } catch (err) {
      return this.endBeforeStart(
        event,
        requestId,
        `Error: Could not create output directory ${outputPath}`,
      )
    }

    const outputDirectory = createOutputDirectory(outputPath)

    const videoConfig = {
      ...config,
      outputPath: outputDirectory,
      numProcesses: effectiveNumCPUs,
      dolphinPath: path.resolve(resolveDolphinExecutable(dolphinPath)),
      ssbmIsoPath: path.resolve(ssbmIsoPath),
      gameMusicOn: gameMusic,
      hideHud,
      hideTags,
      hideNames,
      disableScreenShake,
      disableChants: !enableChants,
      noElectricSFX,
      noCrowdNoise,
      disableMagnifyingGlass,
      fixedCamera,
      bitrateKbps,
      resolution,
      dolphinCutoff,
    }

    const metadata = await getMetaData(archive.path)
    const newArchive = new Archive(metadata)
    this.setArchive(newArchive)

    const filterId = rowTableFor(
      newArchive.filters,
      payload?.filterId || 'files',
    )
    // Nothing chosen: every row.
    let finalResults: any[] =
      (await selectedItems(
        newArchive,
        filterId,
        payload?.selection,
        payload?.selectedIds,
      )) ?? (await newArchive.getAllItems(filterId))

    if (!finalResults || finalResults.length === 0) {
      logMain('generateVideo: nothing to record', {
        filterId: payload?.filterId,
        table: filterId,
        asked: selectionSummary(payload?.selection, payload?.selectedIds),
      })
      return this.endBeforeStart(
        event,
        requestId,
        "Error: the selected games or clips aren't in this project any more. Select them again and press Record.",
      )
    }

    if (slice) finalResults = finalResults.slice(0, slice)

    const replays: ReplayInterface[] = []
    finalResults.forEach(
      (result: ClipInterface | FileInterface, index: number) => {
        const hasStart =
          typeof result.startFrame === 'number' && result.startFrame !== 0
        const hasEnd =
          typeof result.endFrame === 'number' &&
          result.endFrame !== 0 &&
          result.endFrame > GAME_START_FRAME
        const startFrame = hasStart ? result.startFrame : GAME_START_FRAME
        const endFrame = hasEnd
          ? result.endFrame
          : gameEndFrame((result as FileInterface).lastFrame)

        const adjustedStart = startFrame - addStartFrames
        const adjustedEnd = endFrame + addEndFrames

        // Extract metadata for filename pattern
        const p1 =
          ('comboer' in result && result.comboer) ||
          ('players' in result && result.players?.[0]) ||
          undefined
        const p2 =
          ('comboee' in result && result.comboee) ||
          ('players' in result && result.players?.[1]) ||
          undefined
        const stageInfo = stages[result.stage as keyof typeof stages] as
          | { shortName?: string; name?: string }
          | undefined
        const combo = 'combo' in result ? result.combo : undefined
        const startedAt = result.startedAt
          ? new Date(result.startedAt * 1000)
          : undefined

        replays.push({
          index,
          path: result.path,
          startFrame:
            adjustedStart < GAME_START_FRAME ? GAME_START_FRAME : adjustedStart,
          endFrame: adjustedEnd,
          meta: {
            character1: p1
              ? characters[p1.characterId]?.shortName ||
                characters[p1.characterId]?.name
              : undefined,
            character2: p2
              ? characters[p2.characterId]?.shortName ||
                characters[p2.characterId]?.name
              : undefined,
            player1:
              p1?.displayName || p1?.connectCode || p1?.nametag || undefined,
            player2:
              p2?.displayName || p2?.connectCode || p2?.nametag || undefined,
            stage: stageInfo?.shortName || stageInfo?.name || undefined,
            date: startedAt
              ? `${startedAt.getFullYear()}-${String(startedAt.getMonth() + 1).padStart(2, '0')}-${String(startedAt.getDate()).padStart(2, '0')}`
              : undefined,
            time: startedAt
              ? `${String(startedAt.getHours()).padStart(2, '0')}${String(startedAt.getMinutes()).padStart(2, '0')}`
              : undefined,
            didKill: combo?.didKill,
            damage:
              combo &&
              typeof combo.startPercent === 'number' &&
              typeof combo.endPercent === 'number'
                ? Math.round(combo.endPercent - combo.startPercent)
                : undefined,
            moves: combo?.moves?.length,
          },
        })
      },
    )
    if (lastClipOffset && replays.length > 0) {
      replays[replays.length - 1].endFrame += lastClipOffset
    }

    // Anonymous usage: report rendered clips in checkpoints instead of a single
    // ping at the very end. A long multi-hundred-clip render that is stopped,
    // hits a per-clip ffmpeg error, or has its process killed (terminal crash,
    // reboot) would otherwise report *nothing* — even though the clips landed on
    // disk. We flush a running delta every CHECKPOINT_CLIPS, plus a final flush
    // in the `finally` below, so at most the last un-flushed chunk is ever lost.
    //
    // Each event carries a delta (not a running total) tagged with a shared
    // renderId; the server sums `clips`/`durationSec` and counts distinct
    // renderIds, so the several pings roll up to one render with the right
    // totals. Footage per clip is derived from its frame span (Melee is locked
    // to 60fps; the 60-frame lead-in slpToVideo adds is trimmed straight back
    // off), which is deterministic and free — no probe that can silently zero.
    // Optional per-clip manifest.json (opt-in). Declared here so the per-clip
    // callbacks below can update it; built + written up front just before the
    // job starts (see below).
    let manifest: ManifestWriter | null = null
    const outputFileByIndex = new Map<number, string>()

    const CHECKPOINT_CLIPS = 50
    const renderId = crypto.randomBytes(8).toString('hex')
    const renderStartedAt = Date.now()
    let encodedTotal = 0
    let pendingClips = 0
    let pendingFootageSec = 0
    const flushUsage = (final: boolean) => {
      if (pendingClips === 0) return
      const clips = pendingClips
      const durationSec = Math.round(pendingFootageSec * 100) / 100
      pendingClips = 0
      pendingFootageSec = 0
      track('video_created', { clips, durationSec, renderId, final })
    }
    const onClipEncoded = (replay: ReplayInterface) => {
      pendingClips += 1
      encodedTotal += 1
      pendingFootageSec += Math.max(0, replay.endFrame - replay.startFrame) / 60
      if (pendingClips >= CHECKPOINT_CLIPS) flushUsage(false)
      if (manifest) {
        const durationFrames = Math.max(0, replay.endFrame - replay.startFrame)
        // Flip status immediately (crash-resistant); fill file size lazily.
        manifest.markDone(replay.index, { durationFrames })
        const rel = outputFileByIndex.get(replay.index)
        if (rel) {
          fsPromises
            .stat(path.join(videoConfig.outputPath, rel))
            .then((s) =>
              manifest?.markDone(replay.index, {
                durationFrames,
                fileSize: s.size,
              }),
            )
            .catch(() => {})
        }
      }
    }

    // Count clips that failed every attempt so the completion modal can report
    // them (a run can otherwise silently drop clips — the source of the "holes").
    let failedCount = 0
    const onClipFailed = (replay: ReplayInterface) => {
      failedCount += 1
      manifest?.markFailed(replay.index)
    }

    console.log('Replays: ', replays)
    console.log('Config: ', videoConfig)
    this.mainWindow.webContents.send(
      'videoOutputPath',
      videoConfig.outputPath.replace(/\/+$/, ''),
    )
    this.videoConsoleId = this.consoleManager.startConsole(
      'recording',
      'Recording',
    )
    this.videoStopRequested = false

    // Opt-in manifest: write the full skeleton up front so an interrupted
    // recording still leaves a valid, complete-metadata manifest on disk.
    if (videoConfig.writeManifest) {
      try {
        manifest = this.buildManifestWriter(
          finalResults,
          replays,
          videoConfig,
          (metadata as { name?: string } | undefined)?.name,
          outputFileByIndex,
        )
        await manifest.init()
      } catch (err) {
        logMain('generateVideo: manifest init failed', err)
        manifest = null
      }
    }

    this.activeVideoJob = slpToVideo(
      replays,
      videoConfig,
      (msg: string) => {
        this.mainWindow.webContents.send('videoMsg', msg)
        if (msg) this.consoleManager.pushConsoleLog(msg.startsWith('Error') ? 'error' : 'info', msg) // prettier-ignore
      },
      onClipEncoded,
      onClipFailed,
      (note: string) => this.consoleManager.pushConsoleNote(note),
    )
    let stopped = false
    let failure: unknown = null
    try {
      await this.activeVideoJob.promise
    } catch (err) {
      stopped = true
      if (!this.videoStopRequested) failure = err
      logMain('generateVideo: error', err)
      if (!this.videoStopRequested) {
        // A real ffmpeg/Dolphin failure, not a user Stop/Cancel — surface it
        // instead of letting the job silently vanish with no completion modal.
        const m = errorMessage(err, 'Video generation failed')
        // The recorder stops a run itself with a reason ("Stopped: disk full
        // on …"); show that as is, anything else as "Error: <message>" once.
        const shown = shownError(err, 'Video generation failed')
        this.mainWindow.webContents.send('videoMsg', shown)
        this.consoleManager.pushConsoleLog(
          'error',
          `Video generation failed: ${m}`,
        )
      }
    } finally {
      this.consoleManager.stopConsole(this.videoConsoleId)
      this.videoConsoleId = undefined
      this.activeVideoJob = null
      this.mainWindow.webContents.send('videoJobFinished')
      // Report clips from the last (un-checkpointed) chunk. Runs on every exit
      // path — clean finish, Stop/Cancel, or ffmpeg error — so a partial render
      // still reports what it produced. Only a hard process kill loses this.
      flushUsage(true)
      // One summary per run (render_finished): how it ended, how many clips made it and how many failed, how
      // long it took, and the recording settings it ran with (usageEvents.renderSettings: no paths or text).
      track('render_finished', {
        renderId,
        outcome: failure
          ? 'failed'
          : this.videoStopRequested
            ? 'stopped'
            : 'done',
        clips: encodedTotal,
        failedClips: failedCount,
        planned: replays.length,
        wallSec: Math.round((Date.now() - renderStartedAt) / 1000),
        ...(failure ? { errorKind: errorKind(failure) } : {}),
        settings: renderSettings(videoConfig as Record<string, unknown>),
      })
      // Final manifest flush — record the concatenated file if one was produced,
      // then force the last write so on-disk state is accurate at completion.
      if (manifest) {
        if (videoConfig.concatenate) {
          const finalName = `final${videoConfig.convertToMp4 ? '.mp4' : '.avi'}`
          const exists = await fsPromises
            .stat(path.join(videoConfig.outputPath, finalName))
            .then(() => true)
            .catch(() => false)
          if (exists) manifest.setConcatenatedInto(finalName)
        }
        await manifest.flush().catch(() => {})
      }
    }
    // Send completion details to renderer for the "recording complete" modal
    if (!stopped && videoConfig.outputPath) {
      try {
        const ext = videoConfig.convertToMp4 ? '.mp4' : '.avi'
        // The clips the run made (pattern subfolders included, kept masters
        // and leftovers not), plus the joined final file when there is one.
        const out = videoConfig.outputPath
        const clips = (await listConcatInputs(out, ext)).map((f) =>
          path.relative(out, f),
        )
        const hasFinal = await fsPromises
          .stat(path.resolve(out, `final${ext}`))
          .then(() => true)
          .catch(() => false)
        const allFiles = hasFinal ? [...clips, `final${ext}`] : clips
        let totalSize = 0
        for (const f of allFiles) {
          try {
            const stat = await fsPromises.stat(
              path.resolve(videoConfig.outputPath, f),
            )
            totalSize += stat.size
          } catch {
            // skip
          }
        }

        // Total duration: the merged "final" file when concatenating, otherwise
        // the sum of every individual clip. (Previously this probed only the
        // last clip, so the modal reported a single ~5s clip as the total.)
        let duration: number | null = null
        try {
          // Probe with ffmpeg, not ffprobe: only ffmpeg is bundled (see the
          // extraResources blocks in package.json), so a packaged build has no
          // ffprobe to spawn and every duration came back null.
          //
          // `ffmpeg -i <file>` with no output file prints the container header
          // to stderr and then exits non-zero ("At least one output file must
          // be specified"). That exit code is expected — parse stderr either way.
          const ffmpegBin = getEffectiveFFMPEGPath()
          const probeDuration = (file: string) =>
            new Promise<number | null>((resolve) => {
              execFile(
                ffmpegBin,
                ['-i', path.resolve(videoConfig.outputPath, file)],
                { timeout: 10000 },
                (_err, _stdout, stderr) => {
                  // e.g. "  Duration: 00:00:07.57, start: 0.000000, bitrate: ..."
                  const m = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(
                    stderr || '',
                  )
                  if (!m) return resolve(null)
                  const dur =
                    parseInt(m[1], 10) * 3600 +
                    parseInt(m[2], 10) * 60 +
                    parseFloat(m[3])
                  resolve(Number.isFinite(dur) ? dur : null)
                },
              )
            })

          const finalFile = allFiles.find((f) => f.startsWith('final'))
          if (finalFile) {
            // Concatenated output — the single merged file is the full length.
            duration = await probeDuration(finalFile)
          } else if (clips.length > 0) {
            // Separate clips — sum them all, with bounded concurrency so we
            // don't spawn hundreds of probe processes at once.
            const CONCURRENCY = 16
            let total = 0
            let any = false
            for (let i = 0; i < clips.length; i += CONCURRENCY) {
              const batch = clips.slice(i, i + CONCURRENCY)
              // eslint-disable-next-line no-await-in-loop
              const durs = await Promise.all(batch.map(probeDuration))
              for (const d of durs) {
                if (d != null) {
                  total += d
                  any = true
                }
              }
            }
            duration = any ? total : null
          }
        } catch {
          // Probe unavailable or unreadable — leave duration null
        }

        this.mainWindow.webContents.send('videoCompleted', {
          outputPath: videoConfig.outputPath,
          files: allFiles,
          totalSize,
          clipCount: clips.length,
          failedCount,
          duration,
        })
      } catch {
        // If we can't read the dir, just skip the modal
      }
      if (config.autoOpenOutputFolder) {
        shell.openPath(videoConfig.outputPath).catch(() => {})
      }
    }
    return reply(event, 'generateVideo', requestId)
  }

  // Build the up-front manifest.json skeleton: every clip with its full
  // metadata and status 'pending', keyed by its predicted output filename.
  // Populates outputFileByIndex so per-clip completions can locate each file.
  // The heavy metadata is written once here; completions only flip a status.
  // eslint-disable-next-line class-methods-use-this
  private buildManifestWriter(
    finalResults: any[],
    replays: ReplayInterface[],
    videoConfig: any,
    projectName: string | undefined,
    outputFileByIndex: Map<number, string>,
  ): ManifestWriter {
    const ext = videoConfig.convertToMp4 ? '.mp4' : '.avi'
    const pattern = videoConfig.outputFilenamePattern || '{index}'
    const rules = videoConfig.overlaySourceRules

    const mapPlayer = (p: any) =>
      p
        ? {
            playerIndex: p.playerIndex,
            port: p.port,
            characterId: p.characterId,
            characterName:
              characters[p.characterId]?.name ??
              characters[p.characterId]?.shortName ??
              null,
            characterColor: p.characterColor,
            displayName: p.displayName || null,
            connectCode: p.connectCode || null,
            nametag: p.nametag || null,
          }
        : null

    const clips: ManifestClip[] = finalResults.map(
      (result: any, index: number) => {
        const replay = replays[index]
        const relName = resolveFilenamePattern(pattern, replay, rules)
        const outputFile = `${relName}${ext}`
        outputFileByIndex.set(index, outputFile)

        const { combo } = result
        return {
          outputFile,
          index,
          status: 'pending',
          source: {
            slpPath: result.path,
            startFrame: result.startFrame ?? null,
            endFrame: result.endFrame ?? null,
            recordedStartFrame: replay.startFrame,
            recordedEndFrame: replay.endFrame,
          },
          startedAt: result.startedAt ?? null,
          stage: {
            id: result.stage ?? null,
            name: (stages as any)[result.stage]?.name ?? null,
          },
          players: Array.isArray(result.players)
            ? result.players.map(mapPlayer)
            : [],
          attacker: mapPlayer(result.comboer),
          victim: mapPlayer(result.comboee),
          combo: combo
            ? {
                startPercent: combo.startPercent ?? null,
                endPercent: combo.endPercent ?? null,
                damage:
                  typeof combo.startPercent === 'number' &&
                  typeof combo.endPercent === 'number'
                    ? Math.round(combo.endPercent - combo.startPercent)
                    : null,
                moves: combo.moves?.length ?? null,
                didKill: combo.didKill ?? null,
              }
            : null,
          edgeguard: result.edgeguardMetrics
            ? {
                ...result.edgeguardMetrics,
                score: result.edgeguardScore ?? null,
              }
            : null,
          overlayTokens: buildReplayVars(replay, rules),
        }
      },
    )

    const data: ManifestData = {
      manifestVersion: 1,
      project: projectName,
      createdAt: new Date().toISOString(),
      outputDir: videoConfig.outputPath,
      recording: {
        resolution: videoConfig.resolution,
        bitrateKbps: videoConfig.bitrateKbps,
        widescreen: videoConfig.widescreen,
        convertToMp4: videoConfig.convertToMp4,
        addStartFrames: videoConfig.addStartFrames,
        addEndFrames: videoConfig.addEndFrames,
        outputFilenamePattern: pattern,
        numProcesses: videoConfig.numProcesses,
      },
      counts: {
        total: clips.length,
        done: 0,
        failed: 0,
        pending: clips.length,
      },
      clips,
    }

    return new ManifestWriter(
      path.join(videoConfig.outputPath, 'manifest.json'),
      data,
    )
  }

  // --- Video Tools (the top bar's film button) --------------------------------
  // Listing, naming and ffmpeg arguments are in ../videoTools.ts; the ffmpeg run
  // is slpToVideo.concatClips.

  // Every folder under the output root that holds a video, for the window's list.
  async videoToolsList(event: IpcMainEvent, data?: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    let folders: VideoFolder[] = []
    try {
      folders = await scanVideoFolders(this.getConfig().outputPath)
    } catch {
      folders = []
    }
    return reply(event, 'videoToolsList', requestId, { folders })
  }

  // Running time of the current selection, for the window's size estimate.
  // Header reads only, no encoding.
  async videoToolsProbe(
    event: IpcMainEvent,
    data?: RequestEnvelope<{ items: { folder: string; name: string }[] }>,
  ) {
    const { requestId, payload } = unpackRequest<{
      items: { folder: string; name: string }[]
    }>(data)
    const { files } = resolveVideoFiles(
      this.getConfig().outputPath,
      payload?.items ?? [],
    )
    let info = { seconds: 0, bitrateKbps: 0 }
    try {
      info = await probeFilesInfo(files)
    } catch {
      info = { seconds: 0, bitrateKbps: 0 }
    }
    return reply(event, 'videoToolsProbe', requestId, info)
  }

  // The one Video Tools job at a time; aborting it kills its ffmpeg.
  private videoToolsJob: AbortController | null = null

  // Combine the chosen videos, in the given order, and/or compress them. Only
  // video files inside the output root are accepted (resolveVideoFiles), and the
  // result never overwrites a file (planVideoJob, freeVideoPath).
  async videoToolsRun(
    event: IpcMainEvent,
    data?: RequestEnvelope<{
      items: { folder: string; name: string }[]
      compress?: boolean
      videoKbps?: number
    }>,
  ) {
    const { requestId, payload } = unpackRequest<{
      items: { folder: string; name: string }[]
      compress?: boolean
      videoKbps?: number
    }>(data)
    const fail = (error: string) =>
      reply(event, 'videoToolsRun', requestId, { ok: false, error })
    if (this.videoToolsJob) return fail('A video is already being made.')
    const root = this.getConfig().outputPath
    const { files, folders } = resolveVideoFiles(root, payload?.items ?? [])
    const compress = payload?.compress === true
    const videoKbps =
      typeof payload?.videoKbps === 'number' && payload.videoKbps > 0
        ? Math.min(100000, Math.max(250, Math.round(payload.videoKbps)))
        : undefined
    const plan = planVideoJob(root, files, folders, compress)
    if (!plan.ok) return fail(plan.error)
    const output = freeVideoPath(plan.outDir, plan.baseName, plan.ext)
    const job = new AbortController()
    this.videoToolsJob = job
    const letSleep = holdAwake('video tools')
    const toolsStartedAt = Date.now()
    const reportTools = (
      outcome: 'done' | 'cancelled' | 'failed',
      err?: unknown,
    ) =>
      track('video_tools_run', {
        mode: plan.mode,
        videos: files.length,
        compress,
        outcome,
        wallSec: Math.round((Date.now() - toolsStartedAt) / 1000),
        ...(outcome === 'failed' ? { errorKind: errorKind(err) } : {}),
      })
    try {
      const res = await concatClips(
        files,
        output,
        {
          convertToMp4: videoExtOf(files[0]) === '.mp4',
          bitrateKbps: this.getConfig().bitrateKbps,
          compress,
          videoKbps,
          signal: job.signal,
        },
        (percent) => {
          if (!this.mainWindow.isDestroyed())
            this.mainWindow.webContents.send('videoToolsProgress', percent)
        },
      )
      logMain('video tools: finished', {
        mode: plan.mode,
        videos: files.length,
        ok: res.ok,
        cancelled: res.cancelled === true,
      })
      reportTools(
        res.ok ? 'done' : res.cancelled ? 'cancelled' : 'failed',
        res.ok ? undefined : res.error,
      )
      return reply(
        event,
        'videoToolsRun',
        requestId,
        res.ok
          ? { ok: true, output, dir: plan.outDir }
          : { ok: false, error: res.error, cancelled: res.cancelled === true },
      )
    } catch (err) {
      reportTools('failed', err)
      return fail((err as Error)?.message || 'The video could not be made.')
    } finally {
      this.videoToolsJob = null
      letSleep()
    }
  }

  videoToolsCancel(event: IpcMainEvent, data?: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    this.videoToolsJob?.abort()
    return reply(event, 'videoToolsCancel', requestId)
  }

  // Show a result in the file manager, selected. Only a video inside the output
  // root: a file is never opened or run from here.
  videoToolsReveal(event: IpcMainEvent, data?: RequestEnvelope<string>) {
    const { requestId, payload } = unpackRequest<string>(data)
    if (typeof payload === 'string' && payload) {
      const { files } = resolveVideoFiles(this.getConfig().outputPath, [
        { folder: path.dirname(payload), name: path.basename(payload) },
      ])
      if (files.length === 1 && fs.existsSync(files[0]))
        shell.showItemInFolder(files[0])
    }
    return reply(event, 'videoToolsReveal', requestId)
  }

  stopVideo(event: IpcMainEvent, data?: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    if (this.activeVideoJob) {
      this.videoStopRequested = true
      this.activeVideoJob.stop()
    }
    return reply(event, 'stopVideo', requestId)
  }

  cancelVideo(event: IpcMainEvent, data?: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    if (this.activeVideoJob) {
      this.videoStopRequested = true
      this.activeVideoJob.cancel()
    }
    return reply(event, 'cancelVideo', requestId)
  }

  async recordClip(event: IpcMainEvent, data: RequestEnvelope<ClipPayload>) {
    if (this.recordingActive)
      return this.refuseWhileRecording(
        event,
        'recordClip',
        unpackRequest<unknown>(data).requestId,
      )
    // A preview on screen gives way to the recording (they share Dolphin).
    this.activePlayback?.abort()
    track('feature_used', { feature: 'record_clip' })
    this.recordingBusy = true
    const letSleep = holdAwake('recording')
    try {
      return await this.recordClipInner(event, data)
    } finally {
      this.recordingBusy = false
      letSleep()
    }
  }

  private async recordClipInner(
    event: IpcMainEvent,
    data: RequestEnvelope<ClipPayload>,
  ) {
    const { requestId, payload } = unpackRequest<ClipPayload>(data)
    if (!payload?.path) {
      this.mainWindow.webContents.send('videoMsg', 'No clip selected.')
      return reply(event, 'recordClip', requestId)
    }

    const config = this.getConfig()
    const {
      numCPUs,
      dolphinPath,
      ssbmIsoPath,
      gameMusic,
      hideHud,
      hideTags,
      hideNames,
      fixedCamera,
      enableChants,
      bitrateKbps,
      resolution,
      outputPath,
      addStartFrames,
      addEndFrames,
      lastClipOffset,
      dolphinCutoff,
      disableScreenShake,
      noElectricSFX,
      noCrowdNoise,
      disableMagnifyingGlass,
    } = config

    const effectiveNumCPUs = numCPUs || 1

    try {
      await fsPromises.access(payload.path)
    } catch {
      this.mainWindow.webContents.send(
        'videoMsg',
        `Error: Replay file not found: ${payload.path}`,
      )
      return reply(event, 'recordClip', requestId)
    }

    try {
      await fsPromises.mkdir(outputPath, { recursive: true })
    } catch (err) {
      this.mainWindow.webContents.send(
        'videoMsg',
        `Error: Could not create output directory ${outputPath} `,
      )
      return reply(event, 'recordClip', requestId)
    }

    const outputDirectory = createOutputDirectory(outputPath)

    const videoConfig = {
      ...config,
      outputPath: outputDirectory,
      numProcesses: effectiveNumCPUs,
      dolphinPath: path.resolve(resolveDolphinExecutable(dolphinPath)),
      ssbmIsoPath: path.resolve(ssbmIsoPath),
      gameMusicOn: gameMusic,
      hideHud,
      hideTags,
      hideNames,
      disableScreenShake,
      disableChants: !enableChants,
      noElectricSFX,
      noCrowdNoise,
      disableMagnifyingGlass,
      fixedCamera,
      bitrateKbps,
      resolution,
      dolphinCutoff,
    }

    const { startFrame, endFrame } = resolveClipFrames(payload)
    const adjustedStart = startFrame - addStartFrames
    const adjustedEnd = endFrame + addEndFrames
    const replay: ReplayInterface = {
      index: 0,
      path: payload.path,
      startFrame:
        adjustedStart < GAME_START_FRAME ? GAME_START_FRAME : adjustedStart,
      endFrame: adjustedEnd,
    }

    if (lastClipOffset) {
      replay.endFrame += lastClipOffset
    }

    try {
      const job = slpToVideo(
        [replay],
        videoConfig,
        (msg: string) => {
          this.mainWindow.webContents.send('videoMsg', msg)
        },
        undefined,
        undefined,
        (note: string) => this.consoleManager.pushConsoleNote(note),
      )
      await job.promise
    } catch (error) {
      console.error('[recordClip] error:', error)
      this.mainWindow.webContents.send('videoMsg', shownError(error))
    }

    return reply(event, 'recordClip', requestId)
  }

  async playClips(
    event: IpcMainEvent,
    data: RequestEnvelope<{
      filterId: string
      selectedIds?: string[]
      selection?: SelectionWire
    }>,
  ) {
    const { payload } = unpackRequest<{
      filterId: string
      selectedIds?: string[]
      selection?: SelectionWire
    }>(data)
    const archive = this.getArchive()
    if (!archive || !payload?.filterId) return
    if (this.recordingActive) {
      this.mainWindow.webContents.send(
        'videoMsg',
        'A recording is already running. Wait for it to finish, or stop it first.',
      )
      return
    }

    const table = rowTableFor(archive.filters, payload.filterId)
    const items = await selectedItems(
      archive,
      table,
      payload.selection,
      payload.selectedIds,
    )
    if (!items || items.length === 0) {
      logMain('playClips: nothing to play', {
        filterId: payload.filterId,
        table,
        asked: selectionSummary(payload.selection, payload.selectedIds),
      })
      this.mainWindow.webContents.send(
        'videoMsg',
        "Error: the selected games or clips aren't in this project any more. Select them again and press Play.",
      )
      return
    }

    const playable = items.filter(
      (item) => 'path' in item && Boolean(item.path),
    )
    if (playable.length === 0) return

    this.playbackAborted = false
    this.mainWindow.webContents.send('playbackStarted')

    for (const item of playable) {
      if (this.playbackAborted) break
      const clipPayload: ClipPayload = {
        path: item.path as string,
        startFrame:
          'startFrame' in item ? (item.startFrame as number) : undefined,
        endFrame: 'endFrame' in item ? (item.endFrame as number) : undefined,
        lastFrame: 'lastFrame' in item ? (item.lastFrame as number) : undefined,
      }
      await this.playClipAsync(clipPayload)
    }

    this.mainWindow.webContents.send('playbackDone')
  }

  stopPlayback() {
    this.playbackAborted = true
    this.activePlayback?.abort()
  }

  private async playClipAsync(
    payload: ClipPayload,
    reportError?: (_msg: string) => void,
  ): Promise<void> {
    const config = this.getConfig()
    const { dolphinPath, ssbmIsoPath } = config
    if (!dolphinPath || !ssbmIsoPath) {
      reportError?.('Error: dolphinPath or ssbmIsoPath not set.')
      return
    }

    try {
      await fsPromises.access(dolphinPath)
    } catch {
      reportError?.(`Error: Could not open Dolphin from path ${dolphinPath}. `)
      logMain('playClipAsync: Dolphin not found', { dolphinPath })
      return
    }

    try {
      await fsPromises.access(ssbmIsoPath)
    } catch {
      reportError?.(`Error: Could not access ISO from path ${ssbmIsoPath}. `)
      logMain('playClipAsync: ISO not found', { ssbmIsoPath })
      return
    }

    const tooOld = await dolphinVersionProblem(
      path.resolve(resolveDolphinExecutable(dolphinPath)),
    )
    if (tooOld) {
      reportError?.(`Error: ${tooOld}`)
      logMain('playClipAsync: Dolphin refused (version)', { dolphinPath })
      return
    }

    if (!payload.path) {
      reportError?.('Error: No replay path provided.')
      return
    }

    try {
      await fsPromises.access(payload.path)
    } catch {
      reportError?.(`Error: Could not access replay ${payload.path}. `)
      logMain('playClipAsync: replay file not found', {
        path: payload.path,
      })
      return
    }

    const { startFrame, endFrame } = resolveClipFrames(payload)
    const { addStartFrames, addEndFrames } = config
    const adjustedStart = startFrame - addStartFrames
    const adjustedEnd = endFrame + addEndFrames
    const tmpDir = await fsPromises.mkdtemp(
      path.join(dolphinTempRoot(), 'lm-clipper-'),
    )
    this.activeTmpDirs.add(tmpDir)
    const removeTmp = () => {
      rmDirWithRetries(tmpDir).finally(() => this.activeTmpDirs.delete(tmpDir))
    }

    // Isolated `--user` profile for this preview: a copy of the real profile
    // with the playback overrides (resolution, gecko toggles, dump flags off),
    // so watching a clip never changes the user's own Dolphin and never dumps.
    const profileDir = path.resolve(tmpDir, 'profile')
    try {
      await buildPlaybackProfile(
        { ...config, dolphinPath: resolveDolphinExecutable(dolphinPath) },
        profileDir,
      )
    } catch (err) {
      logMain('playClipAsync: failed to build playback profile', err)
      const why = errorMessage(err)
      reportError?.(`Error: could not prepare Dolphin for playback: ${why}`)
      removeTmp()
      return
    }

    // Dolphin plays only .slp: a .slpz gets a decoded copy (main/slpCache.ts).
    let slpPath: string
    try {
      slpPath = await playableSlp(payload.path)
    } catch (err) {
      logMain('playClipAsync: could not decode replay', err)
      reportError?.(`Error: Could not read replay ${payload.path}. `)
      removeTmp()
      return
    }

    // One preview at a time: a new clip replaces the one on screen.
    this.activePlayback?.abort()
    const playback = new AbortController()
    this.activePlayback = playback
    logMain('playClipAsync: playing', {
      replay: payload.path,
      startFrame: adjustedStart,
      endFrame: adjustedEnd,
    })
    try {
      // play() stops at the end frame (compared numerically), or when the
      // stall watchdog fires; -b (exit with emulation) follows the fullscreen
      // setting as before.
      const res = await play(
        {
          dolphinPath: path.resolve(resolveDolphinExecutable(dolphinPath)),
          isoPath: path.resolve(ssbmIsoPath),
        },
        slpPath,
        {
          userDir: profileDir,
          commPath: path.resolve(tmpDir, 'dolphinConfig.json'),
          startFrame: adjustedStart,
          endFrame: adjustedEnd,
          batch: config.fullscreen !== false,
          signal: playback.signal,
          onWarning: (w: RunnerWarning) =>
            logMain('playClipAsync: dolphin-runner warning', w),
        },
      )
      logMain('playClipAsync: done', {
        stalled: res.stalled,
        reason: res.diagnostic?.reason ?? null,
        stderr: res.diagnostic?.stderrTail?.slice(-5),
      })
    } catch (err) {
      // An abort is the user moving on (Stop, or the next clip): not an error.
      if (!playback.signal.aborted) {
        logMain('playClipAsync: Dolphin failed', err)
        reportError?.(
          `Error launching Dolphin: ${(err as Error).message}. Check ${getLogPath()}/main.log`,
        )
      }
    } finally {
      if (this.activePlayback === playback) this.activePlayback = null
      removeTmp()
    }
  }

  async playClip(event: IpcMainEvent, data: RequestEnvelope<ClipPayload>) {
    const { requestId, payload } = unpackRequest<ClipPayload>(data)
    // No preview over a recording: two Dolphins at once on the same profile.
    if (this.recordingActive)
      return this.refuseWhileRecording(event, 'playClip', requestId)
    if (!payload?.path) {
      this.mainWindow.webContents.send('videoMsg', 'No clip selected.')
      return reply(event, 'playClip', requestId)
    }
    track('feature_used', { feature: 'play_clip' })

    this.playbackAborted = false
    this.mainWindow.webContents.send('playbackStarted')

    try {
      await this.playClipAsync(payload, (msg) => {
        this.mainWindow.webContents.send('videoMsg', msg)
      })
    } catch (error) {
      console.error('[playClip] error:', error)
    }

    this.mainWindow.webContents.send('playbackDone')
    return reply(event, 'playClip', requestId)
  }

  async testDolphin() {
    const config = this.getConfig()
    const { ssbmIsoPath } = config
    const send = (msg: string) =>
      this.mainWindow.webContents.send('videoMsg', msg)
    if (!config.dolphinPath || !ssbmIsoPath) {
      send('Error: Set Dolphin and ISO paths first.')
      return
    }
    const dolphinPath = path.resolve(
      resolveDolphinExecutable(config.dolphinPath),
    )
    const isoPath = path.resolve(stripPathQuotes(ssbmIsoPath))

    // The runner's own check first: its reason names what to fix.
    const status = dolphinStatus({ dolphinPath, isoPath })
    if (status) {
      send(`Error: ${status}`)
      return
    }
    const tooOld = await dolphinVersionProblem(dolphinPath)
    if (tooOld) {
      send(`Error: ${tooOld}`)
      return
    }

    // Resolve test .slp from assets
    const RESOURCES_PATH = app.isPackaged
      ? path.join(process.resourcesPath, 'assets')
      : path.join(__dirname, '../../assets')
    const testSlp = path.join(RESOURCES_PATH, 'test.slp')

    try {
      await fsPromises.access(testSlp)
    } catch {
      send(`Error: test.slp not found at ${testSlp}`)
      return
    }

    const tmpDir = await fsPromises.mkdtemp(
      path.join(dolphinTempRoot(), 'lm-clipper-test-'),
    )
    this.activeTmpDirs.add(tmpDir)
    const profileDir = path.resolve(tmpDir, 'profile')
    const logFilePath = path.join(os.tmpdir(), 'lm-clipper-dolphin-test.log')
    const writeLog = (lines: string[]) =>
      fsPromises
        .writeFile(
          logFilePath,
          [
            `Dolphin test log - ${new Date().toISOString()}`,
            `Dolphin path: ${dolphinPath}`,
            `ISO path: ${isoPath}`,
            `Test replay: ${testSlp}`,
            '',
            ...lines,
          ].join('\n'),
        )
        .catch(() => {})

    send('Launching Dolphin test...')
    // The first minute of the test replay in a throwaway play profile (the
    // user's real profile is copied, never written; nothing is dumped).
    const warnings: string[] = []
    let framesSeen = 0
    try {
      await buildPlaybackProfile({ ...config, dolphinPath }, profileDir)
      const res: PlayResult = await play({ dolphinPath, isoPath }, testSlp, {
        userDir: profileDir,
        startFrame: GAME_START_FRAME,
        endFrame: 3600,
        batch: config.fullscreen !== false,
        onFrame: () => {
          framesSeen += 1
        },
        onWarning: (w: RunnerWarning) => warnings.push(JSON.stringify(w)),
      })
      const verdict = judgeTestRun(res, framesSeen, dolphinPath)
      const extra = res as PlayResult & {
        exitCode?: number | null
        signal?: string | null
      }
      await writeLog([
        `Result: ${verdict.ok ? 'ok' : `FAILED: ${verdict.reason}`}`,
        `Frames seen: ${framesSeen}`,
        `Stalled: ${res.stalled}`,
        `Exit code: ${extra.exitCode ?? 'unknown'}`,
        ...(extra.signal ? [`Signal: ${extra.signal}`] : []),
        ...(res.diagnostic
          ? [`Diagnostic: ${JSON.stringify(res.diagnostic)}`]
          : []),
        ...(verdict.hint ? [`Hint: ${verdict.hint}`] : []),
        ...(verdict.stderr.length
          ? ['Last stderr lines:', ...verdict.stderr]
          : []),
        ...warnings.map((w) => `Warning: ${w}`),
      ])
      if (!verdict.ok) {
        logMain('testDolphin: failed', {
          reason: verdict.reason,
          stderr: verdict.stderr,
        })
        send(
          [
            `Error: Dolphin test failed. ${verdict.reason}`,
            verdict.hint,
            verdict.stderr.length
              ? `Dolphin said: ${verdict.stderr.slice(-3).join(' | ')}`
              : null,
            `Log: ${logFilePath}`,
          ]
            .filter(Boolean)
            .join(' '),
        )
      } else {
        send(`Dolphin test passed. Log: ${logFilePath}`)
        setTimeout(() => send(''), 5000)
      }
    } catch (err: any) {
      const message = errorMessage(err)
      const hint = dolphinErrorHint(
        `${message} ${err?.code ?? ''}`,
        dolphinPath,
      )
      await writeLog([
        `Error: ${message}`,
        ...(hint ? [`Hint: ${hint}`] : []),
        ...warnings.map((w) => `Warning: ${w}`),
      ])
      send(
        `Error: Dolphin failed: ${message}${hint ? ` ${hint}` : ''} Log: ${logFilePath}`,
      )
    } finally {
      await rmDirWithRetries(tmpDir)
      this.activeTmpDirs.delete(tmpDir)
    }
  }

  async detectDolphinPath(event: IpcMainEvent, data: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    return reply(event, 'detectDolphinPath', requestId, detectPlaybackDolphin())
  }

  async detectIsoPath(event: IpcMainEvent, data: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    return reply(event, 'detectIsoPath', requestId, detectMeleeIso())
  }

  async detectSlippiReplays(event: IpcMainEvent, data: RequestEnvelope<null>) {
    const { requestId } = unpackRequest<null>(data)
    return reply(
      event,
      'detectSlippiReplays',
      requestId,
      await detectSlippiReplayDir(),
    )
  }

  async validateDolphinPath(
    event: IpcMainEvent,
    data: RequestEnvelope<string>,
  ) {
    const { requestId, payload } = unpackRequest<string>(data)
    const result = await checkDolphinPath(payload ?? '')
    return reply(event, 'validateDolphinPath', requestId, result)
  }

  async validateIsoPath(event: IpcMainEvent, data: RequestEnvelope<string>) {
    const { requestId, payload: isoPath } = unpackRequest<string>(data)

    if (!isoPath) {
      return reply(event, 'validateIsoPath', requestId, {
        valid: false,
        message: 'No path provided.',
      })
    }

    try {
      await fsPromises.access(isoPath)
    } catch {
      return reply(event, 'validateIsoPath', requestId, {
        valid: false,
        message: 'File does not exist at this path.',
      })
    }

    try {
      const fd = await fsPromises.open(isoPath, 'r')
      const buf = Buffer.alloc(6)
      await fd.read(buf, 0, 6, 0)
      await fd.close()
      const gameId = buf.toString('ascii')

      if (gameId === 'GALE01') {
        return reply(event, 'validateIsoPath', requestId, {
          valid: true,
          message: 'NTSC Melee ISO detected (GALE01).',
        })
      }

      if (gameId === 'GALP01') {
        return reply(event, 'validateIsoPath', requestId, {
          valid: false,
          message:
            'This is a PAL Melee ISO (GALP01). Slippi requires the NTSC version (GALE01).',
        })
      }

      if (gameId === 'GALJ01') {
        return reply(event, 'validateIsoPath', requestId, {
          valid: false,
          message:
            'This is a Japanese Melee ISO (GALJ01). Slippi requires the NTSC version (GALE01).',
        })
      }

      return reply(event, 'validateIsoPath', requestId, {
        valid: false,
        message: `This does not appear to be a Melee ISO (got game ID "${gameId}"). Select an NTSC SSBM ISO (GALE01).`,
      })
    } catch {
      return reply(event, 'validateIsoPath', requestId, {
        valid: false,
        message: 'Could not read this file. Make sure it is a valid .iso file.',
      })
    }
  }

  cleanup() {
    // Kill active video job. Its per-worker Dolphin folders (profile + dump)
    // are removed below too: on quit the job's own cleanup may not get to run.
    // getTempDirs is optional on the job controller (slpToVideo's recorder
    // exposes it when it tracks them); without it, cleanupStaleTempDirs at the
    // next start catches what is left.
    if (this.activeVideoJob) {
      const job = this.activeVideoJob as VideoJobController & {
        getTempDirs?: () => string[]
      }
      try {
        for (const dir of job.getTempDirs?.() ?? []) this.activeTmpDirs.add(dir)
      } catch (_) {
        // best effort
      }
      this.videoStopRequested = true
      this.activeVideoJob.cancel()
      this.activeVideoJob = null
    }

    // A Video Tools job: without this its ffmpeg kept encoding after the app
    // had quit.
    this.videoToolsJob?.abort()

    // Kill playback
    this.playbackAborted = true
    this.activePlayback?.abort()
    this.activePlayback = null

    // Clean up temp directories. Synchronous (the app is quitting); retries
    // because Windows keeps a file locked for a moment after Dolphin dies.
    for (const dir of this.activeTmpDirs) {
      try {
        fs.rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        })
      } catch (err) {
        logMain('cleanup: could not remove temp folder', { dir, err })
      }
    }
    this.activeTmpDirs.clear()
  }
}
