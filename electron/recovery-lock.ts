import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertRecoveryPath } from './recovery-files'

const held = new Map<string, DatabaseSync>()

function inspectLock(file: string, previous?: fs.BigIntStats): fs.BigIntStats | undefined {
  assertRecoveryPath(file)
  // SQLite can recover or remove existing sidecars even when journaling is off.
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) throw new Error('找回锁旁有异常文件。')
  }
  const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (stats && (!stats.isFile() || stats.nlink !== 1n || stats.size !== 0n)) {
    throw new Error('找回锁必须是单链接的空文件。')
  }
  if (previous && (stats?.dev !== previous.dev || stats.ino !== previous.ino)) {
    throw new Error('找回锁文件发生变化。')
  }
  return stats
}

/** Keep the empty inode across releases. Ownership lasts only as long as the OS lock. */
export function tryRecoveryLock(file: string): (() => void) | null {
  if (!path.isAbsolute(file)) throw new Error('找回锁路径无效。')
  if (held.has(file)) return null
  const before = inspectLock(file)
  // Never open and close a second raw fd here: on POSIX that could release
  // the process's SQLite record locks, even for a different connection.
  const db = new DatabaseSync(file, { timeout: 0, allowExtension: false })
  try {
    const opened = inspectLock(file, before)
    if (!opened) throw new Error('找回锁文件不存在。')
    // BEGIN alone can succeed on a read-only fallback connection. Require
    // a writable transaction, with the metadata page kept in memory only.
    db.exec('PRAGMA journal_mode=MEMORY; PRAGMA cache_spill=OFF; BEGIN EXCLUSIVE; PRAGMA user_version=0')
    inspectLock(file, opened)
  } catch (error) {
    db.close()
    if (error && typeof error === 'object' && 'errcode' in error && error.errcode === 5) return null // SQLITE_BUSY
    throw error
  }
  held.set(file, db)
  return () => {
    if (held.get(file) !== db) return
    db.close() // rolls back, including user_version
    held.delete(file)
  }
}
