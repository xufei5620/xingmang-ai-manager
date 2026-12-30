import fs from 'node:fs'
import path from 'node:path'
import { assertNoReparseComponents, createUnchangedFileCheck, localPathPresentSync, readSafeUtf8FileSync } from '../safe-local-data'

const label = 'DeepSeek 桌面端安装包'
const changed = 'DeepSeek 桌面端安装目录已变化'
const receiptName = 'xingmang-download.v1'
const receiptBytes = 512
const active = new Set<string>()

function identity(stats: fs.BigIntStats): string {
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.uid].join(':')
}

function privateDirectory(directory: string): fs.BigIntStats {
  assertNoReparseComponents(directory, label)
  const stats = fs.lstatSync(directory, { bigint: true })
  if (!stats.isDirectory() || (process.getuid && (stats.uid !== BigInt(process.getuid()) || (stats.mode & 0o077n) !== 0n))) {
    throw new Error(changed)
  }
  return stats
}

function singleFileStats(file: string): fs.BigIntStats {
  const stats = fs.lstatSync(file, { bigint: true })
  if (!stats.isFile() || stats.nlink !== 1n || (process.getuid && stats.uid !== BigInt(process.getuid()))) throw new Error(changed)
  return stats
}

function header(file: string, folder: string, receipt: fs.BigIntStats): string {
  return [path.basename(path.dirname(file)), folder, path.basename(file), identity(receipt)].join('|')
}

function snapshot(stats: fs.BigIntStats): string {
  return [stats.size, stats.mtimeNs, stats.ctimeNs].join(':')
}

// Pin all three objects, not just a plausible name in the temp folder. Only
// update the exclusive descriptor, never reopen a receipt by path for writing.
export function trackDeepSeekDownload(file: string) {
  const directory = path.dirname(file)
  const folder = identity(privateDirectory(directory))
  const receipt = path.join(directory, receiptName)
  let fd: number | undefined
  let owned: string
  let record: string | undefined

  function checkFolder() {
    if (identity(privateDirectory(directory)) !== folder) throw new Error(changed)
  }

  // One fixed-size record, at most once per displayed percent and once after
  // close. An interruption between checkpoints leaves uncertain bytes alone.
  function checkpoint(written: number) {
    if (fd === undefined) throw new Error(changed)
    const marker = fs.fstatSync(fd, { bigint: true })
    const current = singleFileStats(file)
    if (marker.nlink !== 1n || identity(current) !== owned) throw new Error(changed)
    if (current.size !== BigInt(written)) return
    const value = [header(file, folder, marker), owned, snapshot(current)].join('|').padEnd(receiptBytes)
    if (Buffer.byteLength(value) !== receiptBytes || fs.writeSync(fd, value, 0) !== receiptBytes) throw new Error(changed)
    record = value
  }

  function onFileCreated(opened: fs.BigIntStats) {
    checkFolder()
    owned = identity(opened)
    fd = fs.openSync(receipt, 'wx', 0o600)
    active.add(folder)
    checkpoint(0)
  }

  async function release() {
    if (fd !== undefined) {
      active.delete(folder)
      fs.closeSync(fd)
    }
    checkFolder()
    if (localPathPresentSync(file)) return
    if (record && record.startsWith(header(file, folder, singleFileStats(receipt)) + '|')
      && readSafeUtf8FileSync(receipt, label, receiptBytes) === record) {
      await fs.promises.unlink(receipt)
      checkFolder()
    }
    await fs.promises.rmdir(directory)
  }

  return { onFileCreated, checkpoint, release }
}

/** Missing, malformed, moved or copied receipts never authorize cleanup. No path is taken from disk. */
export async function inspectDeepSeekDownload(directory: string, fileName: string) {
  try {
    const original = privateDirectory(directory)
    const folder = identity(original)
    if (active.has(folder)) return null
    const names = await fs.promises.readdir(directory)
    if (!names.includes(receiptName) || names.some(name => name !== receiptName && name !== fileName)) return null
    const file = path.join(directory, fileName)
    const receipt = path.join(directory, receiptName)
    const sameReceipt = createUnchangedFileCheck(receipt, label)
    if (!sameReceipt()) return null
    const record = readSafeUtf8FileSync(receipt, label, receiptBytes)
    const start = header(file, folder, singleFileStats(receipt)) + '|'
    if (record?.length !== receiptBytes || !record.startsWith(start)) return null
    const stamp = record.slice(start.length)
    if (!/^\d+:\d+:\d+:\d+\|\d+:\d+:\d+ +$/.test(stamp)) return null
    const sameFile = createUnchangedFileCheck(file, label)
    const hasFile = names.includes(fileName)
    if (sameFile() !== hasFile) return null
    let bytes = 0
    if (hasFile) {
      const stats = singleFileStats(file)
      if (stamp.trimEnd() !== identity(stats) + '|' + snapshot(stats)) return null
      bytes = Number(stats.size)
    }
    function checkFolder(beforeUnlink: boolean) {
      const current = privateDirectory(directory)
      if (identity(current) !== folder || (beforeUnlink && current.ctimeNs !== original.ctimeNs)) throw new Error(changed)
    }
    checkFolder(true)
    if (!sameReceipt() || sameFile() !== hasFile) return null
    return {
      bytes,
      async remove() {
        checkFolder(true)
        if (!sameReceipt() || sameFile() !== hasFile) throw new Error(changed)
        if (hasFile) {
          await fs.promises.unlink(file)
          checkFolder(false)
          if (!sameReceipt()) throw new Error(changed)
        }
        await fs.promises.unlink(receipt)
        checkFolder(false)
        await fs.promises.rmdir(directory)
      },
    }
  } catch {
    return null
  }
}
