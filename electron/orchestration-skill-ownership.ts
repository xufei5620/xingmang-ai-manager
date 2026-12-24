import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFileSync } from './bounded-file'
import { harnessProfileDirectory } from './harness-directories'
import { isRealmRecord, realmOwnerKey, type RealmAccountOwner } from './realm-account'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, renameWithTransientRetrySync,
} from './safe-local-data'

/** Main only. Resolve paths, approved text and the lease before entering InstallationQueue. */
export interface OrchestrationSkillInput {
  readonly userDataPath: string
  readonly skillsDirectory: string
  readonly toolId: string
  readonly sourceId?: string
  readonly content: string
  readonly owner: RealmAccountOwner
  readonly l2Authorized: boolean
  readonly isCurrent: () => boolean
}

export interface OrchestrationSkillResult {
  readonly status: 'installed' | 'already-installed' | 'uninstalled' | 'absent' | 'preserved' | 'denied' | 'failed'
}

interface Plan {
  file: string
  receipt: string
  bytes: Buffer
  toolId: string
  ownerHash: string
  sourceHash: string
  check: () => void
}

interface Snapshot {
  file: string
  parentId: string
  id: string
  modified: bigint
  bytes: Buffer
}

const label = '编排技能'
const maximumBytes = 256 * 1024
const receiptLimit = 4096

class Conflict extends Error {}
class Denied extends Error {}

function alreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST'
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function absoluteDirectory(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)
    || value.split(/[\\/]/).some((part) => part === '.' || part === '..')
    || (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(value) || value.slice(2).includes(':')))) throw new Error()
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) throw new Error()
  return resolved
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function buildPlan(input: OrchestrationSkillInput): Plan {
  const { isCurrent, toolId, sourceId, content } = input
  function check(): void {
    try {
      if (input.l2Authorized === true && isCurrent() === true) return
    } catch { /* A failed lease lookup grants nothing. */ }
    throw new Denied()
  }
  check()
  const data = absoluteDirectory(input.userDataPath)
  const skills = absoluteDirectory(input.skillsDirectory)
  const privateRoot = path.join(data, 'orchestration-skills')
  if (contains(skills, data) || contains(privateRoot, skills)
    || typeof toolId !== 'string' || !/^[a-zA-Z][\w.-]{0,63}$/.test(toolId)
    || (sourceId !== undefined && (typeof sourceId !== 'string' || !/^[\w][\w.:/-]{0,255}$/.test(sourceId)))
    || typeof content !== 'string' || content.length > maximumBytes || !content.trim() || content.includes('\0')) throw new Error()
  const bytes = Buffer.from(content)
  if (bytes.length > maximumBytes || bytes.toString('utf8') !== content) throw new Error()
  const plan: Plan = {
    file: path.join(skills, 'orchestration', 'SKILL.md'),
    receipt: path.join(privateRoot, 'v1', hash(toolId) + '.json'),
    ownerHash: hash(realmOwnerKey(input.owner)), sourceHash: hash(JSON.stringify(sourceId ?? null)), toolId, bytes, check,
  }
  // Shared homes keep one outstanding receipt per tool, even after a change of
  // account, source or path. Only the exact private DSH profile has its own slot.
  if (toolId === 'dsh' && (sourceId === 'xingmang-account' || sourceId === 'customer-own-credential')
    && skills === path.join(harnessProfileDirectory(data, input.owner, sourceId), 'skills')) {
    return profilePlan(plan)
  }
  return plan
}

// Early builds used a single DSH receipt. These fields only select the slot to
// check. Ownership still requires the entire canonical receipt and both snapshots.
function claimsProfile(record: Snapshot, plan: Plan): boolean {
  let value: unknown
  try { value = JSON.parse(record.bytes.toString('utf8')) } catch { throw new Conflict() }
  if (!isRealmRecord(value) || !record.bytes.equals(Buffer.from(JSON.stringify(value)))
    || value.version !== 1 || value.toolId !== plan.toolId
    || value.recordId !== record.id || value.receiptPathHash !== hash(record.file)
    || ![value.ownerHash, value.sourceHash, value.destinationHash].every((field) =>
      typeof field === 'string' && /^[a-f0-9]{64}$/.test(field))) throw new Conflict()
  return value.destinationHash === hash(plan.file)
    || (value.ownerHash === plan.ownerHash && value.sourceHash === plan.sourceHash)
}

function profilePlan(plan: Plan): Plan {
  const key = hash(JSON.stringify([plan.toolId, plan.ownerHash, plan.sourceHash]))
  const scoped = path.join(path.dirname(plan.receipt), key + '.json')
  assertDirect(plan.receipt)
  const legacy = localPathPresentSync(plan.receipt) ? snapshot(plan.receipt, receiptLimit) : null
  const useLegacy = legacy !== null && claimsProfile(legacy, plan)
  // Never migrate or replace a previous record. A conflicting second receipt
  // appearing during publication or removal must also abort the transaction.
  function check(): void {
    plan.check()
    if (useLegacy) assertAbsent(scoped)
    else if (legacy) assertUnchanged(legacy)
    else assertAbsent(plan.receipt)
  }
  if (useLegacy) assertAbsent(scoped)
  return { ...plan, receipt: useLegacy ? plan.receipt : scoped, check }
}

function assertDirect(file: string): void {
  // Refuse even those redirects normally allowed for relocated home directories.
  if (findReparseComponent(file)) throw new Conflict()
}

function assertAbsent(file: string): void {
  assertDirect(file)
  if (localPathPresentSync(file)) throw new Conflict()
}

function identity(stats: fs.BigIntStats): string {
  if (!stats.ino || stats.isSymbolicLink()) throw new Conflict()
  return [stats.dev, stats.ino, stats.birthtimeNs].join(':')
}

function directoryId(directory: string): string {
  assertDirect(directory)
  const stat = fs.lstatSync(directory, { bigint: true })
  if (!stat.isDirectory()) throw new Conflict()
  return identity(stat)
}

function snapshot(file: string, limit: number): Snapshot {
  try {
    const parentId = directoryId(path.dirname(file))
    const before = fs.lstatSync(file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Conflict()
    const bytes = readBoundedFileSync(file, limit, label)
    const after = fs.lstatSync(file, { bigint: true })
    if (identity(before) !== identity(after) || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || !after.isFile() || after.nlink !== 1n || after.size !== BigInt(bytes.length)) throw new Conflict()
    return { file, parentId, id: identity(after), modified: after.mtimeNs, bytes }
  } catch { throw new Conflict() }
}

function assertUnchanged(expected: Snapshot): void {
  const current = snapshot(expected.file, expected.bytes.length)
  if (current.parentId !== expected.parentId || current.id !== expected.id || current.modified !== expected.modified
    || !current.bytes.equals(expected.bytes)) throw new Conflict()
}

// A matching digest is insufficient: require the actual directory, file, receipt
// and original binding. Compare exact canonical bytes, refusing unrecognized fields
// and duplicate keys without parsing or trusting any path from the receipt.
function receiptBytes(plan: Plan, skill: Snapshot, recordId: string): Buffer {
  return Buffer.from(JSON.stringify({
    version: 1, toolId: plan.toolId, ownerHash: plan.ownerHash, sourceHash: plan.sourceHash,
    destinationHash: hash(plan.file), receiptPathHash: hash(plan.receipt),
    contentSha256: hash(plan.bytes), directoryId: skill.parentId,
    fileId: skill.id, modifiedNs: String(skill.modified), recordId,
  }))
}

function temporary(file: string): string {
  return path.join(path.dirname(file), '.xingmang-' + randomUUID() + '.tmp')
}

// Unlike rename, link never replaces a winner in a create race. Both names must
// be our own aliases of the same inode for the short interval before unlink.
// Unsupported filesystems fail closed instead of falling back to a clobbering rename.
function moveExclusive(from: string, to: string, id: string, parentId: string): void {
  const parent = path.dirname(from)
  if (parent !== path.dirname(to) || directoryId(parent) !== parentId || !assertSafeDataFile(from, label)
    || identity(fs.lstatSync(from, { bigint: true })) !== id) throw new Conflict()
  assertAbsent(to)
  function assertPair(): void {
    if (directoryId(parent) !== parentId) throw new Conflict()
    for (const name of [from, to]) {
      const stat = fs.lstatSync(name, { bigint: true })
      if (!stat.isFile() || stat.nlink !== 2n || identity(stat) !== id) throw new Conflict()
    }
  }
  try {
    fs.linkSync(from, to)
  } catch (error) {
    if (!alreadyExists(error) && localPathPresentSync(to)) {
      assertPair()
      fs.unlinkSync(to)
    }
    throw error
  }
  assertPair()
  try {
    fs.unlinkSync(from)
  } catch (error) {
    if (!localPathPresentSync(from) && directoryId(parent) === parentId && assertSafeDataFile(to, label)
      && identity(fs.lstatSync(to, { bigint: true })) === id) return
    assertPair()
    fs.unlinkSync(to)
    throw error
  }
}

function createFile(file: string, content: (id: string) => Buffer, beforePublish: () => void): Snapshot {
  const parentId = directoryId(path.dirname(file))
  const tmp = temporary(file)
  assertAbsent(tmp)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  let id: string | undefined
  try {
    let bytes: Buffer
    try {
      const opened = fs.fstatSync(fd, { bigint: true })
      id = identity(opened)
      if (!opened.isFile() || opened.nlink !== 1n || !assertSafeDataFile(tmp, label)
        || identity(fs.lstatSync(tmp, { bigint: true })) !== id) throw new Conflict()
      bytes = content(id)
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    const staged = snapshot(tmp, bytes.length)
    if (staged.id !== id || staged.parentId !== parentId || !staged.bytes.equals(bytes)) throw new Conflict()
    beforePublish()
    assertUnchanged(staged)
    moveExclusive(tmp, file, id, parentId)
    return { ...staged, file }
  } finally {
    try {
      if (id && directoryId(path.dirname(tmp)) === parentId && assertSafeDataFile(tmp, label)
        && identity(fs.lstatSync(tmp, { bigint: true })) === id) fs.unlinkSync(tmp)
    } catch { /* A replacement in the staging slot is never ours to clean up. */ }
  }
}

function restore(backup: Snapshot, target: string): void {
  assertUnchanged(backup)
  moveExclusive(backup.file, target, backup.id, backup.parentId)
}

function quarantine(original: Snapshot, check: () => void): Snapshot {
  const backup = { ...original, file: temporary(original.file) }
  try {
    renameWithTransientRetrySync(original.file, backup.file, () => {
      check()
      assertAbsent(backup.file)
      assertUnchanged(original)
    })
  } catch (error) {
    // An error can arrive after a successful move. Only restore a verified backup.
    if (!localPathPresentSync(original.file) && localPathPresentSync(backup.file)) restore(backup, original.file)
    throw error
  }
  try {
    assertUnchanged(backup)
    return backup
  } catch (error) {
    // A competing save may have won between the pre-rename check and rename.
    // Undo just this rename without overwriting a second save. Later rollbacks
    // only restore the verified snapshots, never an arbitrary replacement.
    assertDirect(backup.file)
    if (!assertSafeDataFile(backup.file, label)) throw new Conflict()
    const moved = identity(fs.lstatSync(backup.file, { bigint: true }))
    moveExclusive(backup.file, original.file, moved, backup.parentId)
    throw error
  }
}

function discard(backup: Snapshot): void {
  assertUnchanged(backup)
  try { fs.unlinkSync(backup.file) } catch (error) {
    if (localPathPresentSync(backup.file)) throw error
  }
}

function removeEmptyDirectory(directory: string, expectedId: string): void {
  try {
    if (directoryId(directory) === expectedId) fs.rmdirSync(directory)
  } catch { /* A customer may have added other files. Never remove recursively. */ }
}

function installNew(plan: Plan): void {
  const directory = path.dirname(plan.file)
  const parent = path.dirname(directory)
  plan.check()
  assertAbsent(directory)
  assertAbsent(plan.receipt)
  ensureSafeDataDirectory(parent, label)
  plan.check()
  assertAbsent(directory)
  fs.mkdirSync(directory, { mode: 0o700 })
  const createdId = directoryId(directory)
  const created: Snapshot[] = []
  try {
    const check = () => {
      plan.check()
      if (directoryId(directory) !== createdId) throw new Conflict()
      for (const file of created) assertUnchanged(file)
    }
    check()
    const skill = createFile(plan.file, () => plan.bytes, check)
    created.push(skill)
    check()
    assertAbsent(plan.receipt)
    ensureSafeDataDirectory(path.dirname(plan.receipt), label)
    check()
    created.push(createFile(plan.receipt, (id) => receiptBytes(plan, skill, id), check))
    check()
  } catch (error) {
    for (const file of created.reverse()) {
      try { discard(quarantine(file, () => {})) } catch { /* Retain any concurrent edit. */ }
    }
    removeEmptyDirectory(directory, createdId)
    throw error
  }
}

function uninstallOwned(plan: Plan, skill: Snapshot, receipt: Snapshot): void {
  const moved: Array<{ backup: Snapshot; target: string }> = []
  function check(): void {
    plan.check()
    for (const { backup, target } of moved) {
      assertAbsent(target)
      assertUnchanged(backup)
    }
    if (moved.length < 2) assertUnchanged(receipt)
  }
  try {
    for (const original of [skill, receipt]) {
      moved.push({ backup: quarantine(original, check), target: original.file })
    }
    check()
    // Both originals remain recoverable until the skill's verified backup is gone.
    discard(moved[0].backup)
  } catch (error) {
    for (const { backup, target } of moved.reverse()) {
      try { restore(backup, target) } catch { /* Leave the backup if its slot has a new owner. */ }
    }
    throw error
  }
  // A busy private receipt backup must not undo the committed removal.
  try { discard(moved[1].backup) } catch { /* Keep changed or busy backups. */ }
  removeEmptyDirectory(path.dirname(plan.file), skill.parentId)
}

function apply(input: OrchestrationSkillInput, action: 'install' | 'uninstall'): OrchestrationSkillResult {
  try {
    const plan = buildPlan(input)
    assertDirect(plan.file)
    assertDirect(plan.receipt)
    const recorded = localPathPresentSync(plan.receipt)
    const present = localPathPresentSync(path.dirname(plan.file))
    if (!recorded && !present) {
      if (action === 'uninstall') return { status: 'absent' }
      installNew(plan)
      return { status: 'installed' }
    }
    if (!recorded || !present) throw new Conflict()
    const receipt = snapshot(plan.receipt, receiptLimit)
    const skill = snapshot(plan.file, maximumBytes)
    if (!skill.bytes.equals(plan.bytes) || !receipt.bytes.equals(receiptBytes(plan, skill, receipt.id))) throw new Conflict()
    plan.check()
    if (action === 'install') return { status: 'already-installed' }
    uninstallOwned(plan, skill, receipt)
    return { status: 'uninstalled' }
  } catch (error) {
    if (error instanceof Denied) return { status: 'denied' }
    if (error instanceof Conflict || alreadyExists(error)) return { status: 'preserved' }
    return { status: 'failed' }
  }
}

// Do not yield between the final lease check and a filesystem commit.
export async function installOrchestrationSkill(input: OrchestrationSkillInput): Promise<OrchestrationSkillResult> {
  return apply(input, 'install')
}

export async function uninstallOrchestrationSkill(input: OrchestrationSkillInput): Promise<OrchestrationSkillResult> {
  return apply(input, 'uninstall')
}
