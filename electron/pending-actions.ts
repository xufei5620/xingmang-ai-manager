/** 每个服务各有一份。重复操作不排队，也不把第一次的结果交给另一次请求。 */
export function createPendingActions() {
  const pending = new Set<string>()

  return async function run<T, B = T>(key: string, action: () => Promise<T>, onBusy: () => B): Promise<T | B> {
    if (pending.has(key)) return onBusy()
    pending.add(key)
    try {
      return await action()
    } finally {
      pending.delete(key)
    }
  }
}
