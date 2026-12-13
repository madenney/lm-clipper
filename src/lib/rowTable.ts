/**
 * The table a step's rows come from. A Game Filter step that has not been run has no rows of its own:
 * the tray shows every imported game instead (the `files` table, Tray.tsx viewTable), so Play and
 * Record must read the same table or they find nothing (3.0.4: "No clips to generate." on full games).
 */
export function rowTableFor(
  filters: { id: string; type?: string; isProcessed?: boolean }[] | undefined,
  filterId: string,
): string {
  const step = filters?.find((f) => f.id === filterId)
  return step?.type === 'files' && !step.isProcessed ? 'files' : filterId
}
