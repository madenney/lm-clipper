// How a step's input is split between worker threads (Filter.run3).

export type Slice = {
  bottom: number
  top: number
  completed: number
  id: number
}

export function createSlices(
  totalRows: number,
  numberOfSlices: number,
  /** Positions before the first one to read (append runs). */
  offset = 0,
) {
  if (totalRows <= 0 || numberOfSlices <= 0) return []

  const slicesCount = Math.min(totalRows, numberOfSlices)
  const sliceSize = Math.floor(totalRows / slicesCount)
  const remainder = totalRows % slicesCount
  const slices: Slice[] = []

  let currentBottom = 1 + offset

  for (let i = 0; i < slicesCount; i += 1) {
    let currentTop = currentBottom + sliceSize - 1
    if (i < remainder) {
      currentTop += 1
    }

    slices.push({
      bottom: currentBottom,
      top: currentTop,
      completed: 0,
      id: i + 1,
    })
    currentBottom = currentTop + 1
  }

  return slices
}
