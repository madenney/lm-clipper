// Owner-only extension point, empty in this build.
import type { IpcMain } from 'electron'
import type { ArchiveInterface, ConfigInterface } from '../constants/types'
import type { OverlayProvider } from '../main/slpToVideo'

export type OwnerDeps = {
  getConfig: () => ConfigInterface
  saveConfig: () => void
  getArchive: () => ArchiveInterface | null
  /** Open this project in the window (as from the recent-projects menu). */
  openProject: (_projectPath: string) => void
  /** Close this project if it is the open one. */
  releaseProject: (_projectPath: string) => Promise<void>
  /** Make a new project at this path, open it and show it in the window. */
  createProject: (_projectPath: string) => Promise<void>
  /** Take the open project's games whose file isn't under this folder out of it (files stay). */
  removeGamesOutside: (_folder: string) => Promise<number>
  projectGames: () => Promise<
    {
      id: number
      path: string | null
      players: string | null
      stage: number | null
      lastFrame: number | null
    }[]
  >
  removeGames: (_ids: number[]) => Promise<number>
  /** Import these files and folders into the open project (as if dropped on the window). */
  importPaths: (_paths: string[]) => void
  /** Is an import running or queued? */
  importBusy: () => boolean
  /** Is any step running? */
  stepsBusy: () => boolean
  /** Run one step of the open project; `append`: only what it hasn't read yet. */
  runStep: (
    _filterId: string,
    _opts: { append?: boolean },
  ) => Promise<{ error?: string; message?: string; stopped?: boolean }>
  /** Let something else supply clips' overlay pictures (null: Clipper's label only). */
  setOverlayProvider: (_provider: OverlayProvider | null) => void
}

export function startOwnerTools(_ipcMain: IpcMain, _deps: OwnerDeps): void {}

/** Files Clipper's cleanup must leave alone: none in this build. */
export function ownerKeptPaths(_config: ConfigInterface): string[] {
  return []
}
