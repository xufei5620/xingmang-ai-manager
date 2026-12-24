import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore, defaultAppSettings } from './app-settings'
import * as commands from './command-runner'
import * as darwinGrok from './macos-grok'
import * as managedPaths from './managed-cli-paths'
import { createSystemScanService } from './system-scan-service'
import { createServiceContext } from './system-service-context'
import { type CliInstallation, resolveCliInstallation } from './tool-installation'

const home = '/fixture'
const native: CliInstallation = {
  installDirectory: home + '/.grok/bin', commandPath: home + '/.grok/bin/grok',
  source: 'native', packageRoot: null, npmPrefix: null,
}

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture(installation: CliInstallation | null = native, linkVersion: string | null = null, platform: NodeJS.Platform = 'darwin') {
  const unexpected = vi.fn((): never => { throw new Error('Unexpected side effect') })
  const store = new AppSettingsStore(home + '/settings.json', home)
  vi.spyOn(store, 'read').mockReturnValue(defaultAppSettings(home))
  vi.spyOn(managedPaths, 'managedNativeProviderRoot').mockReturnValue(home + '/native')
  vi.spyOn(managedPaths, 'managedNpmPrefix').mockReturnValue(home + '/npm')
  const resolve = vi.fn<typeof resolveCliInstallation>(async () => installation)
  const context = createServiceContext(store, {
    platform, windowsExecutionMode: 'same-user',
    providerRoots: { userHome: home, codexHome: home + '/codex' },
    resolveCliInstallation: resolve, resolveCliCommand: unexpected, runCommand: unexpected,
    findExecutable: unexpected, registryFetch: unexpected, downloadFetch: unexpected,
  })
  const { inspectCliTool } = createSystemScanService(context, {
    providerEnvironment: () => ({ HOME: home }),
    inspectCodexDesktop: unexpected, inspectCodexDesktopUpdate: unexpected,
  })
  const identity = { dev: 1n, ino: 2n, mode: 3n, size: 4n, ctimeNs: 5n, mtimeNs: 6n }
  const select = vi.spyOn(darwinGrok, 'resolveDarwinGrokCanonicalSelection').mockReturnValue({
    canonicalLinkPath: native.commandPath,
    executablePath: linkVersion ? native.installDirectory + '/grok-' + linkVersion : home + '/.grok/downloads/grok-macos-arm64',
    linkTarget: linkVersion ? 'grok-' + linkVersion : '../downloads/grok-macos-arm64', version: linkVersion, fileIdentity: identity,
    linkIdentity: { ...identity, uid: 1n, gid: 1n, nlink: 1n, birthtimeNs: 1n },
  })
  const stage = vi.spyOn(darwinGrok, 'readDarwinGrokSelectionVersion').mockResolvedValue('0.2.112')
  const repair = vi.spyOn(darwinGrok, 'ensureDarwinGrokAgentLink').mockResolvedValue(undefined)
  return { inspectCliTool, resolve, select, stage, repair, unexpected }
}

function localProbe(desktopFirst = false) {
  const f = fixture(null, null, 'win32')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-probe-'))
  temporaryDirectories.push(root)
  const first = desktopFirst
    ? path.join(root, 'WindowsApps', 'OpenAI.Codex_26.715.0.0_x64__id', 'app', 'resources')
    : path.join(root, 'first')
  const second = path.join(root, 'second')
  fs.mkdirSync(first, { recursive: true })
  if (desktopFirst) fs.writeFileSync(path.join(first, 'codex.exe'), '')
  fs.mkdirSync(second)
  vi.spyOn(commands, 'commandEnvironment').mockReturnValue({
    HOME: root, USERPROFILE: root, PATH: [first, second].join(path.delimiter),
  })
  const find = vi.spyOn(commands, 'findExecutable').mockResolvedValue(null)
  vi.spyOn(commands, 'runCommand').mockImplementation(f.unexpected)
  f.resolve.mockImplementation(resolveCliInstallation)
  const probe = () => f.inspectCliTool('codex', null, null, undefined, { readOnly: true })
  return { ...f, first, second, probe, find }
}

function denyStat(file: string, code: string) {
  const original = fs.statSync
  vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (target === file) throw Object.assign(new Error(file), { code })
    return original(target, options)
  }) as typeof fs.statSync)
}

describe('read-only CLI installation probes', () => {
  it.each(['EACCES', 'EPERM', 'EIO'])('blocks installation after %s while leaving ordinary PATH discovery unchanged', async code => {
    const f = localProbe()
    denyStat(path.join(f.first, 'codex.cmd'), code)
    const result = await f.probe()
    expect(result.status.detectionFailed).toBe(true)
    expect(JSON.stringify(result)).not.toContain('codex.cmd')
    const ordinary = await f.inspectCliTool('codex')
    expect(ordinary.status.installed).toBe(false)
    expect(ordinary.status.detectionFailed).toBeUndefined()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('reports absence only when all command candidates are missing', async () => {
    const f = localProbe()
    const result = await f.probe()
    expect(result.status.installed).toBe(false)
    expect(result.status.detectionFailed).toBeUndefined()
    expect(result.installation).toBeNull()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('allows a separate CLI when only the known Codex Desktop binary is present', async () => {
    const f = localProbe(true)
    const result = await f.probe()
    expect(result.status.installed).toBe(false)
    expect(result.status.detectionFailed).toBeUndefined()
    expect(result.installation).toBeNull()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('does not let the Codex Desktop binary mask an inaccessible CLI candidate', async () => {
    const f = localProbe(true)
    denyStat(path.join(f.second, 'codex.cmd'), 'EACCES')
    expect((await f.probe()).status.detectionFailed).toBe(true)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('keeps a separate native CLI behind the Codex Desktop binary', async () => {
    const f = localProbe(true)
    const command = path.join(f.second, 'codex.exe')
    fs.writeFileSync(command, '')
    const result = await f.probe()
    expect(result.status).toMatchObject({ installed: true, path: null })
    expect(result.installation?.commandPath).toBe(command)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it.each(['cmd', 'bat', 'ps1'])('blocks an unrecognized Windows .%s launcher without running it', async extension => {
    const f = localProbe()
    fs.writeFileSync(path.join(f.first, 'codex.' + extension), '')
    expect((await f.probe()).status.detectionFailed).toBe(true)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('keeps a native installation even when an unrelated command script comes first', async () => {
    const f = localProbe()
    fs.writeFileSync(path.join(f.first, 'codex.cmd'), '')
    const command = path.join(f.second, 'codex.exe')
    fs.writeFileSync(command, '')
    const result = await f.probe()
    expect(result.status.installed).toBe(true)
    expect(result.installation?.commandPath).toBe(command)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('does not interpret an occupied command path as a missing CLI', async () => {
    const f = localProbe()
    fs.mkdirSync(path.join(f.first, 'codex.exe'))
    expect((await f.probe()).status.detectionFailed).toBe(true)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('distinguishes an unresolved link from an absent command', async () => {
    const f = localProbe()
    const command = path.join(f.first, 'codex.cmd')
    fs.writeFileSync(command, '')
    denyStat(command, 'ENOENT')
    expect((await f.probe()).status.detectionFailed).toBe(true)
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('keeps later package evidence after a denied PATH entry without looking up or running npm', async () => {
    const f = localProbe()
    denyStat(path.join(f.first, 'codex.exe'), 'EPERM')
    const command = path.join(f.second, 'codex.cmd')
    fs.writeFileSync(command, '')
    const pkg = path.join(f.second, 'node_modules', '@openai', 'codex')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.1.2' }))
    const result = await f.probe()
    expect(result.status).toMatchObject({ installed: true, version: '0.1.2', path: null })
    expect(result.status.detectionFailed).toBeUndefined()
    expect(result.installation?.commandPath).toBe(command)
    expect(f.find).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('leaves the Mac Grok agent link and unversioned binary untouched without changing ordinary scans', async () => {
    const f = fixture()
    const result = await f.inspectCliTool('grok', null, null, undefined, { readOnly: true })
    expect(result.status).toMatchObject({ installed: true, version: null })
    expect(f.repair).not.toHaveBeenCalled()
    expect(f.stage).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()

    const ordinary = await f.inspectCliTool('grok')
    expect(ordinary.status).toMatchObject({ installed: true, version: '0.2.112' })
    expect(f.stage).toHaveBeenCalledTimes(1)
    expect(f.repair).toHaveBeenCalledTimes(1)
  })

  it('does not treat a noncanonical Mac Grok command as missing or verified', async () => {
    const f = fixture()
    f.select.mockImplementation(() => { throw new Error('noncanonical') })
    const result = await f.inspectCliTool('grok', null, null, undefined, { readOnly: true })
    expect(result.status).toMatchObject({ installed: true, version: null, unrecognizedInstall: true })
    expect(f.repair).not.toHaveBeenCalled()
    expect(f.stage).not.toHaveBeenCalled()
  })

  it('keeps version evidence from an official Mac Grok link without repairing or staging it', async () => {
    const f = fixture(native, '0.2.112')
    const result = await f.inspectCliTool('grok', null, null, undefined, { readOnly: true })
    expect(result.status).toMatchObject({ installed: true, version: '0.2.112', path: null })
    expect(f.select).toHaveBeenCalledWith(home, native.commandPath)
    expect(f.repair).not.toHaveBeenCalled()
    expect(f.stage).not.toHaveBeenCalled()
  })

  it('leaves a missing tool alone', async () => {
    const f = fixture(null)
    const result = await f.inspectCliTool('grok', null, null, undefined, { readOnly: true })
    expect(result).toMatchObject({ status: { installed: false, version: null, path: null }, installation: null })
    expect(f.select).not.toHaveBeenCalled()
    expect(f.repair).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it.each(['claude', 'codex'] as const)('does not stage or run an existing native %s for a version', async provider => {
    const f = fixture({ ...native, commandPath: home + '/bin/' + provider, installDirectory: home + '/bin' })
    const result = await f.inspectCliTool(provider, null, null, undefined, { readOnly: true })
    expect(result.status).toMatchObject({ installed: true, version: null, path: null })
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('retains npm manifest evidence without starting npm for a missing global root', async () => {
    const f = fixture({ ...native, source: 'npm', packageVersion: '1.2.3' })
    const result = await f.inspectCliTool('claude', '/fixture/npm', null, undefined, { readOnly: true })
    expect(result.status).toMatchObject({ installed: true, version: '1.2.3' })
    const query = f.resolve.mock.calls[0][1]?.queryNpmRoot
    expect(query).toBeDefined()
    await expect(query?.('/fixture/npm', {})).resolves.toBeNull()
    expect(f.unexpected).not.toHaveBeenCalled()
  })
})
