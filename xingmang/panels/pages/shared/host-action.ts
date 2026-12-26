export interface HostActionSuccess {
  readonly ok: true
}

export interface HostActionFailure {
  readonly ok: false
  /** 直接给客户看的中文原因。没有就不传，页面用自己的说法。 */
  readonly message?: string
  /** 客户自己在系统窗口里点了取消：什么都没做，也不用提示。 */
  readonly canceled?: true
}

/** 页面交给主程序做的一件事，做完回一个结果。 */
export type HostActionResult = HostActionSuccess | HostActionFailure

export type MaybePromise<TValue> = TValue | Promise<TValue>

export interface HostActionRunner {
  /**
   * 同一个 key 没做完以前，再点一次不会重复做。
   * 页面已经离开、换了账号、客户自己取消，或者重复点了，都返回 undefined：没有结果要写到页面上。
   */
  run<TSuccess extends HostActionSuccess>(
    key: string,
    action: () => MaybePromise<TSuccess | HostActionFailure>,
    fallbackMessage: string,
  ): Promise<TSuccess | { readonly ok: false; readonly message: string } | undefined>
  /** 之前交出去的都作废，晚到的结果不再画到页面上。 */
  reset(): void
}

export function createHostActionRunner(onBusyChange: (busy: ReadonlySet<string>) => void): HostActionRunner {
  let generation = 0
  let inFlight = new Set<string>()

  return {
    async run(key, action, fallbackMessage) {
      if (inFlight.has(key)) return undefined
      const started = generation
      const running = inFlight
      running.add(key)
      onBusyChange(new Set(running))
      try {
        const result = await action()
        if (started !== generation) return undefined
        if (result.ok) return result
        return result.canceled ? undefined : { ok: false, message: result.message || fallbackMessage }
      } catch {
        // 主程序那边抛出来的原文可能带路径或英文，不给客户看。
        return started === generation ? { ok: false, message: fallbackMessage } : undefined
      } finally {
        running.delete(key)
        if (started === generation) onBusyChange(new Set(running))
      }
    },
    reset() {
      generation += 1
      inFlight = new Set()
      onBusyChange(inFlight)
    },
  }
}
