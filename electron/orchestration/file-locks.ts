/**
 * 谁在改哪个文件。锁到这一项检查通过才放，不是写完就放，因为可能退回重做。
 * 几组分工用同一个文件夹时共用一张表，编号由调用方带上文件夹。
 */
export interface FileLocks {
  /** 要么全拿到，要么一个都不拿；返回挡着的那几个，空的就是拿到了。 */
  acquire(holder: string, files: ReadonlyArray<string>): ReadonlyArray<string>
  holderOf(file: string): string | null
  filesOf(holder: string): ReadonlyArray<string>
  release(holder: string): void
  /** 记下在等谁。会成一圈时返回 false，调用方就别等了。 */
  wait(holder: string, blockers: ReadonlyArray<string>): boolean
  stopWaiting(holder: string): void
}

export function createFileLocks(): FileLocks {
  const holders = new Map<string, string>()
  const waits = new Map<string, ReadonlyArray<string>>()

  function reaches(from: string, target: string, seen: Set<string>): boolean {
    if (from === target) return true
    if (seen.has(from)) return false
    seen.add(from)
    return (waits.get(from) ?? []).some((next) => reaches(next, target, seen))
  }

  return {
    acquire(holder, files) {
      const blockers = [...new Set(files.map((file) => holders.get(file)).filter((value) => value !== undefined && value !== holder))] as string[]
      if (blockers.length === 0) for (const file of files) holders.set(file, holder)
      return blockers
    },
    holderOf: (file) => holders.get(file) ?? null,
    filesOf: (holder) => [...holders].filter(([, value]) => value === holder).map(([file]) => file),
    release(holder) {
      for (const [file, value] of holders) if (value === holder) holders.delete(file)
      waits.delete(holder)
    },
    wait(holder, blockers) {
      if (blockers.some((blocker) => reaches(blocker, holder, new Set()))) return false
      waits.set(holder, blockers)
      return true
    },
    stopWaiting: (holder) => void waits.delete(holder),
  }
}
