// Adding only the new games to a step that has already run ("append" runs; the owner's Jungle
// button uses them so thousands of parsed games are never parsed again).
//
// Every row a step writes carries `_sourceId`: the id of the input row it came from (for the
// first step, the game's id in `files`). Input rows only ever get larger ids as games are added,
// so once a step has finished, the largest `_sourceId` in its table marks how far it got: every
// input row up to it was read. Input rows after it that gave no results are read again by the
// next append run; they give no results again, so nothing is doubled.
import type Database from 'better-sqlite3'
import { validateTableId } from './tableId'

const SOURCE = `CAST(JSON_EXTRACT(JSON, '$._sourceId') AS INTEGER)`

/** The largest input row id this step's results come from (0 when it has none). */
export function sourceWatermark(
  db: Database.Database,
  tableId: string,
): number {
  validateTableId(tableId)
  const row = db
    .prepare(`SELECT MAX(${SOURCE}) AS m FROM "${tableId}"`)
    .get() as { m: number | null }
  return row.m ?? 0
}

/** How many rows of `tableId` have an id up to `upTo` (the positions an append run skips). */
export function countIdsUpTo(
  db: Database.Database,
  tableId: string,
  upTo: number,
): number {
  validateTableId(tableId)
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM "${tableId}" WHERE id <= ?`)
    .get(upTo) as { n: number }
  return row.n
}

/** Undo an append run that did not finish: drop the rows it added (input rows after `upTo`). */
export function deleteRowsAfterSource(
  db: Database.Database,
  tableId: string,
  upTo: number,
): number {
  validateTableId(tableId)
  return db.prepare(`DELETE FROM "${tableId}" WHERE ${SOURCE} > ?`).run(upTo)
    .changes
}
