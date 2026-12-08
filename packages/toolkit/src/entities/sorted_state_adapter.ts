import type {
  IdSelector,
  Comparer,
  EntityStateAdapter,
  Update,
  EntityId,
  DraftableEntityState,
} from './models'
import { createStateOperator } from './state_adapter'
import { createUnsortedStateAdapter } from './unsorted_state_adapter'
import {
  selectIdValue,
  ensureEntitiesArray,
  splitAddedUpdatedEntities,
  getCurrent,
} from './utils'

// Borrowed from Replay
export function findInsertIndex<T>(
  sortedItems: T[],
  item: T,
  comparisonFunction: Comparer<T>,
): number {
  let lowIndex = 0
  let highIndex = sortedItems.length
  while (lowIndex < highIndex) {
    let middleIndex = (lowIndex + highIndex) >>> 1
    const currentItem = sortedItems[middleIndex]
    const res = comparisonFunction(item, currentItem)
    if (res >= 0) {
      lowIndex = middleIndex + 1
    } else {
      highIndex = middleIndex
    }
  }

  return lowIndex
}

export function insert<T>(
  sortedItems: T[],
  item: T,
  comparisonFunction: Comparer<T>,
): T[] {
  const insertAtIndex = findInsertIndex(sortedItems, item, comparisonFunction)

  sortedItems.splice(insertAtIndex, 0, item)

  return sortedItems
}

function getInsertionRanks(
  entities: Record<EntityId, unknown>,
): Map<string, number> {
  const ranks = new Map<string, number>()
  let rank = 0

  // The property order of `entities` is the order in which entries were
  // inserted. A stable sort of `Object.values(entities)` therefore breaks
  // ties by that same order.
  for (const id of Object.keys(entities)) {
    ranks.set(id, rank++)
  }

  return ranks
}

export function createSortedStateAdapter<T, Id extends EntityId>(
  selectId: IdSelector<T, Id>,
  comparer: Comparer<T>,
): EntityStateAdapter<T, Id> {
  type R = DraftableEntityState<T, Id>

  const { removeOne, removeMany, removeAll } =
    createUnsortedStateAdapter(selectId)

  function findInsertIndexById(
    ids: Id[],
    item: T,
    entities: Record<Id, T>,
    comparisonFunction: Comparer<T>,
  ): number {
    let lowIndex = 0
    let highIndex = ids.length

    while (lowIndex < highIndex) {
      const middleIndex = (lowIndex + highIndex) >>> 1
      const currentItem = entities[ids[middleIndex]]
      const res = comparisonFunction(item, currentItem)
      if (res >= 0) {
        lowIndex = middleIndex + 1
      } else {
        highIndex = middleIndex
      }
    }

    return lowIndex
  }

  function findInsertIndexByIdWithRank(
    ids: Id[],
    item: T,
    entities: Record<Id, T>,
    ranks: Map<string, number>,
    comparisonFunction: Comparer<T>,
  ): number {
    const itemId = selectId(item)
    const itemRank = ranks.get(String(itemId))
    let lowIndex = 0
    let highIndex = ids.length

    while (lowIndex < highIndex) {
      const middleIndex = (lowIndex + highIndex) >>> 1
      const currentId = ids[middleIndex]
      const currentItem = entities[currentId]
      let res = comparisonFunction(item, currentItem)

      if (res === 0) {
        const currentRank = ranks.get(String(currentId))
        if (currentRank !== undefined && itemRank !== undefined) {
          // Ties are broken by the order in which entries were inserted, so
          // that the result is identical to a stable full-table sort.
          res = itemRank - currentRank
        }
      }

      if (res >= 0) {
        lowIndex = middleIndex + 1
      } else {
        highIndex = middleIndex
      }
    }

    return lowIndex
  }

  function insertById(
    ids: Id[],
    item: T,
    entities: Record<Id, T>,
    ranks?: Map<string, number>,
  ): void {
    const insertAtIndex = ranks
      ? findInsertIndexByIdWithRank(ids, item, entities, ranks, comparer)
      : findInsertIndexById(ids, item, entities, comparer)

    ids.splice(insertAtIndex, 0, selectId(item))
  }

  function addOneMutably(entity: T, state: R): void {
    return addManyMutably([entity], state)
  }

  function addManyMutably(
    newEntities: readonly T[] | Record<Id, T>,
    state: R,
    existingIds?: Id[],
  ): void {
    newEntities = ensureEntitiesArray(newEntities)

    const existingKeys = new Set<Id>(
      existingIds ?? getCurrent(state.ids as Id[]),
    )
    const addedKeys = new Set<Id>()
    const models = newEntities.filter((model) => {
      const modelId = selectIdValue(model, selectId)
      const notAdded = !addedKeys.has(modelId)
      if (notAdded) addedKeys.add(modelId)
      return !existingKeys.has(modelId) && notAdded
    })

    if (models.length === 0) {
      return
    }

    const currentIds = getCurrent(state.ids as Id[])
    const stateEntities = state.entities as Record<Id, T>

    for (const item of models) {
      stateEntities[selectIdValue(item, selectId)] = item
    }

    if (currentIds.length === 0) {
      state.ids = models
        .slice()
        .sort(comparer)
        .map((item) => selectId(item))
      return
    }

    const newIds = currentIds.slice()
    for (const item of models) {
      insertById(newIds, item, stateEntities)
    }
    state.ids = newIds
  }

  function setOneMutably(entity: T, state: R): void {
    return setManyMutably([entity], state)
  }

  function setManyMutably(
    newEntities: readonly T[] | Record<Id, T>,
    state: R,
  ): void {
    newEntities = ensureEntitiesArray(newEntities)

    if (newEntities.length === 0) {
      return
    }

    const stateEntities = state.entities as Record<Id, T>
    const currentIds = getCurrent(state.ids as Id[])
    const deduplicatedEntities = {} as Record<Id, T>
    const replacedIds = new Set<Id>()

    for (const item of newEntities) {
      const entityId = selectId(item)
      // For multiple items with the same ID, we should keep the last one.
      deduplicatedEntities[entityId] = item
    }
    newEntities = ensureEntitiesArray(deduplicatedEntities)

    for (const item of newEntities) {
      const entityId = selectIdValue(item, selectId)
      if (entityId in stateEntities) {
        replacedIds.add(entityId)
      }
      delete stateEntities[entityId]
    }

    for (const item of newEntities) {
      stateEntities[selectId(item)] = item
    }

    if (currentIds.length === 0) {
      state.ids = newEntities
        .slice()
        .sort(comparer)
        .map((item) => selectId(item))
      return
    }

    const newIds = currentIds.filter((id) => !replacedIds.has(id))
    for (const item of newEntities) {
      insertById(newIds, item, stateEntities)
    }

    if (!areArraysEqual(currentIds, newIds)) {
      state.ids = newIds
    }
  }

  function setAllMutably(
    newEntities: readonly T[] | Record<Id, T>,
    state: R,
  ): void {
    newEntities = ensureEntitiesArray(newEntities)
    state.entities = {} as Record<Id, T>
    state.ids = []

    setManyMutably(newEntities, state)
  }

  function updateOneMutably(update: Update<T, Id>, state: R): void {
    return updateManyMutably([update], state)
  }

  function updateManyMutably(
    updates: ReadonlyArray<Update<T, Id>>,
    state: R,
  ): void {
    let appliedUpdates = false
    const dirtyIds = new Set<Id>()
    const currentIds = getCurrent(state.ids as Id[])
    const stateEntities = state.entities as Record<Id, T>

    // Pre-merge all updates that target the same entity ID so that later
    // changes always win for every field—including `id`.  Without this step,
    // the first rename moves the entity to a new key; a subsequent update that
    // still targets the original key finds nothing and is silently dropped,
    // producing results inconsistent with the unsorted adapter.
    const updatesPerEntity: { [id: string]: Update<T, Id> } = {}
    for (const update of updates) {
      // Only collect updates for entities that currently exist (same guard
      // used by the unsorted adapter).
      if (update.id in stateEntities) {
        updatesPerEntity[update.id] = {
          id: update.id,
          changes: {
            ...updatesPerEntity[update.id]?.changes,
            ...update.changes,
          },
        }
      }
    }

    for (const update of Object.values(updatesPerEntity) as Update<T, Id>[]) {
      const entity: T | undefined = stateEntities[update.id]
      if (!entity) {
        continue
      }

      appliedUpdates = true

      const previousEntity = { ...entity } as T
      Object.assign(entity, update.changes)
      const newId = selectId(entity)

      if (update.id !== newId) {
        // We do support the case where updates can change an item's ID.
        // Moving the key also moves its insertion position to the end of
        // `entities`, which may change where it belongs among tied entities.
        dirtyIds.add(update.id)
        dirtyIds.add(newId)
        delete stateEntities[update.id]
        stateEntities[newId] = entity
      } else if (comparer(previousEntity, entity) !== 0) {
        dirtyIds.add(newId)
      }
    }

    if (!appliedUpdates || dirtyIds.size === 0) {
      return
    }

    const idsToInsert = new Set<Id>()
    for (const id of dirtyIds) {
      if (id in stateEntities) {
        idsToInsert.add(id)
      }
    }

    if (idsToInsert.size === 0) {
      return
    }

    const ranks = getInsertionRanks(stateEntities)
    const newIds = currentIds.filter((id) => !dirtyIds.has(id))

    for (const id of idsToInsert) {
      insertById(newIds, stateEntities[id], stateEntities, ranks)
    }

    if (!areArraysEqual(currentIds, newIds)) {
      state.ids = newIds
    }
  }

  function upsertOneMutably(entity: T, state: R): void {
    return upsertManyMutably([entity], state)
  }

  function upsertManyMutably(
    newEntities: readonly T[] | Record<Id, T>,
    state: R,
  ): void {
    const [added, updated, existingIdsArray] = splitAddedUpdatedEntities<T, Id>(
      newEntities,
      selectId,
      state,
    )

    if (added.length) {
      addManyMutably(added, state, existingIdsArray)
    }
    if (updated.length) {
      updateManyMutably(updated, state)
    }
  }

  function areArraysEqual(a: readonly unknown[], b: readonly unknown[]) {
    if (a.length !== b.length) {
      return false
    }

    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) {
        continue
      }
      return false
    }
    return true
  }

  return {
    removeOne,
    removeMany,
    removeAll,
    addOne: createStateOperator(addOneMutably),
    updateOne: createStateOperator(updateOneMutably),
    upsertOne: createStateOperator(upsertOneMutably),
    setOne: createStateOperator(setOneMutably),
    setMany: createStateOperator(setManyMutably),
    setAll: createStateOperator(setAllMutably),
    addMany: createStateOperator(addManyMutably),
    updateMany: createStateOperator(updateManyMutably),
    upsertMany: createStateOperator(upsertManyMutably),
  }
}
