/**
 * @jest-environment node
 *
 * Play and Record read the table the tray shows (3.0.4 bug: full games selected on a Game Filter step that
 * had not been run said "No clips to generate.": the tray showed `files`, Record looked in the step's empty table).
 */
import { rowTableFor } from '../lib/rowTable'

describe('rowTableFor', () => {
  const filters = [
    { id: 'game', type: 'files', isProcessed: false },
    { id: 'combos', type: 'slpParser', isProcessed: true },
  ]

  it('a Game Filter step that has not been run reads every imported game', () => {
    expect(rowTableFor(filters, 'game')).toBe('files')
  })

  it('a Game Filter step that has been run reads its own results', () => {
    expect(
      rowTableFor([{ id: 'game', type: 'files', isProcessed: true }], 'game'),
    ).toBe('game')
  })

  it('any other step, the files list itself and an unknown id are left as they are', () => {
    expect(rowTableFor(filters, 'combos')).toBe('combos')
    expect(rowTableFor(filters, 'files')).toBe('files')
    expect(rowTableFor(filters, 'gone')).toBe('gone')
    expect(rowTableFor(undefined, 'game')).toBe('game')
  })
})
