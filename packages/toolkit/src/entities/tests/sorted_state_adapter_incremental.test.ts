import { createEntityAdapter } from '@reduxjs/toolkit'

interface MarketRow {
  id: string
  changePercent: number
  sequence: number
}

function fullTableSort(
  state: { entities: Record<string, MarketRow> },
  comparer: (a: MarketRow, b: MarketRow) => number,
): string[] {
  return Object.values(state.entities)
    .slice()
    .sort(comparer)
    .map((row) => row.id)
}

describe('Sorted State Adapter incremental updates', () => {
  const comparer = (a: MarketRow, b: MarketRow) =>
    b.changePercent - a.changePercent

  function createMarketAdapter() {
    return createEntityAdapter<MarketRow>({
      sortComparer: comparer,
    })
  }

  it('keeps the insertion order for tied sort keys', () => {
    const adapter = createMarketAdapter()
    const state = adapter.setAll(adapter.getInitialState(), [
      { id: 'c', changePercent: 3, sequence: 0 },
      { id: 'a', changePercent: 1, sequence: 0 },
      { id: 'f', changePercent: 4, sequence: 0 },
      { id: 'b', changePercent: 2, sequence: 0 },
      { id: 'd', changePercent: 3, sequence: 0 },
      { id: 'e', changePercent: 3, sequence: 0 },
    ])

    expect(state.ids).toEqual(['f', 'c', 'd', 'e', 'b', 'a'])

    const updated = adapter.updateOne(state, {
      id: 'f',
      changes: { changePercent: 3 },
    })

    expect(updated.ids).toEqual(fullTableSort(updated, comparer))
    expect(updated.ids).toEqual(['c', 'f', 'd', 'e', 'b', 'a'])
  })

  it('matches a full-table sort after a batch of sort-key updates', () => {
    const adapter = createMarketAdapter()
    const state = adapter.setAll(adapter.getInitialState(), [
      { id: 'a', changePercent: 1, sequence: 0 },
      { id: 'b', changePercent: 2, sequence: 0 },
      { id: 'c', changePercent: 3, sequence: 0 },
      { id: 'd', changePercent: 3, sequence: 0 },
      { id: 'e', changePercent: 4, sequence: 0 },
    ])

    const updated = adapter.updateMany(state, [
      { id: 'a', changes: { changePercent: 3 } },
      { id: 'e', changes: { changePercent: 2 } },
      { id: 'c', changes: { changePercent: 1 } },
    ])

    expect(updated.ids).toEqual(fullTableSort(updated, comparer))
  })

  it('keeps ids and matches a full-table sort when only other fields change', () => {
    const adapter = createMarketAdapter()
    const state = adapter.setAll(adapter.getInitialState(), [
      { id: 'a', changePercent: 3, sequence: 0 },
      { id: 'b', changePercent: 3, sequence: 0 },
      { id: 'c', changePercent: 2, sequence: 0 },
    ])

    const updated = adapter.updateMany(state, [
      { id: 'a', changes: { sequence: 1 } },
      { id: 'b', changes: { sequence: 2 } },
    ])

    expect(updated.ids).toBe(state.ids)
    expect(updated.ids).toEqual(fullTableSort(updated, comparer))
  })

  it('keeps the ids reference when a sort-key update does not move entries', () => {
    const adapter = createMarketAdapter()
    const state = adapter.setAll(adapter.getInitialState(), [
      { id: 'a', changePercent: 3, sequence: 0 },
      { id: 'b', changePercent: 2, sequence: 0 },
      { id: 'c', changePercent: 1, sequence: 0 },
    ])

    const updated = adapter.updateOne(state, {
      id: 'b',
      changes: { changePercent: 2.5 },
    })

    expect(updated.ids).toBe(state.ids)
    expect(updated.ids).toEqual(fullTableSort(updated, comparer))
  })
})
