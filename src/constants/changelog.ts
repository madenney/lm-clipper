/**
 * What changed in each release, newest first. Shown once after an update ("What's new")
 * and always in Settings > About > What's new / Help > What's New.
 *
 * Add an entry for EVERY release before you tag it (docs/packaging.md "Changelog"):
 * `version` must match package.json. Write for players, not developers: what they can
 * now do, one plain sentence each. No internal or owner-only tools.
 */
export interface ChangelogGroup {
  heading: string
  items: string[]
}

export interface ChangelogEntry {
  version: string
  /** Release date, YYYY-MM-DD. */
  date: string
  /** One line under the version number. */
  summary: string
  groups: ChangelogGroup[]
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: '3.0.5',
    date: '2026-12-12',
    summary: 'Recording and playing whole games works again on a new project.',
    groups: [
      {
        heading: 'Fixes',
        items: [
          'Recording or playing games picked in the Game Filter before it had been run found nothing ("No clips to generate.") and the spinner never stopped. It now records the games you picked.',
          'When a recording can\'t start, the reason stays on screen and Play / Record come back, instead of a spinner that never ends.',
          'Clipper no longer offers to empty a project whose drive or network share isn\'t connected.',
        ],
      },
    ],
  },
  {
    version: '3.0.4',
    date: '2026-11-20',
    summary:
      'A safety update: Clipper now needs an up-to-date Slippi Playback Dolphin.',
    groups: [
      {
        heading: 'Safety',
        items: [
          'Clipper no longer plays or records with a Slippi Playback Dolphin older than 3.5.2. Older versions could run harmful code hidden in a replay file. If yours is older, open the Slippi Launcher: it updates Dolphin by itself.',
          'Invisible and right-to-left characters in player names are left out of video file names, so a name cannot disguise a file.',
        ],
      },
      {
        heading: 'Changes',
        items: ['The usage-stats notice has a clear OK button.'],
      },
    ],
  },
  {
    version: '3.0.3',
    date: '2026-11-18',
    summary: 'A fix for importing new Slippi games automatically.',
    groups: [
      {
        heading: 'Fixes',
        items: [
          'Import new Slippi games automatically could miss a game that was already being played when another game was imported. It now picks up every game when it ends.',
        ],
      },
    ],
  },
  {
    version: '3.0.2',
    date: '2026-11-18',
    summary:
      'New Slippi games come in by themselves, and clips can end on the GAME! screen.',
    groups: [
      {
        heading: 'New',
        items: [
          'Import new Slippi games automatically: turn it on in Settings > Project, and every game you play is added to the open project as soon as it ends.',
          'Include the GAME! ending: turn it on in Settings > Recording, and a clip that ends at the end of its game keeps going through the last KO and the GAME! screen.',
        ],
      },
    ],
  },
  {
    version: '3.0.1',
    date: '2026-11-15',
    summary:
      'Video Tools, your own overlay font and size, and recording fixes.',
    groups: [
      {
        heading: 'Video Tools',
        items: [
          'Stitch is now Video Tools: a film button that is always in the top bar.',
          'Combine clips into one video, compress it to a smaller size for uploading, or compress one video by itself. Each quality shows the size it will make.',
          'A combine can be cancelled, and Clipper remembers the quality you picked last.',
        ],
      },
      {
        heading: 'Overlay',
        items: [
          'Use your own font for the video overlay: Settings > Overlay > Font > Import font (.ttf, .otf, .ttc, .woff, .woff2).',
          'Choose the overlay text size, and see a preview drawn exactly as the video will show it.',
          'The overlay text sits in the middle of its box, and the box runs right to the edge of the video.',
        ],
      },
      {
        heading: 'Fixes',
        items: [
          'Recording at 2.5x or 4x widescreen, or at 2x with widescreen off, made no video on Linux. It works now.',
          'Opening an edgeguard (or any clip that is not a combo) plays that clip in the replay player, instead of showing the whole game.',
        ],
      },
    ],
  },
  {
    version: '3.0.0',
    date: '2026-11-13',
    summary:
      'The Lunar Database is built in: find any combo or game and clip it without leaving Clipper.',
    groups: [
      {
        heading: 'Lunar Database',
        items: [
          'Download games: search the whole database by player, character, stage or tournament and download the games straight into your library.',
          'Pre-parsed moments: search combos and edgeguards across every game in the database, then download only the games you need.',
          'Downloads are fast and resumable, and come straight from storage.',
          'Downloaded games are kept compressed, so they take about 9 times less disk space.',
          'A Downloads panel shows what is coming, with your place in line.',
        ],
      },
      {
        heading: 'Recording',
        items: [
          'Recording windows stay hidden by default, so you can keep using your computer while clips record.',
          'Fast recording quality: high quality clips in a fraction of the time.',
          'Play, Record and Stitch sit at the top left; every recording option is in one Options menu.',
        ],
      },
      {
        heading: 'Filters',
        items: [
          'New AI Filter step: describe what you want, paste your own AI assistant’s answer, and Clipper runs it. Clipper never calls an AI itself.',
          'A game that cannot be read is skipped and counted instead of stopping a whole run, and Keep results saves what a run already found.',
          'Games with a computer player are left out by default, with an option to include them.',
        ],
      },
      {
        heading: 'The app',
        items: [
          'A new first screen, a Welcome guide, and a cleaner main view without the bottom bar.',
          'Dialogs keep the keyboard inside them and close with Esc, and you can move around the clip grid with the arrow keys (Enter opens a clip, Space selects it, P plays it, R records it).',
          'When an import or opening a project does not work, Clipper now says why.',
          'The console can follow several jobs at once, with search, copy and saved log files.',
          'This What’s new window: after every update you see what changed, and the full history lives in Settings > About.',
        ],
      },
    ],
  },
]
