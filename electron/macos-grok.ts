import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { releaseStagedDarwinCli, stageVerifiedDarwinCli } from './darwin-cli-staging'
import { DarwinCliProvenanceError, darwinDeveloperIdVerificationArgv } from './macos-code-signing'
import { sameLocalPathIdentity } from './path-identity'
import type {
  NativeCliDirectoryIdentity,
  NativeCliRegularFileIdentity,
  NativeCliResolvedSymbolicLinkTarget,
  NativeCliSymbolicLinkIdentity,
} from './native-cli-uninstall'
import { uiPageNames } from './ui-page-names'

const xaiTeamId = '5Y6N3AJ54S'
const grokReleaseVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,126})?(?:\+[0-9A-Za-z][0-9A-Za-z.-]{0,126})?$/
const grokVersionOutputPattern = /^grok\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,126})?(?:\+[0-9A-Za-z][0-9A-Za-z.-]{0,126})?)(?:\s+\([^\r\n]*\))?$/

export interface DarwinGrokCanonicalSelection {
  canonicalLinkPath: string
  executablePath: string
  linkIdentity: NativeCliSymbolicLinkIdentity
  linkTarget: string
  /**
   * The release the link names. null for xAI's install script layout since 2026-11
   * (`../downloads/grok-macos-<arch>`, no version in the file name): only the
   * verified binary itself can tell, see readDarwinGrokSelectionVersion.
   */
  version: string | null
  fileIdentity: DarwinGrokFileIdentity
}

export interface DarwinGrokFileIdentity extends NativeCliRegularFileIdentity {}

export type DarwinGrokCanonicalLinkSnapshot =
  | { canonicalLinkPath: string; existed: false }
  | { canonicalLinkPath: string; existed: true; linkTarget: string }

/**
 * ensureDarwinGrokAgentLink may move an existing agent link onto the version
 * `grok` was just switched to (see its docstring below), so a rollback has to
 * put the previous target back, not only remove a link it created. linkTarget
 * is null when the path held something other than a symlink: ensure never
 * touches that, so there is nothing to restore.
 */
export type DarwinGrokAgentLinkSnapshot =
  | { agentLinkPath: string; existed: false }
  | { agentLinkPath: string; existed: true; linkTarget: string | null }

export interface DarwinGrokCommandResult {
  stdout: string
  stderr: string
}

export interface VerifyDarwinGrokCanonicalInstallationOptions {
  homeDirectory: string
  expectedVersion: string
  runCommand: (spec: { executable: string; argv: readonly string[] }) => Promise<DarwinGrokCommandResult>
}

export interface VerifyDarwinGrokExecutableOptions {
  executablePath: string
  expectedVersion: string | null
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
}

export interface StageDarwinGrokCanonicalSelectionOptions {
  homeDirectory: string
  selection: DarwinGrokCanonicalSelection
  /** Must equal selection.version; null only for the unversioned layout, where any release xAI signed is accepted. */
  expectedVersion: string | null
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
  retention?: 'ephemeral' | 'retained'
}

export interface VerifyDarwinGrokUninstallPlanOptions {
  homeDirectory: string
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
}

export interface DarwinGrokUninstallPlan {
  rootDirectory: string
  rootDirectoryIdentity: NativeCliDirectoryIdentity
  directory: string
  directoryIdentity: NativeCliDirectoryIdentity
  expectedSymbolicLinks: Readonly<Record<string, string>>
  expectedSymbolicLinkIdentities: Readonly<Record<string, NativeCliSymbolicLinkIdentity>>
  expectedResolvedSymbolicLinkTargets: Readonly<Record<string, NativeCliResolvedSymbolicLinkTarget>>
  expectedOwnerUid: number
}

function directoryIdentity(stats: fs.Stats): NativeCliDirectoryIdentity {
  return { dev: stats.dev, ino: stats.ino, mode: stats.mode, uid: stats.uid }
}

function requirePlainOwnedDirectory(
  directory: string,
  expectedOwnerUid: number,
): NativeCliDirectoryIdentity {
  const stats = fs.lstatSync(directory)
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== expectedOwnerUid) {
    throw new Error(`Grok uninstall path ${directory} must be a plain owned directory`)
  }
  if (!sameLocalPathIdentity(fs.realpathSync(directory), directory)) {
    throw new Error(`Grok uninstall path ${directory} must be a plain owned directory`)
  }
  return directoryIdentity(stats)
}

function assertPlainOwnedDirectoryUnchanged(
  directory: string,
  expectedOwnerUid: number,
  expectedIdentity: NativeCliDirectoryIdentity,
): void {
  const current = requirePlainOwnedDirectory(directory, expectedOwnerUid)
  if (
    current.dev !== expectedIdentity.dev
    || current.ino !== expectedIdentity.ino
    || current.mode !== expectedIdentity.mode
    || current.uid !== expectedIdentity.uid
  ) {
    throw new Error(`Grok uninstall path ${directory} changed while building the uninstall plan`)
  }
}

export interface DarwinGrokPostInstallTransactionOptions<T> {
  homeDirectory: string
  expectedVersion: string
  /** 最后一次授权和取消检查通过后，在交给 npm 的同一轮同步调用。 */
  lifecycle: (beforeLaunch: () => void) => Promise<void>
  verify: (onAgentLinkWritten: (previousTarget: string | null) => void) => Promise<T>
}

export interface InspectDarwinGrokVerifiedSelectionOptions<T> {
  homeDirectory: string
  selection: DarwinGrokCanonicalSelection
  expectedVersion: string
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
  inspect: (executablePath: string) => Promise<T>
}

function canonicalLinkPath(homeDirectory: string): string {
  return path.join(homeDirectory, '.grok', 'bin', 'grok')
}

function agentLinkPath(homeDirectory: string): string {
  return path.join(homeDirectory, '.grok', 'bin', 'agent')
}

/**
 * xAI's official ~/.grok/bin layout carries two sibling links, `grok` and
 * `agent` (verifyDarwinGrokUninstallPlan below already treats both as
 * first-class official links). Windows mirrors this by staging agent.exe as a
 * copy of the exact binary staged for grok.exe (see grok-installer.ts). Real
 * hardware testing (internal #16) found the npm lifecycle script this app
 * drives for the darwin-official-npm install strategy only (re)creates
 * `grok` — a several-months-old `agent` link left over from an earlier,
 * separately-run official installer was masking the gap until a from-scratch
 * reinstall had no such leftover to fall back on. This closes that gap the
 * same way Windows does: point `agent` at the exact binary `grok` was just
 * codesign- and version-verified against.
 *
 * 11-18 复核 D19：以前这里只补「没有」的情况，已经有的一概不动。可星芒每次更新或装回旧版，npm 只改
 * `grok`，于是 `agent` 一直指着第一次装的那一版。现在 `agent` 已经是一条指向官方那几种布局
 * （downloads 下带或不带版本号的 macOS 程序、npm 放在旁边的 `grok-<版本>`）的链接、又跟 `grok`
 * 不一样时，原子地换成跟 `grok` 一样；xAI 自己的安装器本来就让两条指向同一个文件。
 *
 * Still idempotent and conservative: a regular file, or a link aimed anywhere
 * outside those official shapes (something the customer made by hand), is
 * left exactly as it is.
 */
export async function ensureDarwinGrokAgentLink(
  homeDirectory: string,
  canonical: DarwinGrokCanonicalSelection,
  onAgentLinkWritten?: (previousTarget: string | null) => void,
  assertCurrent?: () => void,
): Promise<void> {
  const linkPath = agentLinkPath(homeDirectory)
  let current: fs.BigIntStats
  try {
    current = await fs.promises.lstat(linkPath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    assertCurrent?.()
    try {
      await fs.promises.symlink(canonical.linkTarget, linkPath)
    } catch (symlinkError) {
      // A concurrent creator (this same repair racing itself, or a fuller
      // official install landing at the same moment) already won; either way
      // something now exists at the path this function promises to ensure.
      if ((symlinkError as NodeJS.ErrnoException).code === 'EEXIST') return
      throw symlinkError
    }
    onAgentLinkWritten?.(null)
    return
  }
  if (!current.isSymbolicLink()) return
  const currentTarget = await fs.promises.readlink(linkPath)
  if (currentTarget === canonical.linkTarget || !isOfficialAgentLinkTarget(currentTarget)) return
  await replaceGrokBinLink(linkPath, canonical.linkTarget, '.agent-retarget-', current, assertCurrent)
  onAgentLinkWritten?.(currentTarget)
}

/** The shapes xAI's installers, its npm postinstall, or this repair leave at ~/.grok/bin/agent. */
function isOfficialAgentLinkTarget(linkTarget: string): boolean {
  return isOfficialUninstallLinkTarget(linkTarget) || isUnversionedOfficialLinkTarget(linkTarget)
}

/**
 * Swaps a ~/.grok/bin link in one rename so `agent` never disappears in
 * between; rename(2) replaces the old link itself, it does not follow it.
 */
async function replaceGrokBinLink(
  linkPath: string,
  linkTarget: string,
  temporaryPrefix: string,
  expected: NativeCliSymbolicLinkIdentity,
  assertCurrent?: () => void,
): Promise<void> {
  const temporaryLink = path.join(path.dirname(linkPath), `${temporaryPrefix}${randomUUID()}`)
  assertCurrent?.()
  await fs.promises.symlink(linkTarget, temporaryLink)
  try {
    // 建临时链接期间，同名路径可能已经被换成其他链接或客户的普通文件。
    assertCurrent?.()
    assertGrokLinkIdentity(fs.lstatSync(linkPath, { bigint: true }), expected)
    await fs.promises.rename(temporaryLink, linkPath)
  } catch (error) {
    await fs.promises.unlink(temporaryLink).catch(() => undefined)
    throw error
  }
}

function assertGrokLinkIdentity(
  current: fs.BigIntStats,
  expected: NativeCliSymbolicLinkIdentity | null,
): asserts expected is NativeCliSymbolicLinkIdentity {
  if (!expected || !current.isSymbolicLink() || !sameSymbolicLinkIdentity(current, expected)) {
    throw new Error('Grok CLI 命令链接已发生变化，已保留当前文件。')
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function symbolicLinkIdentity(stats: fs.BigIntStats): NativeCliSymbolicLinkIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    mode: stats.mode,
    uid: stats.uid,
    gid: stats.gid,
    nlink: stats.nlink,
    size: stats.size,
    ctimeNs: stats.ctimeNs,
    birthtimeNs: stats.birthtimeNs,
  }
}

function sameSymbolicLinkIdentity(
  left: NativeCliSymbolicLinkIdentity,
  right: NativeCliSymbolicLinkIdentity,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.uid === right.uid
    && left.gid === right.gid
    && left.nlink === right.nlink
    && left.size === right.size
    && left.ctimeNs === right.ctimeNs
    && left.birthtimeNs === right.birthtimeNs
}

function requiredRelativeLink(linkPath: string): {
  identity: NativeCliSymbolicLinkIdentity
  target: string
} {
  const stats = fs.lstatSync(linkPath, { bigint: true })
  if (!stats.isSymbolicLink()) throw new Error('Grok canonical link must be a symbolic link')
  const target = fs.readlinkSync(linkPath)
  if (!target || target.includes('\0') || path.isAbsolute(target)) {
    throw new Error('Grok canonical link must use a relative target')
  }
  return { identity: symbolicLinkIdentity(stats), target }
}

function versionFromOfficialLinkTarget(linkTarget: string): string | null {
  const fileName = path.basename(linkTarget)
  const platformTarget = /^grok-(.+)-macos-(?:aarch64|x86_64)$/.exec(fileName)?.[1]
  const versionOnlyTarget = /^grok-(.+)$/.exec(fileName)?.[1]
  const version = platformTarget ?? versionOnlyTarget
  return version && grokReleaseVersionPattern.test(version) ? version : null
}

/**
 * xAI's install script stopped putting the version in the downloaded file name
 * (2026-11, `binary_path="$DOWNLOAD_DIR/grok-$platform"` in cli/install.sh): both
 * `grok` and `agent` now point at `../downloads/grok-macos-<arch>`, and each update
 * overwrites that same file. Exactly the default sibling layout the script builds
 * is accepted; the Linux name (`grok-linux-…`) is not, Linux keeps its own rules.
 */
function isUnversionedOfficialLinkTarget(linkTarget: string): boolean {
  const parts = linkTarget.split(path.sep)
  return parts.length === 3
    && parts[0] === '..'
    && parts[1] === 'downloads'
    && /^grok-macos-(?:aarch64|x86_64)$/.test(parts[2])
}

function isOfficialUninstallLinkTarget(linkTarget: string): boolean {
  if (/^grok-.+$/.test(linkTarget) && path.basename(linkTarget) === linkTarget) {
    return versionFromOfficialLinkTarget(linkTarget) !== null
  }
  const parts = linkTarget.split(path.sep)
  return parts.length === 3
    && parts[0] === '..'
    && parts[1] === 'downloads'
    && /^grok-.+-macos-(?:aarch64|x86_64)$/.test(parts[2])
    && versionFromOfficialLinkTarget(linkTarget) !== null
}

function fileIdentity(stats: fs.BigIntStats): DarwinGrokFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    mode: stats.mode,
    size: stats.size,
    ctimeNs: stats.ctimeNs,
    mtimeNs: stats.mtimeNs,
  }
}

function sameFileIdentity(left: DarwinGrokFileIdentity, right: DarwinGrokFileIdentity): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && left.ctimeNs === right.ctimeNs
    && left.mtimeNs === right.mtimeNs
}

interface DarwinGrokOfficialLinkSelection {
  executablePath: string
  fileIdentity: DarwinGrokFileIdentity
  linkIdentity: NativeCliSymbolicLinkIdentity
  linkPath: string
  linkTarget: string
  version: string
}

function resolveDarwinGrokOfficialLink(
  homeDirectory: string,
  linkName: string,
): DarwinGrokOfficialLinkSelection | null {
  const linkPath = path.join(homeDirectory, '.grok', 'bin', linkName)
  let link: ReturnType<typeof requiredRelativeLink>
  try {
    link = requiredRelativeLink(linkPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const linkTarget = link.target
  if (!isOfficialUninstallLinkTarget(linkTarget)) {
    throw new Error(`Grok ${linkName} link target is not an official uninstall layout`)
  }
  const version = versionFromOfficialLinkTarget(linkTarget)
  if (!version) throw new Error(`Grok ${linkName} link target is not an official versioned macOS binary`)
  const grokRoot = fs.realpathSync(path.join(homeDirectory, '.grok'))
  const executablePath = fs.realpathSync(path.resolve(path.dirname(linkPath), linkTarget))
  if (!isPathInside(grokRoot, executablePath)) {
    throw new Error(`Grok ${linkName} link target must remain under ~/.grok`)
  }
  const stats = fs.statSync(executablePath, { bigint: true })
  if (!stats.isFile() || (stats.mode & 0o111n) === 0n) {
    throw new Error(`Grok ${linkName} link target must be a regular executable file`)
  }
  return {
    executablePath,
    fileIdentity: fileIdentity(stats),
    linkIdentity: link.identity,
    linkPath,
    linkTarget,
    version,
  }
}

function assertOfficialLinkUnchanged(
  homeDirectory: string,
  linkName: string,
  expected: DarwinGrokOfficialLinkSelection,
): void {
  const current = resolveDarwinGrokOfficialLink(homeDirectory, linkName)
  if (
    !current
    || current.linkPath !== expected.linkPath
    || current.linkTarget !== expected.linkTarget
    || current.executablePath !== expected.executablePath
    || current.version !== expected.version
    || !sameFileIdentity(current.fileIdentity, expected.fileIdentity)
    || !sameSymbolicLinkIdentity(current.linkIdentity, expected.linkIdentity)
  ) {
    throw new Error(`Grok ${linkName} link changed while building the uninstall plan`)
  }
}

/** Resolves xAI's selected versioned binary without consulting stale version.json metadata. */
export function resolveDarwinGrokCanonicalSelection(
  homeDirectory: string,
  executablePath?: string,
): DarwinGrokCanonicalSelection {
  const linkPath = canonicalLinkPath(homeDirectory)
  const link = requiredRelativeLink(linkPath)
  const linkTarget = link.target
  const version = versionFromOfficialLinkTarget(linkTarget)
  if (!version && !isUnversionedOfficialLinkTarget(linkTarget)) {
    throw new Error('Grok canonical link target is not an official versioned macOS binary')
  }

  const grokRoot = fs.realpathSync(path.join(homeDirectory, '.grok'))
  const executablePathResolved = fs.realpathSync(path.resolve(path.dirname(linkPath), linkTarget))
  if (!isPathInside(grokRoot, executablePathResolved)) {
    throw new Error('Grok canonical link target must remain under ~/.grok')
  }
  const executableStats = fs.statSync(executablePathResolved, { bigint: true })
  if (!executableStats.isFile() || (executableStats.mode & 0o111n) === 0n) {
    throw new Error('Grok canonical link target must be a regular executable file')
  }
  if (executablePath) {
    const suppliedExecutable = fs.realpathSync(executablePath)
    if (suppliedExecutable !== executablePathResolved) {
      throw new Error('Grok executable does not resolve to the canonical selection')
    }
  }
  return {
    canonicalLinkPath: linkPath,
    executablePath: executablePathResolved,
    linkIdentity: link.identity,
    linkTarget,
    version,
    fileIdentity: fileIdentity(executableStats),
  }
}

/** Rejects link swaps and in-place/replacement mutations after a selection was trusted. */
export function assertDarwinGrokSelectionUnchanged(
  homeDirectory: string,
  expected: DarwinGrokCanonicalSelection,
): void {
  const current = resolveDarwinGrokCanonicalSelection(homeDirectory)
  if (
    current.canonicalLinkPath !== expected.canonicalLinkPath
    || current.linkTarget !== expected.linkTarget
    || current.executablePath !== expected.executablePath
    || current.version !== expected.version
    || !sameSymbolicLinkIdentity(current.linkIdentity, expected.linkIdentity)
  ) {
    throw new Error('Grok canonical selection 在验证期间发生变化')
  }
  if (!sameFileIdentity(current.fileIdentity, expected.fileIdentity)) {
    throw new Error('Grok canonical executable 文件身份在验证期间发生变化')
  }
}

/** Captures only the canonical relative link so failed postinstall work can be rolled back. */
export function captureDarwinGrokCanonicalLink(homeDirectory: string): DarwinGrokCanonicalLinkSnapshot {
  const linkPath = canonicalLinkPath(homeDirectory)
  try {
    const selection = resolveDarwinGrokCanonicalSelection(homeDirectory)
    return {
      canonicalLinkPath: selection.canonicalLinkPath,
      existed: true,
      linkTarget: selection.linkTarget,
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // 目标丢失的悬空链接仍占着这个名字，不能当成「安装前不存在」。
    if (code === 'ENOENT' && !fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
      return { canonicalLinkPath: linkPath, existed: false }
    }
    throw error
  }
}

/**
 * ~/.grok/bin/grok 已经被别的东西占着、又不是能原样放回去的那几种（手做的链接、普通文件）时，npm 的
 * 安装脚本一跑就盖掉它，装坏了也放不回去，所以一个字节都还没下就停，说一句客户照着能做的（同
 * linux-grok.ts 的 runLinuxGrokPostInstallTransaction）。以前这一下在下载完才报，英文原话被说成两遍
 * 「npm 安装失败」。首页对这种认不出的给的是「使用星芒安装」（Mac 验收 R1），所以句尾指回那颗按钮。
 */
export function assertDarwinGrokCanonicalLinkReplaceable(homeDirectory: string): void {
  try {
    captureDarwinGrokCanonicalLink(homeDirectory)
  } catch (error) {
    throw new Error(
      `本机已存在一份并非由星芒安装的 Grok CLI。为避免损坏该程序，已停止安装。请先按原安装方式将其卸载，再返回点击${uiPageNames().installButton}。`,
      { cause: error },
    )
  }
}

/** Restores the old xAI link atomically, or removes only a link created by a failed first install. */
export async function restoreDarwinGrokCanonicalLink(
  snapshot: DarwinGrokCanonicalLinkSnapshot,
  installed: NativeCliSymbolicLinkIdentity | null,
): Promise<void> {
  const current = fs.lstatSync(snapshot.canonicalLinkPath, { bigint: true, throwIfNoEntry: false })
  if (!current) {
    if (!snapshot.existed) return
    throw new Error('Grok CLI 原有命令链接已丢失。')
  }
  if (!current.isSymbolicLink()) {
    throw new Error('Refusing to overwrite a non-symlink Grok canonical path during rollback')
  }
  if (snapshot.existed && fs.readlinkSync(snapshot.canonicalLinkPath) === snapshot.linkTarget) return
  assertGrokLinkIdentity(current, installed)
  if (!snapshot.existed) {
    await fs.promises.unlink(snapshot.canonicalLinkPath)
    return
  }
  await replaceGrokBinLink(snapshot.canonicalLinkPath, snapshot.linkTarget, '.grok-rollback-', installed)
}

/**
 * Captures what ~/.grok/bin/agent was before the transaction: absent, a link
 * (with its target, since ensureDarwinGrokAgentLink may move it), or something
 * else that ensure never touches.
 */
export function captureDarwinGrokAgentLink(homeDirectory: string): DarwinGrokAgentLinkSnapshot {
  const linkPath = agentLinkPath(homeDirectory)
  let stats: fs.Stats
  try {
    stats = fs.lstatSync(linkPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { agentLinkPath: linkPath, existed: false }
  }
  return {
    agentLinkPath: linkPath,
    existed: true,
    linkTarget: stats.isSymbolicLink() ? fs.readlinkSync(linkPath) : null,
  }
}

/**
 * internal #23: ensureDarwinGrokAgentLink runs inside the same postinstall
 * verify() step this transaction wraps (see inspectVerifiedDarwinGrokPostInstall
 * in system-service.ts), so a verification failure that happens *after* it —
 * a codesign mismatch, a reported version that does not match the pinned
 * release — used to leave the agent symlink it had just created behind:
 * restoreDarwinGrokCanonicalLink above only ever knew about the canonical
 * `grok` path. This closes that gap the same way Windows' installer already
 * avoids it — installDownloadedGrokBinary in grok-installer.ts stages
 * agent.exe as an ordinary member of the same commitManagedReplacements
 * transaction as grok.exe, so one rollback undoes both there.
 *
 * D19 后 ensure 会把旧的 `agent` 挪到新版上，所以这里也要把它挪回原来那一版：`grok` 退回旧版、
 * `agent` 却留在没核过的新版上，两条又对不上了。
 *
 * Idempotent: restoring twice, or after a lifecycle that never reached the
 * ensure step, changes nothing. Anything other than a symlink now occupying
 * the path was not something ensureDarwinGrokAgentLink could have created (it
 * only ever creates symlinks), so it is left alone rather than treated as a
 * rollback failure; the same goes for a path that held a non-symlink before.
 */
export async function restoreDarwinGrokAgentLink(
  snapshot: DarwinGrokAgentLinkSnapshot,
  installed: NativeCliSymbolicLinkIdentity | null,
): Promise<void> {
  if (!installed) return
  const current = fs.lstatSync(snapshot.agentLinkPath, { bigint: true, throwIfNoEntry: false })
  if (!current?.isSymbolicLink()) return
  if (snapshot.existed && fs.readlinkSync(snapshot.agentLinkPath) === snapshot.linkTarget) return
  assertGrokLinkIdentity(current, installed)
  if (!snapshot.existed) {
    await fs.promises.unlink(snapshot.agentLinkPath)
    return
  }
  if (snapshot.linkTarget === null) return
  await replaceGrokBinLink(snapshot.agentLinkPath, snapshot.linkTarget, '.agent-rollback-', installed)
}

// 只在 npm 交回控制权和 ensure 确实写入时记身份。校验失败时才去认领同名链接已经太晚。
function installedGrokLink(linkPath: string, expectedVersion: string) {
  const stats = fs.lstatSync(linkPath, { bigint: true, throwIfNoEntry: false })
  const uid = process.getuid?.()
  if (!stats?.isSymbolicLink() || stats.nlink !== 1n || (uid !== undefined && stats.uid !== BigInt(uid))) return null
  const target = fs.readlinkSync(linkPath)
  return isOfficialUninstallLinkTarget(target) && versionFromOfficialLinkTarget(target) === expectedVersion
    ? { target, identity: symbolicLinkIdentity(stats) } : null
}

// 取消也会触发回滚。旧链接没能恢复时，安装服务必须优先报告这件事，不能接着换源或只说已取消。
export class GrokLinkRollbackError extends Error {}

/** Keeps rollback active until lifecycle work and every caller-supplied service verification succeed. */
export async function runDarwinGrokPostInstallTransaction<T>(
  options: DarwinGrokPostInstallTransactionOptions<T>,
): Promise<T> {
  const launch: { links?: { grok: DarwinGrokCanonicalLinkSnapshot; agent: DarwinGrokAgentLinkSnapshot } } = {}
  let installedGrok: NativeCliSymbolicLinkIdentity | null = null
  let installedAgent: NativeCliSymbolicLinkIdentity | null = null
  try {
    try {
      await options.lifecycle(() => {
        launch.links = {
          grok: captureDarwinGrokCanonicalLink(options.homeDirectory),
          agent: captureDarwinGrokAgentLink(options.homeDirectory),
        }
      })
    } finally {
      // npm 自己报错也可能已经切换了版本。授权被拒时则完全没有可撤销的写入。
      if (launch.links) {
        const { grok, agent } = launch.links
        const selected = installedGrokLink(grok.canonicalLinkPath, options.expectedVersion)
        installedGrok = selected?.identity ?? null
        // npm 通常只写 grok。只有原来配对的两条一起切到了同一新版，才把 agent 也算进来。
        if (selected && grok.existed && agent.existed && grok.linkTarget === agent.linkTarget && grok.linkTarget !== selected.target) {
          const companion = installedGrokLink(agent.agentLinkPath, options.expectedVersion)
          if (companion?.target === selected.target) installedAgent = companion.identity
        }
      }
    }
    if (!launch.links) throw new Error('Grok CLI 安装未启动。')
    const links = launch.links
    return await options.verify(previousTarget => {
      // ensure 之前也可能已有别人放的链接。只撤销它这一次确实做过的创建或替换。
      const { agentLinkPath } = links.agent
      links.agent = previousTarget === null
        ? { agentLinkPath, existed: false }
        : { agentLinkPath, existed: true, linkTarget: previousTarget }
      installedAgent = installedGrokLink(agentLinkPath, options.expectedVersion)?.identity ?? null
    })
  } catch (error) {
    if (!launch.links) throw error
    const results = await Promise.allSettled([
      restoreDarwinGrokCanonicalLink(launch.links.grok, installedGrok),
      restoreDarwinGrokAgentLink(launch.links.agent, installedAgent),
    ])
    const failed = results.find(result => result.status === 'rejected')
    if (failed) {
      const rollbackError: unknown = failed.reason
      const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      throw new GrokLinkRollbackError(
        `Grok CLI 旧版本回滚失败，工具当前可能无法打开。请${uiPageNames().tools}重新安装；如仍失败，请联系客服。`,
        { cause: new Error(detail, { cause: error }) },
      )
    }
    throw error
  }
}

/**
 * Verifies xAI identity and the runtime version for one executable, and returns
 * that version. With an expected version it must match exactly; without one (the
 * unversioned layout) it only has to be a well-formed release.
 */
async function verifyDarwinGrokExecutable(
  options: VerifyDarwinGrokExecutableOptions,
): Promise<string> {
  try {
    await options.runCommand({
      executable: '/usr/bin/codesign',
      argv: darwinDeveloperIdVerificationArgv(xaiTeamId, options.executablePath),
    })
  } catch (error) {
    throw new DarwinCliProvenanceError('Grok 可执行文件未通过 xAI Developer ID 签名校验', { cause: error })
  }
  const versionResult = await options.runCommand({
    executable: options.executablePath,
    argv: ['--version'],
  })
  const reportedVersion = grokVersionOutputPattern.exec(versionResult.stdout.trim())?.[1] ?? null
  if (reportedVersion === null || (options.expectedVersion !== null && reportedVersion !== options.expectedVersion)) {
    throw new DarwinCliProvenanceError('Grok canonical executable reported a version different from the pinned release')
  }
  return reportedVersion
}

/** Copies the canonical source through a bound descriptor and verifies only the private copy. */
export async function stageDarwinGrokCanonicalSelection(
  options: StageDarwinGrokCanonicalSelectionOptions,
): Promise<string> {
  if (options.selection.version !== options.expectedVersion) {
    throw new Error('Grok canonical link version does not match the pinned release')
  }
  let executable: string | null = null
  assertDarwinGrokSelectionUnchanged(options.homeDirectory, options.selection)
  try {
    executable = await stageVerifiedDarwinCli({
      executableName: 'grok',
      sourcePath: options.selection.executablePath,
      sourceIdentity: options.selection.fileIdentity,
      retention: options.retention,
      verify: async (stagedExecutable) => {
        await verifyDarwinGrokExecutable({
          executablePath: stagedExecutable,
          expectedVersion: options.expectedVersion,
          runCommand: options.runCommand,
        })
      },
    })
    assertDarwinGrokSelectionUnchanged(options.homeDirectory, options.selection)
    return executable
  } catch (error) {
    if (executable) await releaseStagedDarwinCli(executable)
    throw error
  }
}

interface InspectStagedDarwinGrokExecutableOptions<T> {
  executableName: string
  sourcePath: string
  sourceIdentity: DarwinGrokFileIdentity
  expectedVersion: string | null
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
  assertSourceUnchanged: () => void
  /** Gets the private staged copy and the version that copy reported. */
  inspect: (executablePath: string, reportedVersion: string) => Promise<T>
}

async function inspectStagedDarwinGrokExecutable<T>(
  options: InspectStagedDarwinGrokExecutableOptions<T>,
): Promise<T> {
  let executable: string | null = null
  let inspected = false
  let result: T
  options.assertSourceUnchanged()
  try {
    executable = await stageVerifiedDarwinCli({
      executableName: options.executableName,
      sourcePath: options.sourcePath,
      sourceIdentity: options.sourceIdentity,
      retention: 'ephemeral',
      verify: async (stagedExecutable) => {
        const reportedVersion = await verifyDarwinGrokExecutable({
          executablePath: stagedExecutable,
          expectedVersion: options.expectedVersion,
          runCommand: options.runCommand,
        })
        result = await options.inspect(stagedExecutable, reportedVersion)
        inspected = true
      },
    })
    options.assertSourceUnchanged()
    if (!inspected) throw new Error('Grok private staged executable inspection did not complete')
    return result!
  } finally {
    if (executable) await releaseStagedDarwinCli(executable)
  }
}

/** Runs service inspection only against an identity-bound private staged executable. */
export async function inspectDarwinGrokVerifiedSelection<T>(
  options: InspectDarwinGrokVerifiedSelectionOptions<T>,
): Promise<T> {
  if (options.selection.version !== options.expectedVersion) {
    throw new Error('Grok canonical link version does not match the pinned release')
  }
  return inspectStagedDarwinGrokExecutable({
    executableName: 'grok',
    sourcePath: options.selection.executablePath,
    sourceIdentity: options.selection.fileIdentity,
    expectedVersion: options.expectedVersion,
    runCommand: options.runCommand,
    assertSourceUnchanged: () => assertDarwinGrokSelectionUnchanged(
      options.homeDirectory,
      options.selection,
    ),
    inspect: options.inspect,
  })
}

// 不带版本号的那份核过一次就记住它报的版本：键是程序文件的身份，更新过（换了文件、改了内容）就对不上，
// 重新核。只为首页显示版本，打开时照旧每次核签名（stageDarwinGrokCanonicalSelection）。
const verifiedUnversionedGrokVersions = new Map<string, string>()
const maximumVerifiedUnversionedGrokVersions = 8

function unversionedGrokVersionKey(selection: DarwinGrokCanonicalSelection): string {
  const identity = selection.fileIdentity
  return [
    selection.executablePath,
    identity.dev,
    identity.ino,
    identity.mode,
    identity.size,
    identity.ctimeNs,
    identity.mtimeNs,
  ].join('\0')
}

export interface ReadDarwinGrokSelectionVersionOptions {
  homeDirectory: string
  selection: DarwinGrokCanonicalSelection
  runCommand: VerifyDarwinGrokCanonicalInstallationOptions['runCommand']
}

/**
 * The version the home page shows for a canonical selection. A versioned link
 * answers from its name, as before, without running anything. The unversioned
 * layout (Mac acceptance R1: the xAI install script's own install showed no
 * version and could not be opened) is asked only through a private staged copy
 * that first passed xAI's codesign check, and the answer is remembered per file
 * identity so a scan does not copy the 100+ MB binary every time.
 */
export async function readDarwinGrokSelectionVersion(
  options: ReadDarwinGrokSelectionVersionOptions,
): Promise<string> {
  if (options.selection.version !== null) return options.selection.version
  const key = unversionedGrokVersionKey(options.selection)
  const known = verifiedUnversionedGrokVersions.get(key)
  if (known) return known
  const version = await inspectStagedDarwinGrokExecutable({
    executableName: 'grok',
    sourcePath: options.selection.executablePath,
    sourceIdentity: options.selection.fileIdentity,
    expectedVersion: null,
    runCommand: options.runCommand,
    assertSourceUnchanged: () => assertDarwinGrokSelectionUnchanged(
      options.homeDirectory,
      options.selection,
    ),
    inspect: async (_executablePath, reportedVersion) => reportedVersion,
  })
  verifiedUnversionedGrokVersions.delete(key)
  verifiedUnversionedGrokVersions.set(key, version)
  while (verifiedUnversionedGrokVersions.size > maximumVerifiedUnversionedGrokVersions) {
    const oldest = verifiedUnversionedGrokVersions.keys().next().value
    if (oldest === undefined) break
    verifiedUnversionedGrokVersions.delete(oldest)
  }
  return version
}

/** Verifies the exact canonical xAI executable selected by the official versioned link. */
export async function verifyDarwinGrokCanonicalInstallation(
  options: VerifyDarwinGrokCanonicalInstallationOptions,
): Promise<DarwinGrokCanonicalSelection> {
  const selection = resolveDarwinGrokCanonicalSelection(options.homeDirectory)
  if (selection.version !== options.expectedVersion) {
    throw new Error('Grok canonical link version does not match the pinned release')
  }
  let executable: string | null = null
  try {
    executable = await stageDarwinGrokCanonicalSelection({
      homeDirectory: options.homeDirectory,
      selection,
      expectedVersion: options.expectedVersion,
      runCommand: options.runCommand,
      retention: 'ephemeral',
    })
    return selection
  } finally {
    if (executable) await releaseStagedDarwinCli(executable)
  }
}

/** Verifies every official link before exposing the exact link-only uninstall plan. */
export async function verifyDarwinGrokUninstallPlan(
  options: VerifyDarwinGrokUninstallPlanOptions,
): Promise<DarwinGrokUninstallPlan> {
  const expectedOwnerUid = process.getuid?.()
  if (expectedOwnerUid === undefined) throw new Error('Grok uninstall ownership checks require Darwin UID support')
  const grokRoot = path.join(options.homeDirectory, '.grok')
  const binDirectory = path.join(grokRoot, 'bin')
  const grokRootIdentity = requirePlainOwnedDirectory(grokRoot, expectedOwnerUid)
  const binIdentity = requirePlainOwnedDirectory(binDirectory, expectedOwnerUid)
  const canonical = resolveDarwinGrokCanonicalSelection(options.homeDirectory)
  if (!isOfficialUninstallLinkTarget(canonical.linkTarget)) {
    throw new Error('Grok canonical link target is not an official uninstall layout')
  }
  await inspectStagedDarwinGrokExecutable({
    executableName: 'grok',
    sourcePath: canonical.executablePath,
    sourceIdentity: canonical.fileIdentity,
    expectedVersion: canonical.version,
    runCommand: options.runCommand,
    assertSourceUnchanged: () => assertDarwinGrokSelectionUnchanged(options.homeDirectory, canonical),
    inspect: async () => undefined,
  })

  const agent = resolveDarwinGrokOfficialLink(options.homeDirectory, 'agent')
  if (agent) {
    await inspectStagedDarwinGrokExecutable({
      executableName: 'agent',
      sourcePath: agent.executablePath,
      sourceIdentity: agent.fileIdentity,
      expectedVersion: agent.version,
      runCommand: options.runCommand,
      assertSourceUnchanged: () => assertOfficialLinkUnchanged(options.homeDirectory, 'agent', agent),
      inspect: async () => undefined,
    })
  }
  assertDarwinGrokSelectionUnchanged(options.homeDirectory, canonical)
  assertPlainOwnedDirectoryUnchanged(grokRoot, expectedOwnerUid, grokRootIdentity)
  assertPlainOwnedDirectoryUnchanged(binDirectory, expectedOwnerUid, binIdentity)

  return {
    rootDirectory: fs.realpathSync(grokRoot),
    rootDirectoryIdentity: grokRootIdentity,
    directory: fs.realpathSync(binDirectory),
    directoryIdentity: binIdentity,
    expectedSymbolicLinks: {
      grok: canonical.linkTarget,
      ...(agent ? { agent: agent.linkTarget } : {}),
    },
    expectedSymbolicLinkIdentities: {
      grok: canonical.linkIdentity,
      ...(agent ? { agent: agent.linkIdentity } : {}),
    },
    expectedResolvedSymbolicLinkTargets: {
      grok: { path: canonical.executablePath, identity: canonical.fileIdentity },
      ...(agent ? { agent: { path: agent.executablePath, identity: agent.fileIdentity } } : {}),
    },
    expectedOwnerUid,
  }
}

export interface DarwinGrokOrphanedDownload {
  path: string
  size: number
}

const grokVersionedBinaryFileNamePattern = /^grok-.+-macos-(?:aarch64|x86_64)$/

/**
 * ~/.grok/downloads accumulates one file per version this machine has ever
 * had installed (via this app or the official installer); only the versions
 * `grok` and `agent` currently resolve to stay reachable. Real hardware
 * testing (internal #18) found a 131 MB previous-version binary sitting there
 * completely unmentioned by anything in the app. Advisory only: every caller
 * only ever reports this list for display, never deletes from it — automatic
 * cleanup of these is explicitly out of scope for #18.
 */
export function listDarwinGrokOrphanedDownloads(
  homeDirectory: string,
  linkedExecutablePaths: readonly string[],
): DarwinGrokOrphanedDownload[] {
  const downloadsDirectory = path.join(homeDirectory, '.grok', 'downloads')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(downloadsDirectory, { withFileTypes: true })
  } catch {
    return []
  }
  const linked = new Set(linkedExecutablePaths)
  const orphans: DarwinGrokOrphanedDownload[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !grokVersionedBinaryFileNamePattern.test(entry.name)) continue
    const filePath = path.join(downloadsDirectory, entry.name)
    try {
      // realpath before comparing: callers (resolveDarwinGrokCanonicalSelection
      // and friends) always hand back realpath'd targets, and on real macOS
      // $TMPDIR and $HOME both sit under /var, itself a symlink to
      // /private/var — comparing raw joined paths against those would wrongly
      // report the binary the currently-installed link resolves to as an
      // "orphan" of itself.
      const resolvedPath = fs.realpathSync(filePath)
      if (linked.has(resolvedPath)) continue
      orphans.push({ path: resolvedPath, size: fs.statSync(filePath).size })
    } catch {
      // The file vanished between readdir and stat, or failed to resolve; nothing to report on it.
    }
  }
  return orphans
}

// Same character class and length as ipc/parsers/sessions.ts's parseSessionId — 36 characters
// of hex digits and dashes, not a stricter 8-4-4-4-12 check. Matching that
// existing strictness level (rather than inventing a tighter one) is
// intentional: randomUUID() output always satisfies both, so there is
// nothing a stricter pattern would additionally protect against here.
const darwinGrokHistoricalQuarantineFileNamePattern = /^\.(?:grok|agent)-[0-9a-f-]{36}\.removing$/i

/**
 * darwin has no inode-bound unlink (see the retainedQuarantineFiles push in
 * native-cli-uninstall.ts), so every Grok uninstall leaves its own renamed
 * symlink behind under ~/.grok/bin forever; until internal #20, only the
 * current uninstall's own quarantine files were ever surfaced, so repeated
 * install/uninstall cycles silently piled up invisible `.removing` clutter.
 *
 * Unlike listDarwinGrokOrphanedDownloads above — whose targets are the
 * *official* xAI installer's output and so cannot be safely attributed by
 * name — a `.grok-<uuid>.removing` / `.agent-<uuid>.removing` name can only
 * ever have been produced by this app's own prepareVerifiedFile (see its
 * quarantinePath construction), so matching the name is exactly as
 * trustworthy as an identity check would be. That is why these are safe to
 * fold into the same delete command instead of staying advisory-only.
 *
 * Matches file *names* only, deliberately not restricted to symlinks: a
 * locked regular-file quarantine target (see uninstallVerifiedNativeCliFiles'
 * rm-then-retain fallback) would carry the same provable name and belongs in
 * the same cleanup list.
 */
export function listDarwinGrokHistoricalQuarantineFiles(homeDirectory: string): string[] {
  let binDirectory: string
  try {
    // realpath the *directory* only, never a matched entry itself — these
    // are quarantined symlinks, so resolving one would silently swap it for
    // whatever it still points at (the same trap listDarwinGrokOrphanedDownloads'
    // comment above describes, mirrored here for the directory instead of a file).
    binDirectory = fs.realpathSync(path.join(homeDirectory, '.grok', 'bin'))
  } catch {
    return []
  }
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(binDirectory, { withFileTypes: true })
  } catch {
    return []
  }
  const matches: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory() || !darwinGrokHistoricalQuarantineFileNamePattern.test(entry.name)) continue
    matches.push(path.join(binDirectory, entry.name))
  }
  return matches
}
