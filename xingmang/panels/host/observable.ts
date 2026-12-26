export interface Observable<TState> {
  getState(): TState
  setState(update: (current: TState) => TState): void
  subscribe(listener: () => void): () => void
}

/** 一份状态加订阅，给 useSyncExternalStore 用。没变就不通知。 */
export function createObservable<TState>(initial: TState): Observable<TState> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    setState(update) {
      const next = update(state)
      if (next === state) return
      state = next
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
