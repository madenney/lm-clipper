import { missingBarView } from '../renderer/components/MissingReplaysBar'
import { nearlyAllMissing, type MissingReport } from '../main/missingReplays'

const report = (over: Partial<MissingReport>): MissingReport => ({
  projectPath: '/p.lunar',
  total: 100,
  missing: 0,
  repointed: 0,
  folders: [],
  downloadable: [],
  ...over,
})

describe('missing replays warning', () => {
  it('a share or drive that is not connected (nearly every game missing): only Check again and Locate', () => {
    const view = missingBarView(
      report({
        total: 3_305_289,
        missing: 3_305_193,
        folders: [{ folder: '/mnt/share/netplay/2024-01', count: 900 }],
        downloadable: ['a', 'b'],
      }),
    )
    expect(view).toMatchObject({
      recheck: true,
      download: false,
      remove: false,
    })
    expect(view.message).toContain("can't be found")
    expect(view.message).toContain('Check again')
  })

  it('exactly 90% counts as nearly all; just under does not', () => {
    expect(missingBarView(report({ missing: 90 })).remove).toBe(false)
    expect(missingBarView(report({ missing: 89 })).remove).toBe(true)
    expect(nearlyAllMissing({ total: 100, missing: 90 })).toBe(true)
    expect(nearlyAllMissing({ total: 100, missing: 89 })).toBe(false)
    expect(nearlyAllMissing({ total: 0, missing: 0 })).toBe(false)
  })

  it('a few missing games keep the usual choices', () => {
    const view = missingBarView(report({ missing: 3, downloadable: ['x'] }))
    expect(view).toMatchObject({ recheck: false, download: true, remove: true })
    expect(view.message).toBe(
      '3 replays in this project are missing from disk (moved or deleted).',
    )
  })

  it('most of the missing games in one folder: says which folder', () => {
    const view = missingBarView(
      report({
        missing: 40,
        folders: [{ folder: '/media/usb/slp', count: 30 }],
      }),
    )
    expect(view.message).toBe(
      'Folder not found: /media/usb/slp (30 replays, 10 more elsewhere). Reconnect the drive, or locate them.',
    )
    expect(view.remove).toBe(true)
  })
})
