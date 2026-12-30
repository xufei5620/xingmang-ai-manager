import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { runCommand, trustedCommandEnvironment } from './command-runner'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { isRealmRecord, realmForExplicitSite } from './realm-account'
import { assertRecoveryPath, ensureRecoveryDirectory, readRecoveryFile, readRecoveryFileSnapshot, recoveryDirectoryExists, resumeGenerationPublication, writeRecoveryJson } from './recovery-files'
import { isRecoveryOwner, isRecoveryUuid, parseStrictJson, type RecoveryMediaAsset, type RecoveryOwner } from './recovery-inbox-v1'
import { localPathPresentSync } from './safe-local-data'
import { encodeWindowsPowerShellCommand, resolveWindowsPowerShellExecutable } from './windows-elevation'

const jsonLimit = 64 * 1024

export interface RecoveryRoot {
  readonly rootId: string
  readonly generation: number
  readonly directory: string
}

export interface RecoveryRootOptions {
  readonly localVolumes?: () => Promise<readonly string[]>
  readonly excludedRoots?: readonly string[]
  readonly assertCurrent?: () => void
}

export interface Location {
  rootId: string
  volumeId: string
  pathHint: string
}

export interface Volumes {
  mounts: readonly string[]
  blocked: readonly string[]
  /**
   * Windows only: local fixed drives that may still be hot-pluggable. Usable
   * only when the app keeps its own data there, never offered for anything else.
   */
  fixed?: readonly string[]
}

interface Registry {
  owner: RecoveryOwner
  scope: string
  activeRootId: string
  generation: number
  fallbackRootIds: string[]
  directories: Map<string, string>
  locations: Map<string, Location>
  verifyTable: () => Promise<void>
  assertCurrent: () => void
}

// A caller cannot turn a guessed absolute path, a serialized root or an old
// generation into a registration capability. The handle lives for one lease.
const registries = new WeakMap<RecoveryRoot, Registry>()

function invalid(): never {
  throw new Error('素材位置或清单无法核实，请核对。')
}

/** The recorded folder is on a disk that is not connected now. */
export class RecoveryDiskOfflineError extends Error {
  constructor() {
    super('素材位置或清单无法核实，请核对。')
    this.name = 'RecoveryDiskOfflineError'
  }
}

/** The record checks out, but no folder holds its file any more. */
export class RecoveryFileMissingError extends Error {
  constructor() {
    super('素材位置或清单无法核实，请核对。')
    this.name = 'RecoveryFileMissingError'
  }
}

/** The disk itself was not recognised, as opposed to a record or a folder on it that does not check out. */
export class UnrecognisedDiskError extends Error {
  constructor() {
    super('没有认出这块硬盘，暂时不能存放素材。请重新检查，仍不行请联系客服。')
    this.name = 'UnrecognisedDiskError'
  }
}

function unrecognised(): never {
  throw new UnrecognisedDiskError()
}

// Query the local storage stack, never all drive letters. A mapped share must
// not even be opened to find out whether it matches a recorded volume number.
// Storage and PnpDevice can fail to import in ConstrainedLanguage. Query the
// same CIM classes and associations directly, with their raw numeric enums.
//
// Each line is a drive letter and how the disk was recognised:
//   internal  an internal bus, and Windows says that it cannot be removed.
//   system    the disk of the running Windows (IsBoot, not IsSystem: the latter
//             marks the boot loader's disk, which can be another one). Virtual
//             machines report it as SCSI, cheap laptops as eMMC or UFS, some
//             mainboards as hot-pluggable, so neither the bus nor the removal
//             policy counts. It cannot leave while the app is running. That
//             includes a Windows started from a USB disk: the app and its data
//             are on that same disk and always travel together with the works.
//   fixed     a local bus, but not proven to stay. Only the drive with the
//             app's own data may use this, see admitDataVolume.
// USB, 1394, SD, iSCSI, Fibre Channel, mounted disk images and unknown buses
// are never looked at any further, unless Windows itself runs from the disk.
export const windowsVolumesScript = [
  buildPowerShellModuleImportStatement(['CimCmdlets']),
  "$ErrorActionPreference = 'Stop'",
  '$drives = @(Get-CimInstance -ClassName Win32_DiskDrive -Property Index,PNPDeviceID)',
  `$devices = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter "PNPClass='DiskDrive'" -Property DeviceID)`,
  "foreach ($disk in Get-CimInstance -Namespace 'root/Microsoft/Windows/Storage' -ClassName MSFT_Disk) {",
  '  if ($disk.IsOffline -ne $false) { continue }',
  "  $kind = ''",
  // SCSI, ATA, RAID, SAS, SATA, MMC, Virtual, Storage Spaces, NVMe, SCM, UFS.
  "  if ($disk.IsBoot -eq $true) { $kind = 'system' } elseif ($disk.BusType -in @(1,3,8,10,11,13,14,16,17,18,19)) { $kind = 'fixed' }",
  '  if (!$kind) { continue }',
  // ATA, RAID, SAS, SATA, NVMe, SCM. Even a fixed disk on one of these buses can be hot-pluggable.
  "  if ($kind -eq 'fixed' -and $disk.BusType -in @(3,8,10,11,17,18)) {",
  '    $drive = @($drives | Where-Object { $_.Index -eq $disk.Number })',
  '    if ($drive.Count -eq 1 -and $drive[0].PNPDeviceID) {',
  '      $device = @($devices | Where-Object { $_.DeviceID -eq $drive[0].PNPDeviceID })',
  '      if ($device.Count -eq 1) {',
  "        $keys = @{ devicePropertyKeys = [string[]]@('DEVPKEY_Device_RemovalPolicy') }",
  '        $policy = Invoke-CimMethod -InputObject $device[0] -MethodName GetDeviceProperties -Arguments $keys -ErrorAction SilentlyContinue',
  '        if ($policy -and $policy.ReturnValue -eq 0 -and $policy.deviceProperties.Count -eq 1 -and $policy.deviceProperties[0].Data -eq 1) {',
  "          $kind = 'internal'",
  '        }',
  '      }',
  '    }',
  '  }',
  // A disk nobody relies on yet must not break the query for the others.
  "  $onError = if ($kind -eq 'fixed') { 'SilentlyContinue' } else { 'Stop' }",
  '  foreach ($part in Get-CimAssociatedInstance -InputObject $disk -Association MSFT_DiskToPartition -ResultClassName MSFT_Partition -ErrorAction $onError) {',
  "    if ($part.DriveLetter -cnotmatch '^[A-Z]$') { continue }",
  '    $volume = @(Get-CimAssociatedInstance -InputObject $part -Association MSFT_PartitionToVolume -ResultClassName MSFT_Volume -ErrorAction $onError)',
  "    if ($volume.Count -ne 1 -or !$volume[0].FileSystem -or $volume[0].FileSystem -in @('RAW','Unknown')) { continue }",
  '    if ($volume[0].DriveType -eq 3 -and $volume[0].DriveLetter -ceq $part.DriveLetter) {',
  "      [string]$part.DriveLetter + ' ' + $kind",
  '    }',
  '  }',
  '}',
].join('\n')

async function probe(executable: string, argv: string[]): Promise<string> {
  const result = await runCommand({ executable, argv }, {
    env: trustedCommandEnvironment(), trustedOnly: process.platform !== 'darwin',
    windowsHide: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024,
  })
  return result.stdout.trim()
}

export function parseWindowsVolumes(output: string): Volumes {
  const mounts: string[] = []
  const fixed: string[] = []
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const [, letter, kind] = /^([A-Z]) (internal|system|fixed)$/.exec(line) ?? invalid()
    ;(kind === 'fixed' ? fixed : mounts).push(letter + ':\\')
  }
  return { mounts, fixed, blocked: [] }
}

function sameDrive(mount: string, file: string): boolean {
  return /^[a-z]:[\\/]/i.test(file) && mount.slice(0, 2).toLowerCase() === file.slice(0, 2).toLowerCase()
}

/**
 * The app already depends on the disk with its own data: without that disk it
 * does not even start. Works may go there although Windows reports the disk as
 * hot-pluggable, as some mainboards do for every SATA port.
 */
export function admitDataVolume(volumes: Volumes, userData: string): Volumes {
  const own = (volumes.fixed ?? []).filter((mount) => sameDrive(mount, userData))
  return { mounts: [...volumes.mounts, ...own], blocked: volumes.blocked }
}

/** Nothing on any disk can be used or suggested before the drive with the app's own data is recognised. */
export function assertDataVolume(volumes: Volumes, userData: string, platform: NodeJS.Platform): void {
  if (platform === 'win32' && !volumes.mounts.some((mount) => sameDrive(mount, userData))) unrecognised()
}

async function probeVolumes(): Promise<Volumes> {
  if (process.platform === 'win32') {
    const output = await probe(resolveWindowsPowerShellExecutable(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(windowsVolumesScript),
    ])
    return parseWindowsVolumes(output)
  }
  // Only the built-in system data volume is supported on POSIX. Reject every
  // nested mount (including automounters) before looking up any path on it.
  if (process.platform === 'darwin') {
    const [info, listing] = await Promise.all([
      probe('/usr/sbin/diskutil', ['info', '-plist', '/System/Volumes/Data']),
      probe('/sbin/mount', []),
    ])
    if (!/<key>Internal<\/key>\s*<true\s*\/>/.test(info)) unrecognised()
    const mounts = listing.split('\n').map((row) => /^.+? on (\/.+|\/) \([^()]+\)$/.exec(row)?.[1] ?? invalid())
    if (!mounts.includes('/System/Volumes/Data')) invalid()
    // APFS firmlinks can expose a Data mount at its logical path as well.
    const blocked = mounts.filter((entry) => entry !== '/')
    for (const entry of mounts) {
      if (entry.startsWith('/System/Volumes/Data/')) blocked.push(entry.slice('/System/Volumes/Data'.length))
    }
    return { mounts: ['/'], blocked }
  }
  if (process.platform !== 'linux') invalid()
  const [devices, listing] = await Promise.all([
    probe('/usr/bin/lsblk', ['--json', '--output', 'NAME,TYPE,TRAN,RM,HOTPLUG,MOUNTPOINTS']),
    probe('/usr/bin/findmnt', ['--kernel', '--list', '--json', '--output', 'TARGET']),
  ])
  const disks: unknown = JSON.parse(devices)
  const mounts: unknown = JSON.parse(listing)
  if (!isRealmRecord(disks) || !Array.isArray(disks.blockdevices)) invalid()
  if (!disks.blockdevices.some((disk: unknown) =>
    isRealmRecord(disk) && disk.type === 'disk' && disk.rm === false && disk.hotplug === false
    && ['ata', 'sata', 'sas', 'nvme'].includes(String(disk.tran)) && Array.isArray(disk.children)
    && disk.children.some((part: unknown) => isRealmRecord(part) && part.type === 'part'
      && Array.isArray(part.mountpoints) && part.mountpoints.includes('/')))) unrecognised()
  if (!isRealmRecord(mounts) || !Array.isArray(mounts.filesystems)) invalid()
  const targets = mounts.filesystems.map((row: unknown) => isRealmRecord(row) && typeof row.target === 'string' ? row.target : invalid())
  if (!targets.includes('/')) invalid()
  return { mounts: ['/'], blocked: targets.filter((entry) => entry !== '/') }
}

let probing: Promise<Volumes> | undefined

export async function localVolumes(options: RecoveryRootOptions, userData: string): Promise<Volumes> {
  if (options.localVolumes) return { mounts: await options.localVolumes(), blocked: [] }
  // Share only a concurrent probe, never reuse a previous drive assignment.
  probing ??= probeVolumes().finally(() => { probing = undefined })
  try {
    return admitDataVolume(await probing, userData)
  } catch (error) {
    if (error instanceof UnrecognisedDiskError) throw error
    invalid()
  }
}

function comparable(value: string): string {
  const normalized = path.resolve(value).normalize('NFC')
  return process.platform === 'linux' ? normalized : normalized.toLowerCase()
}

export function contains(parent: string, child: string): boolean {
  const relative = path.relative(comparable(parent), comparable(child))
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

export function overlaps(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a)
}

export function validHint(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && value.split('/').every((part) =>
    part && part.length <= 255 && !/[\\:<>"|?*\x00-\x1f]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
    && !/^(?:xm|api)-account$/i.test(part))
}

export function volumeId(file: string): string {
  return String(fs.lstatSync(file, { bigint: true }).dev)
}

export function mapVolumes(volumes: Volumes, userData: string): Map<string, string> {
  const byId = new Map<string, string>()
  if (!path.isAbsolute(userData) || volumes.blocked.some((dir) => contains(dir, userData))) invalid()
  assertDataVolume(volumes, userData, process.platform)
  for (const mount of volumes.mounts) {
    if (process.platform === 'win32' ? !/^[a-z]:\\$/i.test(mount) : mount !== '/') invalid()
    // The macOS system root is read-only. /Users and /private live on its
    // paired Data volume while retaining paths relative to the logical "/".
    const id = volumeId(process.platform === 'darwin' ? '/System/Volumes/Data' : mount)
    if (byId.has(id)) invalid()
    byId.set(id, mount)
  }
  if (!volumes.mounts.some((mount) => contains(mount, userData))) invalid()
  return byId
}

export function uniqueIds(value: unknown, rootId: string): value is string[] {
  return Array.isArray(value) && value.every(isRecoveryUuid) && !value.includes(rootId)
    && new Set(value).size === value.length
}

export function parseTable(value: unknown, owner: RecoveryOwner) {
  if (!isRealmRecord(value) || value.version !== 1 || value.siteId !== owner.siteId || value.userId !== owner.userId
    || Object.keys(value).length !== 7 || !isRecoveryUuid(value.activeRootId)
    || !uniqueIds(value.fallbackRootIds, value.activeRootId) || !Array.isArray(value.locations)
    || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation)
    || value.generation <= value.fallbackRootIds.length || (value.generation === 1) !== (value.fallbackRootIds.length === 0)) invalid()
  const ids = new Set([value.activeRootId, ...value.fallbackRootIds])
  const locations = new Map<string, Location>()
  for (const item of value.locations as unknown[]) {
    if (!isRealmRecord(item) || Object.keys(item).length !== 3 || !isRecoveryUuid(item.rootId) || !ids.delete(item.rootId)
      || typeof item.volumeId !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(item.volumeId) || !validHint(item.pathHint)) invalid()
    locations.set(item.rootId, { rootId: item.rootId, volumeId: item.volumeId, pathHint: item.pathHint })
  }
  if (ids.size) invalid()
  return { activeRootId: value.activeRootId, generation: value.generation, fallbackRootIds: value.fallbackRootIds, locations }
}

export function objectIndex(directory: string): string {
  return path.join(directory, 'objects', 'v1')
}

export function guardRecoveryFile(file: string): () => void {
  assertRecoveryPath(file)
  return fileGuard(file, fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }))
}

function fileGuard(file: string, before: fs.BigIntStats | undefined): () => void {
  if (!before?.isFile() || before.nlink !== 1n) invalid()
  return () => {
    const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!now?.isFile() || now.nlink !== 1n || now.dev !== before.dev || now.ino !== before.ino
      || now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs || now.size !== before.size) invalid()
  }
}

function directoryGuard(directory: string): () => void {
  const before = fs.lstatSync(directory, { bigint: true })
  return () => {
    const now = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })
    if (!now?.isDirectory() || now.dev !== before.dev || now.ino !== before.ino) invalid()
  }
}

async function requiredDocument(file: string, current: () => void, guards: Array<() => void>): Promise<unknown> {
  current()
  const snapshot = await readRecoveryFileSnapshot(file, jsonLimit)
  current()
  if (!snapshot) invalid()
  const check = fileGuard(file, snapshot.stats)
  check()
  guards.push(check)
  return parseStrictJson(snapshot.bytes, jsonLimit)
}

async function openRoot(registry: Registry, rootId: string): Promise<RecoveryRoot> {
  registry.assertCurrent()
  const custom = registry.directories.get(rootId)
  const location = registry.locations.get(rootId)
  if (location && !custom) throw new RecoveryDiskOfflineError()
  if (!custom || !location || !recoveryDirectoryExists(custom) || volumeId(custom) !== location.volumeId) invalid()
  const directory = path.join(custom, registry.scope)
  const index = objectIndex(directory)
  if (!recoveryDirectoryExists(index) || volumeId(index) !== location.volumeId) invalid()
  const guards = [directoryGuard(custom), directoryGuard(directory), directoryGuard(index)]
  const assertCurrent = () => {
    registry.assertCurrent()
    for (const guard of guards) guard()
  }
  const marker = await requiredDocument(path.join(custom, '.xingmang-media-root.json'), assertCurrent, guards)
  if (!isDeepStrictEqual(marker, { version: 1, rootId })) invalid()
  const header = await requiredDocument(path.join(directory, 'manifest.json'), assertCurrent, guards)
  if (!isRealmRecord(header) || header.version !== 1 || Object.keys(header).length !== 6 || header.rootId !== rootId
    || header.siteId !== registry.owner.siteId || header.userId !== registry.owner.userId
    || !uniqueIds(header.predecessorRootIds, rootId) || !header.predecessorRootIds.every((id) => registry.locations.has(id))
    || typeof header.generation !== 'number' || !Number.isSafeInteger(header.generation)
    || header.generation <= header.predecessorRootIds.length) invalid()
  if (rootId === registry.activeRootId) {
    if (header.generation !== registry.generation || !isDeepStrictEqual(header.predecessorRootIds, registry.fallbackRootIds)) invalid()
  } else if (header.generation >= registry.generation) invalid()
  const root = Object.freeze({ rootId, generation: header.generation, directory })
  registries.set(root, { ...registry, fallbackRootIds: header.predecessorRootIds, assertCurrent })
  return root
}

export async function resolveRecoveryRoot(
  userData: string, owner: RecoveryOwner, options: RecoveryRootOptions = {},
): Promise<RecoveryRoot> {
  if (!isRecoveryOwner(owner)) invalid()
  const identity = { siteId: owner.siteId, userId: owner.userId }
  const scope = path.join(realmForExplicitSite(identity.siteId), 'user-' + identity.userId)
  const registry = path.join(userData, 'media-roots', 'v1', scope)
  const transaction = path.join(registry, 'transaction.json')
  const excluded = [userData, ...(options.excludedRoots ?? [])]
  const checkLease = options.assertCurrent
  checkLease?.()
  const volumes = await localVolumes(options, userData)
  checkLease?.()
  const byId = mapVolumes(volumes, userData)
  if (volumes.blocked.some((dir) => overlaps(dir, registry))) invalid()
  assertRecoveryPath(userData)
  const guards: Array<() => void> = []
  const assertCurrent = () => {
    checkLease?.()
    if (!recoveryDirectoryExists(registry) || localPathPresentSync(transaction)) invalid()
    for (const guard of guards) guard()
  }
  const tableFile = path.join(registry, 'roots.json')
  const document = await requiredDocument(tableFile, assertCurrent, guards)
  const table = parseTable(document, identity)
  const verifyTable = async () => {
    if (!isDeepStrictEqual(await requiredDocument(tableFile, assertCurrent, []), document)) invalid()
  }
  const directories = new Map<string, string>()
  for (const location of table.locations.values()) {
    const mount = byId.get(location.volumeId)
    if (!mount) continue // A disconnected fallback is retained, never mounted on demand.
    const directory = path.join(mount, location.pathHint)
    if (excluded.some((other) => !path.isAbsolute(other) || overlaps(directory, other))
      || volumes.blocked.some((other) => overlaps(directory, other))) invalid()
    directories.set(location.rootId, directory)
    excluded.push(directory)
  }
  return openRoot({ ...table, owner: identity, scope, directories, verifyTable, assertCurrent }, table.activeRootId)
}

/** Synchronous part of assertRecoveryRoot: same lease, table, marker, manifest and directories, and no move under way. */
export function assertRecoveryRootHeld(root: RecoveryRoot): void {
  const registry = registries.get(root) ?? invalid()
  if (root.rootId !== registry.activeRootId) invalid()
  registry.assertCurrent()
}

export async function assertRecoveryRoot(root: RecoveryRoot): Promise<void> {
  const registry = registries.get(root) ?? invalid()
  if (root.rootId !== registry.activeRootId) invalid()
  registry.assertCurrent()
  await registry.verifyTable()
  const checked = await openRoot(registry, root.rootId)
  registry.assertCurrent()
  if (!isDeepStrictEqual(root, checked)) invalid()
}

function validatedAsset(deliveryId: string, asset: RecoveryMediaAsset): RecoveryMediaAsset {
  if (!isRecoveryUuid(deliveryId) || asset?.origin !== 'media' || !isRecoveryUuid(asset.rootId)
    || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1) invalid()
  const prefix = 'recovered/v1/' + deliveryId + '/asset.'
  const video = asset.relativePath === prefix + 'mp4'
  if ((!video && !['png', 'jpg', 'webp'].some((ext) => asset.relativePath === prefix + ext))
    || asset.bytes > (video ? 512 : 64) * 1024 * 1024) invalid()
  return { ...asset }
}

function objectRecordPath(root: RecoveryRoot, deliveryId: string) {
  const registry = registries.get(root) ?? invalid()
  registry.assertCurrent()
  const index = objectIndex(root.directory)
  if (!isRecoveryUuid(deliveryId) || !recoveryDirectoryExists(index)
    || volumeId(index) !== registry.locations.get(root.rootId)?.volumeId) invalid()
  const record = path.join(index, deliveryId.slice(0, 2), deliveryId + '.json')
  const backup = path.join(path.dirname(record), '.' + path.basename(record) + '.bak')
  assertRecoveryPath(path.dirname(record))
  if (localPathPresentSync(backup)) invalid()
  return record
}

export function assertNoRecoveryObject(root: RecoveryRoot, deliveryId: string): void {
  const record = objectRecordPath(root, deliveryId)
  assertRecoveryPath(record)
  if (localPathPresentSync(record)) invalid()
}

async function inspectObject(root: RecoveryRoot, deliveryId: string, asset: RecoveryMediaAsset, resume?: () => void) {
  const registry = registries.get(root) ?? invalid()
  registry.assertCurrent()
  if (root.rootId !== asset.rootId && !registry.fallbackRootIds.includes(asset.rootId)) invalid()
  const entry = {
    version: 1, ...registry.owner, rootId: root.rootId, generation: root.generation, objectId: deliveryId,
    revision: 1, relativePath: asset.relativePath, bytes: asset.bytes, sha256: asset.sha256, deleted: false,
    source: root.rootId === asset.rootId ? null : { rootId: asset.rootId, relativePath: asset.relativePath },
  }
  const file = path.join(root.directory, asset.relativePath)
  const record = objectRecordPath(root, deliveryId)
  // Only the locked writer can finish a proven pair. Every read, including
  // the writer's readback, still requires a single-link file.
  if (resume && recoveryDirectoryExists(path.dirname(record))) {
    await resumeGenerationPublication(record, resume, { kind: 'row', expected: entry })
  }
  assertRecoveryPath(record)
  const bytes = await readRecoveryFile(record, jsonLimit)
  registry.assertCurrent()
  if (localPathPresentSync(path.join(path.dirname(record), '.' + path.basename(record) + '.bak'))) invalid()
  // Deleted, changed, incomplete or later revisions are never repaired.
  if (bytes && !isDeepStrictEqual(parseStrictJson(bytes, jsonLimit), entry)) invalid()
  return { registry, entry, record, file, recorded: bytes !== null }
}

export async function assertRecoveryPublishable(
  root: RecoveryRoot, deliveryId: string, input: RecoveryMediaAsset, resume?: () => void,
): Promise<void> {
  const asset = validatedAsset(deliveryId, input)
  if (asset.rootId !== root.rootId) invalid()
  await assertRecoveryRoot(root)
  await inspectObject(root, deliveryId, asset, resume)
}

function published(file: string, root: RecoveryRoot, asset: RecoveryMediaAsset): boolean {
  assertRecoveryPath(file)
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!info) return false
  if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(asset.bytes) || String(info.dev) !== volumeId(root.directory)) invalid()
  return true
}

export async function resolveRecoveryAsset(root: RecoveryRoot, deliveryId: string, input: RecoveryMediaAsset): Promise<string> {
  const asset = validatedAsset(deliveryId, input)
  const active = await inspectObject(root, deliveryId, asset)
  active.registry.assertCurrent()
  if (!active.recorded || root.rootId !== active.registry.activeRootId) invalid()
  if (published(active.file, root, asset)) return active.file
  // A missing file is the only reason to look back. The active entry is the
  // authority even when a perfect copy remains in a previous generation.
  for (const id of active.registry.fallbackRootIds) {
    const directory = active.registry.directories.get(id)
    if (!directory || !recoveryDirectoryExists(directory)) continue
    const previous = await openRoot(active.registry, id)
    const copy = await inspectObject(previous, deliveryId, asset)
    if (!copy.recorded) continue
    // Delivered items can be located without the write lock. Re-read the
    // deletion authority after the asynchronous fallback lookup.
    const checkCopy = guardRecoveryFile(copy.record)
    if (!(await inspectObject(root, deliveryId, asset)).recorded) invalid()
    copy.registry.assertCurrent()
    checkCopy()
    if (published(copy.file, previous, asset)) return copy.file
  }
  // An earlier folder on a disconnected disk may still hold it.
  if (active.registry.fallbackRootIds.some((id) => !active.registry.directories.has(id))) throw new RecoveryDiskOfflineError()
  throw new RecoveryFileMissingError()
}

export interface EarlierRecoveryRoots {
  /** Newest first. Read only; `assertCurrent` belongs before and after every read. */
  readonly roots: readonly { readonly root: RecoveryRoot; readonly assertCurrent: () => void }[]
  /** At least one earlier folder is not there now, or could not be verified. */
  readonly absent: boolean
}

/** The folders this account used before the active one, each one verified the same way as the active one. */
export async function openEarlierRecoveryRoots(active: RecoveryRoot): Promise<EarlierRecoveryRoots> {
  const registry = registries.get(active) ?? invalid()
  if (active.rootId !== registry.activeRootId) invalid()
  const roots: { root: RecoveryRoot; assertCurrent: () => void }[] = []
  for (const id of registry.fallbackRootIds) {
    const directory = registry.directories.get(id)
    if (!directory || !recoveryDirectoryExists(directory)) continue
    try {
      const root = await openRoot(registry, id)
      roots.push({ root, assertCurrent: (registries.get(root) ?? invalid()).assertCurrent })
    } catch {
      // One damaged or half connected folder must not hide the others.
      registry.assertCurrent()
    }
  }
  registry.assertCurrent()
  return { roots, absent: roots.length < registry.fallbackRootIds.length }
}

// Called after verifying the published file's digest under both locks. This
// only installs a missing immutable row. It never updates an existing one.
export async function registerRecoveryAsset(
  root: RecoveryRoot, deliveryId: string, input: RecoveryMediaAsset, assertCurrent: () => void,
): Promise<void> {
  const asset = validatedAsset(deliveryId, input)
  assertCurrent()
  if (asset.rootId !== root.rootId) invalid()
  const { registry, record, entry, file, recorded } = await inspectObject(root, deliveryId, asset)
  assertCurrent()
  if (root.rootId !== registry.activeRootId || !published(file, root, asset)) invalid()
  if (recorded) return
  const checkFile = guardRecoveryFile(file)
  const check = () => {
    assertCurrent()
    registry.assertCurrent()
    checkFile()
    if (!recoveryDirectoryExists(objectIndex(root.directory))) invalid()
  }
  check()
  ensureRecoveryDirectory(path.dirname(record))
  await writeRecoveryJson(record, null, entry, check)
  check()
}
