/**
 * 开票的每次操作都带一个编号，服务器靠它认出“这是同一次”。没收到明确结果之前内容没变，就一直用同一个，
 * 重复点也不会开出两张；内容改过、或者服务器明确回了结果，下一次换新的。
 */
export function createOperationIds(createId: () => string = () => crypto.randomUUID()) {
  const pending = new Map<string, string>()
  return {
    idFor(content: unknown): string {
      const key = JSON.stringify(content)
      const known = pending.get(key)
      if (known) return known
      const id = createId()
      pending.set(key, id)
      return id
    },
    settle(content: unknown): void {
      pending.delete(JSON.stringify(content))
    },
  }
}

/** 这几种都说不准服务器收没收到，编号要留着。 */
export function isOutcomeUnknown(code: string): boolean {
  return code === 'RESULT_UNKNOWN' || code === 'NETWORK_ERROR' || code === 'SERVER_ERROR' || code === 'UNEXPECTED'
}
