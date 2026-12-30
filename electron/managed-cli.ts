import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFileDigest } from './bounded-file'
import {
  managedCliRoot,
  managedNpmCacheRoot,
  managedNpmPrefix,
  managedProductRoot,
} from './managed-cli-paths'
import { assertNoReparseComponents, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'
import {
  assertPlainDirectory,
  createTrustedTemporaryDirectory,
  ensureTrustedDirectory,
  type ApplyWindowsAcl,
} from './trusted-temp'
import type { WindowsMachinePaths } from './windows-machine-paths'

export interface ManagedNpmLayout {
  prefix: string
  cacheRoot: string
  userConfig: string
}

export interface ManagedNpmLayoutOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  applyWindowsAcl?: ApplyWindowsAcl
  machinePaths?: WindowsMachinePaths
}

const managedNpmTransactionPrefix = 'npm-transaction-'
const recoveryFile = 'prefix-recovery'
const recoveryLabel = '托管 npm 恢复记录'
const verified = 'verified-v1'

export function managedNpmDirectoryId(directory: string): string {
  assertPlainDirectory(directory, process.platform)
  const stats = fs.lstatSync(directory, { bigint: true })
  return [stats.dev, stats.ino, stats.birthtimeNs].join(':')
}

function unverifiablePrefix(): Error {
  return new Error('托管 npm 目录含有无法核对的文件，已停止安装')
}

interface PrefixLinks {
  stats: fs.BigIntStats
  names: string[]
}

function assertLinkedFile(expected: fs.BigIntStats, actual: fs.BigIntStats): void {
  if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino
    || actual.nlink !== expected.nlink || actual.mode !== expected.mode || actual.size !== expected.size
    || actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs) throw unverifiablePrefix()
}

// Claude's launcher and its platform package can name the same executable. Only the
// prefix inventory can prove that every name is local. Keep the general bounded-file
// reader single-link only, and bind this read to that inventory on both sides of open.
function checkPrefixLinks(root: string, group: PrefixLinks): void {
  if (BigInt(group.names.length) !== group.stats.nlink) throw unverifiablePrefix()
  for (const name of group.names) {
    const file = path.join(root, name)
    assertNoReparseComponents(file, '托管 npm 文件')
    assertLinkedFile(group.stats, fs.lstatSync(file, { bigint: true }))
  }
}

async function linkedFileDigest(root: string, group: PrefixLinks): Promise<string> {
  checkPrefixLinks(root, group)
  const size = Number(group.stats.size)
  if (!Number.isSafeInteger(size) || size < 0) throw unverifiablePrefix()
  const handle = await fs.promises.open(
    path.join(root, group.names[0]),
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    assertLinkedFile(group.stats, await handle.stat({ bigint: true }))
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
      if (!bytesRead) throw unverifiablePrefix()
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    assertLinkedFile(group.stats, await handle.stat({ bigint: true }))
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

// A rollback must restore the entire shared prefix, including other tools. Hash relative
// names and contents before the first move. POSIX npm bin links are data, never traversal.
async function prefixDigest(root: string): Promise<string> {
  const hash = createHash('sha256')
  const links = new Map<string, PrefixLinks>()
  async function visit(relative: string): Promise<void> {
    const directory = path.join(root, relative)
    assertPlainDirectory(directory, process.platform)
    for (const name of (await fs.promises.readdir(directory)).sort()) {
      const child = path.join(relative, name)
      const file = path.join(root, child)
      const stats = await fs.promises.lstat(file, { bigint: true })
      if (stats.isDirectory()) {
        hash.update(JSON.stringify(['directory', child]))
        await visit(child)
      } else if (stats.isSymbolicLink() && process.platform !== 'win32') {
        hash.update(JSON.stringify(['link', child, await fs.promises.readlink(file)]))
      } else if (stats.isFile() && stats.nlink === 1n) {
        const { sha256 } = await readBoundedFileDigest(file, Math.max(1, Number(stats.size)), '托管 npm 文件')
        hash.update(JSON.stringify(['file', child, Number(stats.mode), sha256]))
      } else if (stats.isFile() && stats.nlink > 1n && stats.ino !== 0n) {
        const key = `${stats.dev}:${stats.ino}`
        const group = links.get(key)
        if (group) {
          assertLinkedFile(group.stats, stats)
          group.names.push(child)
        } else {
          links.set(key, { stats, names: [child] })
        }
      } else {
        throw unverifiablePrefix()
      }
    }
  }
  await visit('')
  // Append groups in traversal order. Existing single-link recovery records keep
  // their exact digest, while splitting or regrouping identical files changes it.
  for (const group of links.values()) {
    const digest = await linkedFileDigest(root, group)
    hash.update(JSON.stringify(['hardlinks', group.names, Number(group.stats.mode), digest]))
  }
  for (const group of links.values()) checkPrefixLinks(root, group)
  return hash.digest('hex')
}

function recoveryMismatch(): Error {
  return new Error('无法确认托管工具备份完整，已保留现有目录，请联系客服')
}

interface RollbackRecord {
  version: 1
  transaction: string
  original: string
  staged: string
  digest: string
}

function parseRollbackRecord(text: string): RollbackRecord {
  let state: unknown
  try { state = JSON.parse(text) } catch { throw recoveryMismatch() }
  if (!state || typeof state !== 'object' || !('version' in state) || state.version !== 1
    || !('transaction' in state) || typeof state.transaction !== 'string'
    || !('original' in state) || typeof state.original !== 'string'
    || !('staged' in state) || typeof state.staged !== 'string'
    || !('digest' in state) || typeof state.digest !== 'string') throw recoveryMismatch()
  return { version: 1, transaction: state.transaction, original: state.original, staged: state.staged, digest: state.digest }
}

function checkDirectories(record: RollbackRecord, transaction: string, original: string, staged?: string): void {
  if (record.transaction !== managedNpmDirectoryId(transaction) || record.original !== managedNpmDirectoryId(original)
    || (staged && record.staged !== managedNpmDirectoryId(staged))) throw recoveryMismatch()
}

async function checkRollback(record: RollbackRecord, transaction: string, backup: string, promoted?: string): Promise<void> {
  checkDirectories(record, transaction, backup, promoted)
  if (record.digest !== await prefixDigest(backup)) throw recoveryMismatch()
  checkDirectories(record, transaction, backup, promoted)
}

export async function prepareManagedNpmRecovery(transaction: string, active: string, staged: string, assertCurrent?: () => void) {
  // The same swap helper also serves Harness, which has no managed npm recovery pass.
  if (!path.basename(transaction).startsWith(managedNpmTransactionPrefix)) return
  const file = path.join(transaction, recoveryFile)
  const record: RollbackRecord = {
    version: 1,
    transaction: managedNpmDirectoryId(transaction),
    original: managedNpmDirectoryId(active),
    staged: managedNpmDirectoryId(staged),
    digest: await prefixDigest(active),
  }
  await writeAtomicSafeUtf8File(file, JSON.stringify(record), recoveryLabel, {
    beforeReplace() {
      checkDirectories(record, transaction, active, staged)
      assertCurrent?.()
    },
  })
  checkDirectories(record, transaction, active, staged)
  const backup = path.join(transaction, 'previous-prefix')
  return {
    checkRollback: (promoted?: string) => checkRollback(record, transaction, backup, promoted),
    commit: () => writeAtomicSafeUtf8File(file, verified, recoveryLabel, {
      beforeReplace: () => checkDirectories(record, transaction, backup, active),
    }),
  }
}

async function recoverInterruptedManagedNpmTransaction(
  prefix: string,
  cacheRoot: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const entries = await fs.promises.readdir(cacheRoot, { withFileTypes: true })
  const recoverable: Array<{ transaction: string; previousPrefix: string; record: string | null }> = []

  for (const entry of entries) {
    if (!entry.name.startsWith(managedNpmTransactionPrefix)) continue
    const transaction = path.join(cacheRoot, entry.name)
    assertPlainDirectory(transaction, platform)
    const previousPrefix = path.join(transaction, 'previous-prefix')
    if (!fs.lstatSync(previousPrefix, { throwIfNoEntry: false })) continue
    assertPlainDirectory(previousPrefix, platform)
    const record = await readSafeUtf8File(path.join(transaction, recoveryFile), recoveryLabel, 1024)
    if (record === verified) {
      // The installer committed without retiring a locked backup. Only retry the
      // rename. Until that succeeds even the leftover sweep must leave it intact.
      const retired = path.join(transaction, 'superseded-prefix')
      if (!fs.lstatSync(retired, { throwIfNoEntry: false })) {
        await fs.promises.rename(previousPrefix, retired).catch(() => {})
      }
      continue
    }
    recoverable.push({ transaction, previousPrefix, record })
  }

  if (recoverable.length > 1) {
    throw new Error('检测到多个未完成的 npm 安装事务，无法安全判断应恢复的版本')
  }
  const interrupted = recoverable[0]
  if (!interrupted) return

  const displacedPrefix = path.join(interrupted.transaction, 'interrupted-prefix')
  const activeExists = !!fs.lstatSync(prefix, { throwIfNoEntry: false })
  const displacedExists = !!fs.lstatSync(displacedPrefix, { throwIfNoEntry: false })
  if (displacedExists) {
    // 上一次恢复把当前目录挪成 interrupted-prefix 之后、把旧版放回去之前断了（进程被杀，或放回失败、
    // 还原也失败）。这时 prefix 已经没了，previous-prefix 是唯一能用的一份，照常放回去，换下来的
    // interrupted-prefix 随事务目录一起删（#1056）。prefix 也在就分不清该留哪份，照旧不动。
    if (activeExists) {
      throw new Error('npm 安装恢复目录已存在冲突，未修改当前安装')
    }
    assertPlainDirectory(displacedPrefix, platform)
  }

  if (activeExists) assertPlainDirectory(prefix, platform)
  if (interrupted.record === null) {
    // Older releases could leave this name behind after success. Without proof
    // keep both copies, and never create an empty prefix over a missing one.
    if (activeExists) return
    throw recoveryMismatch()
  }
  const promoted = activeExists ? prefix : displacedExists ? displacedPrefix : undefined
  await checkRollback(parseRollbackRecord(interrupted.record), interrupted.transaction, interrupted.previousPrefix, promoted)
  if (activeExists) await fs.promises.rename(prefix, displacedPrefix)
  try {
    await fs.promises.rename(interrupted.previousPrefix, prefix)
  } catch (error) {
    if (activeExists && fs.existsSync(displacedPrefix) && !fs.existsSync(prefix)) {
      try {
        await fs.promises.rename(displacedPrefix, prefix)
      } catch (rollbackError) {
        const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        throw new Error(`npm 安装恢复失败，且无法还原当前目录：${detail}`, { cause: error })
      }
    }
    throw new Error('npm 安装恢复失败，当前安装未被替换', { cause: error })
  }

  // 旧版已经放回去了，事务里只剩换下来的 interrupted-prefix，下次恢复不会再认它。删的时候正被
  // 杀毒软件扫着就多等两次（同 install-leftovers.ts）。
  await fs.promises.rm(interrupted.transaction, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
}

function assertPlainSingleLinkFile(filePath: string): void {
  const stats = fs.lstatSync(filePath)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new Error('托管 npm 配置不是单链接普通文件')
  }
  if (path.resolve(fs.realpathSync(filePath)) !== path.resolve(filePath)) {
    throw new Error('托管 npm 配置经过了符号链接或目录联接')
  }
}

export async function ensureManagedNpmLayout(
  options: ManagedNpmLayoutOptions = {},
): Promise<ManagedNpmLayout> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const directoryOptions = {
    platform,
    env,
    applyWindowsAcl: options.applyWindowsAcl,
    machinePaths: options.machinePaths,
  }
  const productRoot = managedProductRoot(env, platform, options.machinePaths)
  const cliRoot = managedCliRoot(env, platform, options.machinePaths)
  const prefix = managedNpmPrefix(env, platform, options.machinePaths)
  const cacheRoot = managedNpmCacheRoot(env, platform, options.machinePaths)

  for (const directory of [productRoot, cliRoot, cacheRoot]) {
    await ensureTrustedDirectory(directory, directoryOptions)
  }
  await recoverInterruptedManagedNpmTransaction(prefix, cacheRoot, platform)
  await ensureTrustedDirectory(prefix, directoryOptions)

  // npm must not consume a user-controlled .npmrc during managed maintenance.
  // Recreate this app-owned empty file after its parent has been secured.
  const userConfig = path.join(cliRoot, 'npmrc')
  if (fs.existsSync(userConfig)) {
    assertPlainSingleLinkFile(userConfig)
    await fs.promises.rm(userConfig)
  }
  const handle = await fs.promises.open(userConfig, 'wx', 0o600)
  await handle.close()
  assertPlainSingleLinkFile(userConfig)

  return { prefix, cacheRoot, userConfig }
}

export async function createManagedNpmCache(
  layout: ManagedNpmLayout,
  options: ManagedNpmLayoutOptions = {},
): Promise<string> {
  return createTrustedTemporaryDirectory('npm', {
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    baseDirectory: layout.cacheRoot,
    applyWindowsAcl: options.applyWindowsAcl,
    machinePaths: options.machinePaths,
  })
}
