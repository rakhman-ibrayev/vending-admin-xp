import {
  DEFAULT_SHELF_LAYOUT,
  countsToLayout,
  layoutToCounts,
  movedSlots,
  slotAddress,
  validateShelfLayout
} from './shelf-layout'

describe('slotAddress', () => {
  it('maps slots to row = shelf, column = position (verified on hardware)', () => {
    const expected = [
      [1, 1, 1],
      [2, 2, 1],
      [3, 3, 1],
      [4, 3, 2],
      [5, 4, 1],
      [6, 4, 2],
      [7, 5, 1],
      [8, 5, 2]
    ]
    for (const [slot, row, col] of expected) {
      expect(slotAddress(DEFAULT_SHELF_LAYOUT, slot)).toEqual({ row, col })
    }
  })

  it('follows the layout order, not the slot number', () => {
    expect(slotAddress([[1], [3, 2]], 2)).toEqual({ row: 2, col: 2 })
  })

  it('returns null for slots outside the layout', () => {
    for (const slot of [0, 9, 1.5, NaN]) {
      expect(slotAddress(DEFAULT_SHELF_LAYOUT, slot)).toBeNull()
    }
  })
})

describe('validateShelfLayout', () => {
  it('accepts the default layout and a full 10x10', () => {
    expect(validateShelfLayout(DEFAULT_SHELF_LAYOUT)).toBeNull()
    const full = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 10 }, (_, c) => r * 10 + c + 1)
    )
    expect(validateShelfLayout(full)).toBeNull()
  })

  it.each([
    ['not an array', { a: 1 }],
    ['no shelves', []],
    ['empty shelf', [[1], []]],
    ['11 shelves', Array.from({ length: 11 }, (_, i) => [i + 1])],
    ['11 slots on a shelf', [Array.from({ length: 11 }, (_, i) => i + 1)]],
    ['duplicate slot', [[1], [1, 2]]],
    ['gap', [[1], [3]]],
    ['zero', [[0, 1]]],
    ['fraction', [[1, 1.5]]],
    ['string', [['1']]]
  ])('rejects %s', (_, layout) => {
    expect(validateShelfLayout(layout)).not.toBeNull()
  })
})

describe('countsToLayout / layoutToCounts', () => {
  it('numbers slots top to bottom, left to right', () => {
    expect(countsToLayout([1, 1, 2, 2, 2])).toEqual(DEFAULT_SHELF_LAYOUT)
    expect(layoutToCounts(DEFAULT_SHELF_LAYOUT)).toEqual([1, 1, 2, 2, 2])
  })
})

describe('movedSlots', () => {
  it('allows changes that keep occupied slots on the same coil', () => {
    // Adding a coil to the last shelf only appends slot 9.
    expect(
      movedSlots(
        DEFAULT_SHELF_LAYOUT,
        countsToLayout([1, 1, 2, 2, 3]),
        [1, 2, 3, 4, 5, 6, 7, 8]
      )
    ).toEqual([])
  })

  it('flags occupied slots that shift to another coil', () => {
    // A third coil on shelf 3 renumbers everything below it; slot 4 stays at 3·2.
    expect(
      movedSlots(
        DEFAULT_SHELF_LAYOUT,
        countsToLayout([1, 1, 3, 2, 2]),
        [1, 4, 5, 8]
      )
    ).toEqual([5, 8])
  })

  it('flags occupied slots that disappear', () => {
    expect(
      movedSlots(DEFAULT_SHELF_LAYOUT, countsToLayout([1, 1, 2]), [3, 7, 6])
    ).toEqual([6, 7])
  })
})
