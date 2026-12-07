import type {
  Action,
  Reducer,
  Store,
  StoreEnhancer,
  UnknownAction,
} from 'redux'
import { isAction } from './reduxImports'

/**
 * Action type used internally to restore the pre-batch state when an atomic
 * batch has to roll back. This action is dispatched on the inner store, below
 * every other enhancer, so it never reaches middleware, listeners, or the
 * DevTools timeline.
 *
 * @public
 */
export const ATOMIC_BATCH_ROLLBACK = 'RTK_atomicBatch/rollback'

/**
 * A store augmented with {@link atomicBatchEnhancer}. The extra
 * {@link AtomicBatchStore.runAtomicBatch} method groups a sequence of
 * dispatches into a single atomic state transition.
 *
 * @public
 */
export type AtomicBatchStore<S = any, A extends Action = UnknownAction> = Store<
  S,
  A
> & {
  /**
   * Runs `callback` as an atomic batch. Every dispatch performed inside the
   * callback is processed through the full middleware chain at its original
   * moment, but the resulting state changes are only published when the
   * callback returns normally. If it throws (including from a reducer or a
   * rejected validation middleware), all of the staged changes are discarded
   * atomically, subscribers are never notified, and the error is rethrown.
   *
   * Reads via `getState()` performed by code participating in the batch keep
   * observing the last committed state until commit, so no reader can ever
   * observe a half-applied batch.
   */
  runAtomicBatch<R>(callback: () => R): R
}

/**
 * A Redux store enhancer that makes multi-dispatch updates atomic.
 *
 * Plain Redux (and the notification-only batching helpers such as
 * `redux`'s `batch` or the {@link autoBatchEnhancer}) still publish every
 * dispatch one at a time: if the second of three related dispatches is
 * rejected by validation middleware or a reducer throws, the first change is
 * already committed and visible, leaving the store in a half-applied state.
 * Subscribers may flash an intermediate value, `getState()` calls from
 * unrelated code can read the partial state, and retrying the whole workflow
 * stacks a second conflicting set of changes on top of the first one.
 *
 * This enhancer keeps the committed state untouched for the duration of a
 * batch:
 *
 * - dispatches inside {@link AtomicBatchStore.runAtomicBatch} still run through
 *   every middleware, including validation and side-effect middleware, at
 *   their original moment, so action-type-based matching and optimistic
 *   updates keep seeing the original actions in their original order;
 * - the underlying store still runs every reducer in order, but subscriber
 *   notifications are suppressed until the batch finishes, so the staged
 *   state is published exactly once when the whole batch succeeds;
 * - if anything throws, the staged state is discarded, the committed state is
 *   restored, subscribers are not notified for the rolled-back dispatches,
 *   and the error is rethrown so the caller can retry the whole batch;
 * - `getState()` keeps returning the last committed state during the batch, so
 *   no listener, thunk, or synchronous reader can observe a half-finished
 *   result;
 * - nested `runAtomicBatch` calls join the outermost batch, so an inner
 *   failure rolls back the outer batch as well instead of leaving the outer
 *   workflow partially applied.
 *
 * The enhancer is opt-in and must be the innermost enhancer (placed directly
 * around `applyMiddleware`) so that it can intercept every dispatch after all
 * middleware has run. With `configureStore`, append it after the default
 * enhancers:
 *
 * ```ts
 * configureStore({
 *   reducer,
 *   enhancers: (getDefaultEnhancers) =>
 *     getDefaultEnhancers().concat(atomicBatchEnhancer()),
 * })
 * ```
 *
 * @example
 * ```ts
 * try {
 *   store.runAtomicBatch(() => {
 *     dispatch(listItemUpdated(payload))
 *     dispatch(unsavedMarkerDecremented())
 *     dispatch(groupOrderShifted())
 *   })
 * } catch {
 *   // Nothing was committed; retrying cannot stack duplicate changes.
 * }
 * ```
 *
 * @public
 */
export const atomicBatchEnhancer =
  (): StoreEnhancer<{ runAtomicBatch: unknown }> =>
  (next) =>
  (...args) => {
    // Capture the reducer the store is created with. The wrapper stays in
    // place for the store's lifetime, while `baseReducer` is swapped out when
    // the public `replaceReducer` is called.
    const [reducer, preloadedState] = args as [
      Reducer<any, UnknownAction>,
      unknown?,
    ]
    let baseReducer = reducer as Reducer<any, UnknownAction>
    let restoreState: unknown
    const wrappedReducer: Reducer<any, UnknownAction> = (state, action) => {
      if (isAction(action) && action.type === ATOMIC_BATCH_ROLLBACK) {
        return restoreState
      }
      return baseReducer(state, action)
    }

    const store = next(wrappedReducer, preloadedState)

    let batchDepth = 0
    let committedSnapshot: unknown
    let isRollingBack = false
    let listenerSnapshot: Array<() => void> | undefined
    const listeners = new Map<() => void, () => void>()

    const notifyListeners = () => {
      // Publish the committed state exactly once per batch, using a snapshot
      // so listeners added or removed during the flush do not perturb it.
      listenerSnapshot ??= Array.from(listeners.values())
      listenerSnapshot.forEach((listener) => listener())
      listenerSnapshot = undefined
    }

    const rollback = () => {
      restoreState = committedSnapshot
      isRollingBack = true
      store.dispatch({ type: ATOMIC_BATCH_ROLLBACK })
      isRollingBack = false
      restoreState = undefined
    }

    const runAtomicBatch = <R>(callback: () => R): R => {
      if (batchDepth === 0) {
        batchDepth = 1
        // Remember the last committed state. Inner dispatches keep running
        // the reducers and advancing the underlying store, but that state is
        // hidden behind `getState` until the batch finishes.
        committedSnapshot = store.getState()
        let succeeded = false
        try {
          const result = callback()
          succeeded = true
          return result
        } catch (error) {
          // Discard every staged change and restore the committed state.
          // No notification is emitted, so the UI never flashes the
          // half-applied intermediate state.
          rollback()
          throw error
        } finally {
          committedSnapshot = undefined
          batchDepth = 0
          if (succeeded) {
            // Emit the single notification only after the batch flags are
            // cleared, so subscribers observe the committed state through
            // `getState` and can synchronously start a fresh, independent
            // batch rather than being treated as nested.
            notifyListeners()
          }
        }
      }

      // Nested batches reuse the staging area of the outermost batch. An
      // error here propagates to the outermost catch and rolls back
      // everything, so an inner failure can never commit on its own.
      batchDepth++
      try {
        return callback()
      } finally {
        batchDepth--
      }
    }

    return Object.assign({}, store, {
      replaceReducer(nextReducer: Reducer) {
        baseReducer = nextReducer as Reducer<any, UnknownAction>
        return store.replaceReducer(wrappedReducer)
      },
      subscribe(listener: () => void) {
        // Swallow the per-dispatch notifications emitted by the base store
        // while a batch is active. The real listener runs once on commit.
        const wrappedListener: typeof listener = () =>
          batchDepth === 0 && !isRollingBack && listener()
        const unsubscribe = store.subscribe(wrappedListener)
        listeners.set(wrappedListener, listener)
        listenerSnapshot = undefined
        return () => {
          unsubscribe()
          listeners.delete(wrappedListener)
          listenerSnapshot = undefined
        }
      },
      getState() {
        // While a batch is in flight, inner dispatches still advance the
        // underlying store one action at a time. Hide those intermediate
        // states and keep serving the last committed snapshot so that no
        // reader can observe a half-applied batch.
        return batchDepth > 0 ? (committedSnapshot as never) : store.getState()
      },
      runAtomicBatch,
    }) as any
  }
