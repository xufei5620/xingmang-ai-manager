/** 一处做好了、还没到硬盘上的东西。 */
export interface UnsavedSource {
  count(): number
  /** 再存一次，等它有结果。存没存上再看 `count`。 */
  save(): Promise<unknown>
  subscribe(listener: () => void): () => void
}

export interface UnsavedWork extends UnsavedSource {
  add(source: UnsavedSource): () => void
}

function createUnsavedWork(): UnsavedWork {
  const sources = new Map<UnsavedSource, () => void>()
  const listeners = new Set<() => void>()

  function changed(): void {
    for (const listener of [...listeners]) listener()
  }

  return {
    count: () => [...sources.keys()].reduce((total, source) => total + source.count(), 0),
    async save() {
      await Promise.allSettled([...sources.keys()].map((source) => source.save()))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(source) {
      sources.set(source, source.subscribe(changed))
      changed()
      return () => {
        sources.get(source)?.()
        sources.delete(source)
        changed()
      }
    },
  }
}

const known = new WeakMap<object, UnsavedWork>()

/** 按这一次登录的人分开（见 HostPageProps 的 accountScope），换了人这一份就没了。页面登记进来，外壳在退出、换号、关软件之前问。 */
export function unsavedWorkOf(accountScope: object): UnsavedWork {
  let work = known.get(accountScope)
  if (!work) {
    work = createUnsavedWork()
    known.set(accountScope, work)
  }
  return work
}

/** 存不动的时候也不能让客户干等着关不掉窗口。 */
const longestWait = 2_000

/** 走之前再存一次，交回还剩几个没存上的。 */
export async function saveBeforeLeaving(work: Pick<UnsavedWork, 'count' | 'save'>, wait = longestWait): Promise<number> {
  if (work.count() === 0) return 0
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work.save(), new Promise<void>((resolve) => { timer = setTimeout(resolve, wait) })])
  clearTimeout(timer)
  return work.count()
}
