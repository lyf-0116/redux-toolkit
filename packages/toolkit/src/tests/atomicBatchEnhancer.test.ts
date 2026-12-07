import {
  ATOMIC_BATCH_ROLLBACK,
  atomicBatchEnhancer,
  configureStore,
  createListenerMiddleware,
  createSlice,
  type AtomicBatchStore,
  type Middleware,
} from '@reduxjs/toolkit'

interface EditorState {
  items: Record<string, string>
  unsavedCount: number
  groupOrder: string[]
}

const initialState: EditorState = {
  items: { a: 'old', b: 'keep' },
  unsavedCount: 1,
  groupOrder: ['a', 'b'],
}

let shouldRejectValidation = false

const validationMiddleware: Middleware = () => (next) => (action) => {
  if (
    shouldRejectValidation &&
    (action as { type: string }).type === 'editor/groupOrderShifted'
  ) {
    throw new Error('415 validation rejected')
  }
  return next(action)
}

const editorSlice = createSlice({
  name: 'editor',
  initialState,
  reducers: {
    itemUpdated(state, action: { payload: { id: string; text: string } }) {
      state.items[action.payload.id] = action.payload.text
    },
    unsavedDecremented(state) {
      state.unsavedCount -= 1
    },
    groupOrderShifted(state) {
      state.groupOrder = [state.groupOrder[1], state.groupOrder[0]]
    },
    reducerBoom(state) {
      throw new Error('reducer blew up')
    },
  },
})

const { itemUpdated, unsavedDecremented, groupOrderShifted, reducerBoom } =
  editorSlice.actions

const makeStore = () =>
  configureStore({
    reducer: editorSlice.reducer,
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware().concat(validationMiddleware),
    enhancers: (getDefaultEnhancers) =>
      getDefaultEnhancers().concat(atomicBatchEnhancer()),
  }) as AtomicBatchStore<EditorState>

describe('atomicBatchEnhancer', () => {
  let store: ReturnType<typeof makeStore>
  let notifications: number

  beforeEach(() => {
    shouldRejectValidation = false
    store = makeStore()
    notifications = 0
    store.subscribe(() => {
      notifications++
    })
  })

  test('commits all related changes and notifies only once', () => {
    store.runAtomicBatch(() => {
      store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
      store.dispatch(unsavedDecremented())
      store.dispatch(groupOrderShifted())
    })

    expect(store.getState()).toEqual({
      items: { a: 'new', b: 'keep' },
      unsavedCount: 0,
      groupOrder: ['b', 'a'],
    })
    expect(notifications).toBe(1)
  })

  test('rolls back every staged change when a middle dispatch is rejected', () => {
    shouldRejectValidation = true

    expect(() =>
      store.runAtomicBatch(() => {
        store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
        store.dispatch(unsavedDecremented())
        store.dispatch(groupOrderShifted())
      }),
    ).toThrow('415 validation rejected')

    expect(store.getState()).toEqual(initialState)
    expect(notifications).toBe(0)
  })

  test('rolls back when a reducer throws', () => {
    expect(() =>
      store.runAtomicBatch(() => {
        store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
        store.dispatch(reducerBoom())
      }),
    ).toThrow('reducer blew up')

    expect(store.getState()).toEqual(initialState)
    expect(notifications).toBe(0)
  })

  test('hides intermediate states from getState inside the batch', () => {
    const reads: EditorState[] = []

    store.runAtomicBatch(() => {
      store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
      reads.push(store.getState())
      store.dispatch(unsavedDecremented())
      reads.push(store.getState())
    })

    expect(reads[0]).toEqual(initialState)
    expect(reads[1]).toEqual(initialState)
    expect(store.getState().items.a).toBe('new')
  })

  test('keeps external synchronous readers on the committed snapshot', () => {
    const spy = vi.fn(() => store.getState())

    store.runAtomicBatch(() => {
      store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
      spy()
      store.dispatch(unsavedDecremented())
      spy()
    })

    expect(spy).toHaveReturnedTimes(2)
    for (const result of spy.mock.results) {
      expect(result.value).toEqual(initialState)
    }
  })

  test('a retry after rollback commits cleanly without stacking changes', () => {
    shouldRejectValidation = true
    expect(() =>
      store.runAtomicBatch(() => {
        store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
        store.dispatch(groupOrderShifted())
      }),
    ).toThrow()

    shouldRejectValidation = false
    store.runAtomicBatch(() => {
      store.dispatch(itemUpdated({ id: 'a', text: 'new' }))
      store.dispatch(unsavedDecremented())
      store.dispatch(groupOrderShifted())
    })

    expect(store.getState()).toEqual({
      items: { a: 'new', b: 'keep' },
      unsavedCount: 0,
      groupOrder: ['b', 'a'],
    })
    expect(notifications).toBe(1)
  })

  test('nested batches roll back the outer batch when the inner one fails', () => {
    const outerWork = vi.fn()

    expect(() =>
      store.runAtomicBatch(() => {
        store.dispatch(itemUpdated({ id: 'a', text: 'outer' }))
        store.runAtomicBatch(() => {
          store.dispatch(unsavedDecremented())
          store.dispatch(reducerBoom())
        })
        outerWork()
      }),
    ).toThrow('reducer blew up')

    expect(outerWork).not.toHaveBeenCalled()
    expect(store.getState()).toEqual(initialState)
    expect(notifications).toBe(0)
  })

  test('nested successful batches publish a single notification', () => {
    store.runAtomicBatch(() => {
      store.dispatch(itemUpdated({ id: 'a', text: 'outer' }))
      store.runAtomicBatch(() => {
        store.dispatch(unsavedDecremented())
      })
    })

    expect(store.getState().unsavedCount).toBe(0)
    expect(notifications).toBe(1)
  })

  test('still runs every action through middleware at its original moment', () => {
    const seen: string[] = []
    const trackingMiddleware: Middleware = () => (next) => (action) => {
      seen.push((action as { type: string }).type)
      return next(action)
    }
    const trackedStore = configureStore({
      reducer: editorSlice.reducer,
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(trackingMiddleware),
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(atomicBatchEnhancer()),
    }) as AtomicBatchStore<EditorState>

    trackedStore.runAtomicBatch(() => {
      trackedStore.dispatch(itemUpdated({ id: 'a', text: 'x' }))
      trackedStore.dispatch(unsavedDecremented())
    })

    expect(seen).toEqual(['editor/itemUpdated', 'editor/unsavedDecremented'])
  })

  test('listeners inside the batch only see the committed snapshot', () => {
    const listenerMiddleware = createListenerMiddleware<EditorState>()
    const observed: number[] = []
    listenerMiddleware.startListening({
      predicate: () => true,
      effect: (_, api) => {
        observed.push(api.getState().unsavedCount)
      },
    })

    const listenerStore = configureStore({
      reducer: editorSlice.reducer,
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().prepend(listenerMiddleware.middleware),
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(atomicBatchEnhancer()),
    }) as AtomicBatchStore<EditorState>

    listenerStore.runAtomicBatch(() => {
      listenerStore.dispatch(unsavedDecremented())
    })
    // The effect ran during the batch, where reads are isolated on the
    // committed snapshot rather than the half-applied state.
    expect(observed).toEqual([1])
    expect(listenerStore.getState().unsavedCount).toBe(0)

    expect(() =>
      listenerStore.runAtomicBatch(() => {
        listenerStore.dispatch(unsavedDecremented())
        listenerStore.dispatch(reducerBoom())
      }),
    ).toThrow()
    // The rolled-back dispatch still fired its effect, but the partial
    // change was discarded: no committed state ever reflected it, and the
    // public store keeps its pre-batch value.
    expect(listenerStore.getState().unsavedCount).toBe(0)
  })

  test('the rollback sentinel never reaches the public timeline', () => {
    const timeline: string[] = []
    const recordingMiddleware: Middleware = () => (next) => (action) => {
      timeline.push((action as { type: string }).type)
      return next(action)
    }
    const recordedStore = configureStore({
      reducer: editorSlice.reducer,
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(recordingMiddleware),
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(atomicBatchEnhancer()),
    }) as AtomicBatchStore<EditorState>

    expect(() =>
      recordedStore.runAtomicBatch(() => {
        recordedStore.dispatch(itemUpdated({ id: 'a', text: 'x' }))
        recordedStore.dispatch(reducerBoom())
      }),
    ).toThrow()

    expect(timeline).not.toContain(ATOMIC_BATCH_ROLLBACK)
    expect(timeline).toEqual(['editor/itemUpdated', 'editor/reducerBoom'])
  })

  test('does not change normal dispatch and subscription behavior', () => {
    store.dispatch(itemUpdated({ id: 'a', text: 'x' }))
    expect(notifications).toBe(1)
    store.dispatch(unsavedDecremented())
    expect(notifications).toBe(2)
    expect(store.getState().items.a).toBe('x')
  })

  test('handles a new batch started synchronously from a subscriber', () => {
    const reentrantStore = makeStore()
    let reentered = false
    reentrantStore.subscribe(() => {
      if (!reentered && reentrantStore.getState().unsavedCount === 0) {
        reentered = true
        reentrantStore.runAtomicBatch(() => {
          reentrantStore.dispatch(
            itemUpdated({ id: 'b', text: 'from-listener' }),
          )
        })
      }
    })

    reentrantStore.runAtomicBatch(() => {
      reentrantStore.dispatch(unsavedDecremented())
    })

    expect(reentrantStore.getState()).toEqual({
      items: { a: 'old', b: 'from-listener' },
      unsavedCount: 0,
      groupOrder: ['a', 'b'],
    })
  })

  test('cooperates with the notification-only autoBatchEnhancer', () => {
    const combinedStore = configureStore({
      reducer: editorSlice.reducer,
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(atomicBatchEnhancer()),
    }) as AtomicBatchStore<EditorState>
    let combinedNotifications = 0
    combinedStore.subscribe(() => {
      combinedNotifications++
    })

    combinedStore.runAtomicBatch(() => {
      combinedStore.dispatch(itemUpdated({ id: 'a', text: 'x' }))
      combinedStore.dispatch(unsavedDecremented())
    })

    expect(combinedNotifications).toBe(1)
    expect(combinedStore.getState().items.a).toBe('x')
  })

  test('rolls back correctly after the reducer is replaced', () => {
    // Keep the same state shape, as code-replacement via injectable
    // reducers does. The swapped reducer still owns the transitions.
    const replacementSlice = createSlice({
      name: 'editor',
      initialState: initialState,
      reducers: {
        itemUpdated(state, action: { payload: { id: string; text: string } }) {
          state.items[action.payload.id] = action.payload.text
        },
        unsavedDecremented(state) {
          state.unsavedCount -= 1
        },
        boom() {
          throw new Error('replaced boom')
        },
      },
    })
    const replacedStore = makeStore()
    replacedStore.replaceReducer(replacementSlice.reducer)

    expect(replacedStore.getState()).toEqual(initialState)

    expect(() =>
      replacedStore.runAtomicBatch(() => {
        replacedStore.dispatch(
          replacementSlice.actions.itemUpdated({ id: 'a', text: 'new' }),
        )
        replacedStore.dispatch(replacementSlice.actions.unsavedDecremented())
        replacedStore.dispatch(replacementSlice.actions.boom())
      }),
    ).toThrow('replaced boom')

    expect(replacedStore.getState()).toEqual(initialState)
  })
})

describe('atomicBatchEnhancer type tests', () => {
  test('exposes a typed runAtomicBatch on the configured store', () => {
    const typedStore = configureStore({
      reducer: editorSlice.reducer,
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(atomicBatchEnhancer()),
    }) as AtomicBatchStore<EditorState>

    expectTypeOf(typedStore.runAtomicBatch).toEqualTypeOf<
      <R>(callback: () => R) => R
    >()

    const returned: string = typedStore.runAtomicBatch(() => {
      typedStore.dispatch(itemUpdated({ id: 'a', text: 'typed' }))
      return 'done'
    })
    expectTypeOf(returned).toEqualTypeOf<string>()
    expect(returned).toBe('done')
    expectTypeOf(typedStore.getState()).toEqualTypeOf<EditorState>()
  })
})
