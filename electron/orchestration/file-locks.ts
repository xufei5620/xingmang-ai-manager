/**
 * 谁在改哪个文件。已授权的写入要等检查通过或任务停下才放，因为可能退回重做。
 * 几组分工用同一个文件夹时共用一张表，编号由调用方带上文件夹。
 */
export interface FileLocks {
  /** 要么全拿到，要么一个都不拿；返回挡着的那几个，空的就是拿到了。 */
  acquire(holder: string, files: ReadonlyArray<string>, approvalId?: string): ReadonlyArray<string>
  blockersOf(holder: string, files: ReadonlyArray<string>): ReadonlyArray<string>
  /** 只撤回这次审批的预留。已同意过、或还有别的审批需要的文件仍归原任务。 */
  cancelReservation(holder: string, approvalId: string): boolean
  holderOf(file: string): string | null
  filesOf(holder: string): ReadonlyArray<string>
  release(holder: string): void
  /** 记下在等谁。会成一圈时返回 false，调用方就别等了。 */
  wait(holder: string, blockers: ReadonlyArray<string> | (() => ReadonlyArray<string>), approvalId?: string): boolean
  stopWaiting(holder: string, approvalId?: string): void
}

export function createFileLocks(): FileLocks {
  // 同一项可以同时发几次请求。pending 为 null 表示已经答应过写入，不能再被拒绝别的请求放开。
  const holders = new Map<string, { holder: string; pending: Set<string> | null }>()
  const waits = new Map<string, Map<string, () => ReadonlyArray<string>>>()

  function blockersOf(holder: string, files: ReadonlyArray<string>): ReadonlyArray<string> {
    const blockers = new Set<string>()
    for (const file of files) {
      const lock = holders.get(file)
      if (lock && lock.holder !== holder) blockers.add(lock.holder)
    }
    return [...blockers]
  }

  function reaches(from: string, target: string, seen: Set<string>): boolean {
    if (from === target) return true
    if (seen.has(from)) return false
    seen.add(from)
    for (const blockers of waits.get(from)?.values() ?? []) {
      if (blockers().some((next) => reaches(next, target, seen))) return true
    }
    return false
  }

  return {
    blockersOf,
    acquire(holder, files, approvalId) {
      const blockers = blockersOf(holder, files)
      if (blockers.length > 0) return blockers
      for (const file of files) {
        const lock = holders.get(file)
        if (approvalId === undefined) holders.set(file, { holder, pending: null })
        else if (!lock) holders.set(file, { holder, pending: new Set([approvalId]) })
        else lock.pending?.add(approvalId)
      }
      return blockers
    },
    cancelReservation(holder, approvalId) {
      let released = false
      for (const [file, lock] of holders) {
        if (lock.holder !== holder || !lock.pending?.delete(approvalId) || lock.pending.size > 0) continue
        holders.delete(file)
        released = true
      }
      return released
    },
    holderOf: (file) => holders.get(file)?.holder ?? null,
    filesOf: (holder) => [...holders].filter(([, lock]) => lock.holder === holder).map(([file]) => file),
    release(holder) {
      for (const [file, lock] of holders) if (lock.holder === holder) holders.delete(file)
      waits.delete(holder)
    },
    wait(holder, blockers, approvalId = '') {
      // 等多个文件时只放开其中一个，依赖已经变了，不能沿用第一次看到的占用者。
      const current = typeof blockers === 'function' ? blockers : () => blockers
      if (current().some((blocker) => reaches(blocker, holder, new Set()))) return false
      const requests = waits.get(holder) ?? new Map<string, () => ReadonlyArray<string>>()
      requests.set(approvalId, current)
      waits.set(holder, requests)
      return true
    },
    stopWaiting(holder, approvalId) {
      const requests = waits.get(holder)
      if (approvalId !== undefined) requests?.delete(approvalId)
      if (approvalId === undefined || !requests?.size) waits.delete(holder)
    },
  }
}
