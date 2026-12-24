import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessBillingSource } from './harness-account-store'
import { sameLocalPathIdentity } from './path-identity'
import { isRealmRecord, requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from './realm-account'
import { isWithinHomeLineage, resolveRelocatedPath } from './relocated-folders'
import {
  assertNoReparseComponents, assertSafeDataFile, findReparseComponent, localPathPresentSync,
  readSafeUtf8FileSync, writeAtomicSafeUtf8File,
} from './safe-local-data'

interface HarnessDirectoryInput {
  userDataPath: string
  owner: RealmAccountOwner
  source: HarnessBillingSource
  isCurrent: () => boolean
  env?: NodeJS.ProcessEnv
  homeDirectory?: string
}

interface HarnessDirectoryPreview {
  userDataPath: string
  dshHome: string
  sessionsDirectory: string
}

interface HarnessDirectories extends Omit<HarnessDirectoryPreview, 'userDataPath'> {
  sessionArgs: string[]
}

const label = 'DeepSeek Harness 对话目录'
const patchName = 'session-persistence.patch.json'

class StaleLeaseError extends Error {}

function assertCurrent(isCurrent: () => boolean): void {
  if (isCurrent() !== true) throw new StaleLeaseError('账号刚刚切换，请重试')
}

// Reject traversal *before* normalization. A malformed override must never silently
// redirect a launch to the default history. No shell expansion or YAML interpolation.
function absoluteDirectory(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]|\$\{|\{\{/u.test(value)
    || (process.platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(value) : value.startsWith('//') || value.includes('\\'))) {
    throw new Error()
  }
  const parts = value.slice(path.parse(value).root.length).split(/[\\/]/)
  if (parts.at(-1) === '') parts.pop()
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..'
    || (process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))) throw new Error()
  return path.resolve(value)
}

function originalHome({ env = process.env, homeDirectory }: HarnessDirectoryInput) {
  const keys = process.platform === 'win32' ? Object.keys(env).filter((key) => key.toUpperCase() === 'DSH_HOME') : []
  if (keys.length > 1) throw new Error()
  const custom = env[keys[0] ?? 'DSH_HOME']
  if (custom !== undefined && !/^ *$/.test(custom)) {
    const requested = absoluteDirectory(custom)
    return { requested, resolved: requested }
  }
  // Only the default home prefix can have moved. Never ask the relocation
  // policy to follow .dsh, sessions or any component of an explicit DSH_HOME.
  const home = absoluteDirectory(homeDirectory ?? os.homedir())
  const prefix = absoluteDirectory(resolveRelocatedPath(home))
  return { requested: path.join(home, '.dsh'), resolved: path.join(prefix, '.dsh') }
}

function assertDirect(target: string): void {
  if (findReparseComponent(target)) throw new Error()
}

// Resolve even the existing prefix of a new directory, e.g. a Windows 8.3 alias.
// lstat on a missing child of a regular file can also report ENOENT on Windows.
function canonicalDirectory(directory: string): string {
  assertDirect(directory)
  let ancestor = directory
  for (;;) {
    const stat = fs.lstatSync(ancestor, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error()
      // A mapped drive can resolve to a network share even when its entire suffix is missing.
      return absoluteDirectory(path.join(fs.realpathSync.native(ancestor), path.relative(ancestor, directory)))
    }
    if (ancestor === path.dirname(ancestor)) throw new Error()
    ancestor = path.dirname(ancestor)
  }
}

function assertSeparate(left: string, right: string): void {
  if (isWithinHomeLineage(left.normalize('NFC').toLowerCase(), right.normalize('NFC').toLowerCase())) throw new Error()
}

function assertPrivateTree(dshHome: string): void {
  // Never open dotenv or credential files to see which identity they would select.
  for (const name of ['.env', '.credentials.yaml']) {
    if (localPathPresentSync(path.join(dshHome, name))) throw new Error()
  }
  for (const name of ['attachments/v1/objects', 'attachments/v1/tmp', 'profiles/acp', 'storages/session_projcache/sessions']) {
    if (localPathPresentSync(path.join(dshHome, name.split('/')[0]))) canonicalDirectory(path.join(dshHome, name))
  }
  for (const name of [patchName, 'cordis.patch.yml', 'settings.yml', 'settings.yaml', 'storages/settings.json',
    'profiles/acp/package.json', 'profiles/acp/cordis.patch.yml', 'profiles/acp/cordis.yml']) {
    const file = path.join(dshHome, name)
    if (localPathPresentSync(file)) assertSafeDataFile(file, label)
  }
}

function ensureDirectory(directory: string): fs.BigIntStats {
  assertDirect(directory)
  assertNoReparseComponents(directory, label)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directoryIdentity(directory)
}

function directoryIdentity(directory: string, previous?: fs.BigIntStats): fs.BigIntStats {
  const stat = fs.lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || !sameLocalPathIdentity(fs.realpathSync.native(directory), directory)
    || (previous && (previous.dev !== stat.dev || previous.ino !== stat.ino))) throw new Error()
  return stat
}

/** Main process only. Callers supply the validated root, owner and source. */
export function harnessProfileDirectory(userDataPath: string, owner: RealmAccountOwner, source: HarnessBillingSource): string {
  return path.join(userDataPath, 'orca', owner.realmId, 'user-' + owner.userId, 'harness', source)
}

/** Preview and validate the exact private profile without creating it or the customer's history. */
export function resolveHarnessDirectories(input: HarnessDirectoryInput): HarnessDirectoryPreview {
  try {
    const { owner, source, isCurrent } = input
    assertCurrent(isCurrent)
    if (!isRealmRecord(owner)) throw new Error()
    const realmId = requireAccountRealm(owner.realmId)
    const userId = requireRealmUserId(owner.userId)
    if (source !== 'xingmang-account' && source !== 'customer-own-credential') throw new Error()
    const original = originalHome(input)
    const userData = absoluteDirectory(input.userDataPath)
    assertSeparate(original.requested, userData)
    const root = absoluteDirectory(resolveRelocatedPath(userData))
    assertSeparate(canonicalDirectory(original.resolved), canonicalDirectory(root))
    const dshHome = harnessProfileDirectory(root, { realmId, userId }, source)
    const sessionsDirectory = path.join(original.resolved, 'sessions')
    canonicalDirectory(sessionsDirectory)
    canonicalDirectory(dshHome)
    if (localPathPresentSync(dshHome)) assertPrivateTree(dshHome)
    return { dshHome, sessionsDirectory, userDataPath: root }
  } catch (error) {
    if (error instanceof StaleLeaseError) throw error
    throw new Error('无法安全准备 DeepSeek Harness 对话目录')
  }
}

export async function prepareHarnessDirectories(input: HarnessDirectoryInput): Promise<HarnessDirectories> {
  try {
    const { isCurrent } = input
    const { dshHome, sessionsDirectory, userDataPath: root } = resolveHarnessDirectories(input)
    const original = path.dirname(sessionsDirectory)
    const patch = path.join(dshHome, patchName)

    // Use only the previewed paths. A moved profile can be retargeted even
    // while the two original directories still pass their identity checks.
    function checkRoots(): void {
      assertCurrent(isCurrent)
      if (originalHome(input).resolved !== original || resolveRelocatedPath(input.userDataPath) !== root) throw new Error()
    }

    checkRoots()
    const home = ensureDirectory(dshHome)
    // Creation can give a previously missing directory a new short-name alias.
    checkRoots()
    assertSeparate(canonicalDirectory(original), fs.realpathSync.native(root))
    const sessions = ensureDirectory(sessionsDirectory)
    function recheck(): void {
      checkRoots()
      directoryIdentity(dshHome, home)
      directoryIdentity(sessionsDirectory, sessions)
      assertSeparate(fs.realpathSync.native(original), fs.realpathSync.native(root))
      assertPrivateTree(dshHome)
    }

    // DSH reads overlays as YAML. JSON encoding keeps the path a single scalar.
    // Only JSONL history is shared. The SQLite index must not mix isolated profiles.
    const content = JSON.stringify([
      { id: 'session-persistence-jsonl', config: { root: sessionsDirectory } },
      { id: 'session-query-sqlite', disabled: true },
    ])
    recheck()
    await writeAtomicSafeUtf8File(patch, content, label, { beforeReplace: recheck })
    recheck()
    if (readSafeUtf8FileSync(patch, label, Buffer.byteLength(content)) !== content) throw new Error()
    checkRoots()
    return { dshHome, sessionsDirectory, sessionArgs: ['--patch', patch] }
  } catch (error) {
    if (error instanceof StaleLeaseError) throw error
    throw new Error('无法安全准备 DeepSeek Harness 对话目录，请检查后重试。')
  }
}
