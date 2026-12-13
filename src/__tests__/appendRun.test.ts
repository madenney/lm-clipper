/**
 * @jest-environment node
 *
 * Append runs (main/appendRun.ts): how far a step got, the positions an append skips, taking
 * back an unfinished append, and the slices an append reads. On node:sqlite (better-sqlite3 is
 * built for Electron's ABI).
 */
import type Database from 'better-sqlite3'
import {
  countIdsUpTo,
  deleteRowsAfterSource,
  sourceWatermark,
} from '../main/appendRun'
import { createSlices } from '../models/slices'

jest.mock('electron', () => ({}))

// eslint-disable-next-line global-require
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (_path: string) => any
}

function project() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT); CREATE TABLE filter_1 (id INTEGER PRIMARY KEY AUTOINCREMENT, JSON TEXT)',
  )
  // Games 1..10, with gaps where games were removed (3 and 7).
  for (let i = 1; i <= 10; i++)
    db.prepare('INSERT INTO files (id, path) VALUES (?, ?)').run(i, `g${i}`)
  db.exec('DELETE FROM files WHERE id IN (3, 7)')
  // Results from games 1, 2, 5 and 6 (4 had none), in the order threads wrote them.
  for (const sid of [5, 1, 6, 2, 5])
    db.prepare('INSERT INTO filter_1 (JSON) VALUES (?)').run(
      JSON.stringify({ _sourceId: sid }),
    )
  return db as unknown as Database.Database
}

describe('appendRun', () => {
  it('a step got as far as its largest source row; none means 0', () => {
    const db = project()
    expect(sourceWatermark(db, 'filter_1')).toBe(6)
    db.exec('DELETE FROM filter_1')
    expect(sourceWatermark(db, 'filter_1')).toBe(0)
  })

  it('counts the input positions up to a row id (gaps included)', () => {
    const db = project()
    expect(countIdsUpTo(db, 'files', 6)).toBe(5) // ids 1, 2, 4, 5, 6
    expect(countIdsUpTo(db, 'files', 0)).toBe(0)
  })

  it('takes back exactly the rows an append added', () => {
    const db = project()
    db.prepare('INSERT INTO filter_1 (JSON) VALUES (?)').run(
      JSON.stringify({ _sourceId: 9 }),
    )
    db.prepare('INSERT INTO filter_1 (JSON) VALUES (?)').run(
      JSON.stringify({ _sourceId: 10 }),
    )
    expect(deleteRowsAfterSource(db, 'filter_1', 6)).toBe(2)
    expect(sourceWatermark(db, 'filter_1')).toBe(6)
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM filter_1').get() as { n: number })
        .n,
    ).toBe(5)
  })

  it('refuses a table name that is not one', () => {
    expect(() =>
      sourceWatermark(project(), 'x"; DROP TABLE files; --'),
    ).toThrow()
  })

  it('an append reads the positions after the skipped ones, all of them, once', () => {
    expect(createSlices(5, 2, 0).map((s) => [s.bottom, s.top])).toEqual([
      [1, 3],
      [4, 5],
    ])
    const slices = createSlices(3, 2, 5).map((s) => [s.bottom, s.top])
    expect(slices).toEqual([
      [6, 7],
      [8, 8],
    ])
  })
})
