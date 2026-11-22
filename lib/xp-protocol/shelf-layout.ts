import { XP_MAX_COLS, XP_MAX_ROWS } from './constants'

/**
 * A machine's physical shelf layout: shelves top to bottom, each a list of
 * slot numbers left to right. The XP controller addresses a coil by
 * row = shelf position (1-based) and column = position on the shelf (1-based).
 *
 * Mirrored in the kiosk (vending-xp `services/xp-frame.ts`); keep in sync.
 */
export type ShelfLayout = number[][]

/** The first machine model: two single-coil shelves, then three with two coils. */
export const DEFAULT_SHELF_LAYOUT: ShelfLayout = [
  [1],
  [2],
  [3, 4],
  [5, 6],
  [7, 8]
]

/**
 * Returns an error message, or null if the layout is valid: 1-10 shelves of
 * 1-10 slots each, and the slots are exactly 1..N with each used once.
 */
export function validateShelfLayout(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) {
    return 'Нужен хотя бы один ряд'
  }
  if (value.length > XP_MAX_ROWS) {
    return `Максимум ${XP_MAX_ROWS} рядов (контроллер XP)`
  }

  const seen = new Set<number>()
  for (const [i, shelf] of value.entries()) {
    if (!Array.isArray(shelf) || shelf.length === 0) {
      return `Ряд ${i + 1} пустой`
    }
    if (shelf.length > XP_MAX_COLS) {
      return `Ряд ${i + 1}: максимум ${XP_MAX_COLS} слотов (контроллер XP)`
    }
    for (const slot of shelf) {
      if (!Number.isInteger(slot) || slot < 1) {
        return `Ряд ${i + 1}: «${slot}» — не номер слота`
      }
      if (seen.has(slot)) return `Слот ${slot} указан дважды`
      seen.add(slot)
    }
  }

  for (let slot = 1; slot <= seen.size; slot++) {
    if (!seen.has(slot)) {
      return `Слоты должны идти без пропусков от 1 до ${seen.size}: нет слота ${slot}`
    }
  }
  return null
}

export function isShelfLayout(value: unknown): value is ShelfLayout {
  return validateShelfLayout(value) === null
}

/**
 * Builds a layout from the number of coils on each shelf, top to bottom.
 * Slots are numbered top to bottom, left to right, like the shelf labels.
 */
export function countsToLayout(counts: number[]): ShelfLayout {
  let next = 1
  return counts.map(n => Array.from({ length: n }, () => next++))
}

export function layoutToCounts(layout: ShelfLayout): number[] {
  return layout.map(shelf => shelf.length)
}

/**
 * Slots (from `slots`) whose motor address would change, or which would no
 * longer exist, going from `before` to `after`. A product stays attached to
 * its slot number, so moving an occupied slot would put it on a different coil.
 */
export function movedSlots(
  before: ShelfLayout,
  after: ShelfLayout,
  slots: number[]
): number[] {
  return slots
    .filter(slot => {
      const a = slotAddress(before, slot)
      const b = slotAddress(after, slot)
      return !b || !a || a.row !== b.row || a.col !== b.col
    })
    .sort((x, y) => x - y)
}

/** Controller address of a slot, or null if the slot isn't in the layout. */
export function slotAddress(
  layout: ShelfLayout,
  slot: number
): { row: number; col: number } | null {
  for (const [r, shelf] of layout.entries()) {
    const c = shelf.indexOf(slot)
    if (c !== -1) return { row: r + 1, col: c + 1 }
  }
  return null
}
