import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AppSettingsStore,
  commitDataTransfer,
  readTransferIndex,
  defaultAppSettings,
  mergeAppSettings,
  normalizeAppSettings,
  offeredModelUpgradeKey,
  onAppSettingsWritten,
  readAppSettings,
  readProblemReportingBatch,
  setOfficialProvider,
  updateAppSettings,
  writeAppSettings,
  type AppSettings,
} from './app-settings'
import { resolveRelaySite } from './relay-sites'

const temporaryDirectories: string[] = []

function temporarySettingsPath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-settings-test-'))
  temporaryDirectories.push(directory)
  return path.join(directory, 'settings.json')
}

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...defaultAppSettings('C:\\Users\\test'),
    ...overrides,
    version: 2,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('application settings persistence', () => {
  it('commits the transfer index with settings, keeps it private across ordinary saves and rejects stale imports', async () => {
    const filePath = temporarySettingsPath()
    const owner = 'a'.repeat(64)
    const archive = 'b'.repeat(64)
    const update = { version: 2, uiScale: '110' } as const
    const transfer = { owner, archive, previous: undefined, update, check: vi.fn() }
    await writeAppSettings(filePath, settings({ uiScale: '90' }))
    const before = fs.readFileSync(filePath)
    await expect(commitDataTransfer(filePath, { ...transfer, check() { throw new Error('canceled') } })).rejects.toThrow()
    expect(fs.readFileSync(filePath)).toEqual(before)
    await commitDataTransfer(filePath, transfer)
    expect(fs.readFileSync(filePath + '.bak')).toEqual(before)
    expect(readTransferIndex(filePath).archives[owner]).toBe(archive)
    const stored = readAppSettings(filePath)
    expect(stored.uiScale).toBe('110')
    expect(JSON.stringify(stored)).not.toContain(archive)
    await updateAppSettings(filePath, { version: 2, largeText: true })
    await writeAppSettings(filePath, readAppSettings(filePath))
    await normalizeAppSettings(filePath)
    expect(readTransferIndex(filePath).archives[owner]).toBe(archive)
    await expect(commitDataTransfer(filePath, transfer)).rejects.toThrow()
  })

  it('remembers only the API key group expansion flags across unrelated settings writes', async () => {
    const filePath = temporarySettingsPath()
    const accessKeyGroups = { local: false, other: true, stopped: true }
    await updateAppSettings(filePath, { version: 2, accessKeyGroups })
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).accessKeyGroups).toEqual(accessKeyGroups)
    const bad = temporarySettingsPath()
    fs.writeFileSync(bad, JSON.stringify({ ...settings(), accessKeyGroups: { ...accessKeyGroups, stopped: 'false' } }))
    expect(readAppSettings(bad).accessKeyGroups).toBeUndefined()
    const extra = { ...accessKeyGroups, id: 7 }
    expect(mergeAppSettings(settings(), { version: 2, accessKeyGroups: extra }).accessKeyGroups).toEqual(accessKeyGroups)
  })

  it('returns v2 defaults when neither primary nor backup exists', () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath, 'D:\\Workspace')).toEqual({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'light',
      uiSkin: 'mist',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
    })
  })

  it('migrates v1 and the legacy scanOnStartup field to v2', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      workspace: 'D:\\Legacy',
      theme: 'light',
      scanOnStartup: true,
    }), 'utf8')

    expect(readAppSettings(filePath)).toEqual({
      version: 2,
      workspace: 'D:\\Legacy',
      theme: 'light',
      uiSkin: 'mist',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: true,
    })
  })

  it('preserves an explicit sidebarMoreExpanded: true across a read', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      sidebarMoreExpanded: true,
    }), 'utf8')

    expect(readAppSettings(filePath).sidebarMoreExpanded).toBe(true)
  })

  it('degrades a non-boolean sidebarMoreExpanded to the collapsed default instead of failing the read', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      sidebarMoreExpanded: 'yes',
    }), 'utf8')

    const result = readAppSettings(filePath)
    expect(result.sidebarMoreExpanded).toBeUndefined()
    expect(result.workspace).toBe('D:\\Workspace')
  })

  it('round-trips an explicit relaySiteId through a write and a read', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ relaySiteId: 'solov' }))

    expect(readAppSettings(filePath).relaySiteId).toBe('solov')
  })

  it('round-trips official provider markers and clears one without touching others', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ officialProviders: ['codex', 'gemini'] }))

    await setOfficialProvider(filePath, 'codex', false)

    expect(readAppSettings(filePath).officialProviders).toEqual(['gemini'])
  })

  it('serializes concurrent official provider updates against the latest settings', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())

    await Promise.all([
      setOfficialProvider(filePath, 'codex', true),
      setOfficialProvider(filePath, 'gemini', true),
    ])

    expect(readAppSettings(filePath).officialProviders).toEqual(['codex', 'gemini'])
  })

  it('leaves relaySiteId absent when never set, matching pre-W2 behavior', () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath, 'D:\\Workspace').relaySiteId).toBeUndefined()
  })

  it('degrades an unknown relaySiteId to absent instead of failing the read', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      relaySiteId: 'sub2api-not-shipped-yet',
    }), 'utf8')

    const result = readAppSettings(filePath)
    expect(result.relaySiteId).toBeUndefined()
    expect(result.workspace).toBe('D:\\Workspace')
  })

  it('keeps an old settings file that names the retired sub2api id on the xm site (D-10)', () => {
    // The alias lost its registry entry, so the read normalizes it away --
    // but an existing installation must keep resolving to exactly the site
    // that id always meant, not be pushed onto the other account realm.
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      relaySiteId: 'sub2api',
    }), 'utf8')

    const result = readAppSettings(filePath)
    expect(result.relaySiteId).toBeUndefined()
    expect(result.workspace).toBe('D:\\Workspace')
    expect(resolveRelaySite(result.relaySiteId).id).toBe('solov')
    expect(resolveRelaySite('sub2api').id).toBe('solov')
  })

  it('round-trips a pinned mirrorPolicy through a write and a read', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ mirrorPolicy: 'official-first' }))

    expect(readAppSettings(filePath).mirrorPolicy).toBe('official-first')
  })

  it('degrades an unknown mirrorPolicy -- including a literal auto -- to absent', () => {
    // 'auto' is the UI's spelling for "no pin"; persisting it would freeze
    // today's default into the file. Only the two pinned values are stored.
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      mirrorPolicy: 'auto',
    }), 'utf8')

    const result = readAppSettings(filePath)
    expect(result.mirrorPolicy).toBeUndefined()
    expect(result.workspace).toBe('D:\\Workspace')
  })

  it('degrades a non-string relaySiteId to absent instead of failing the read', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2,
      workspace: 'D:\\Workspace',
      theme: 'dark',
      checkUpdatesOnStartup: true,
      runDiagnosticsOnStartup: false,
      relaySiteId: 42,
    }), 'utf8')

    expect(readAppSettings(filePath).relaySiteId).toBeUndefined()
  })

  it('falls back to the last known-good backup when primary settings are damaged', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, '{not-json', 'utf8')
    fs.writeFileSync(`${filePath}.bak`, JSON.stringify({
      version: 2,
      workspace: 'D:\\Recovered',
      theme: 'light',
      checkUpdatesOnStartup: false,
      runDiagnosticsOnStartup: true,
    }), 'utf8')

    expect(readAppSettings(filePath)).toEqual(settings({
      workspace: 'D:\\Recovered',
      theme: 'light',
      checkUpdatesOnStartup: false,
      runDiagnosticsOnStartup: true,
    }))
  })

  it('keeps the original file readable when replacement is fault-injected', async () => {
    const filePath = temporarySettingsPath()
    const original = settings({ workspace: 'D:\\Original' })
    await writeAppSettings(filePath, original)

    await expect(writeAppSettings(
      filePath,
      settings({ workspace: 'D:\\Replacement', theme: 'light' }),
      { beforeReplace: () => { throw new Error('injected settings failure') } },
    )).rejects.toThrow('injected settings failure')

    expect(readAppSettings(filePath)).toEqual(original)
    expect(readAppSettings(`${filePath}.bak`)).toEqual(original)
    expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('keeps exactly the previous valid settings in the last backup', async () => {
    const filePath = temporarySettingsPath()
    const first = settings({ workspace: 'D:\\First' })
    const second = settings({ workspace: 'D:\\Second', theme: 'light' })
    const third = settings({ workspace: 'D:\\Third', checkUpdatesOnStartup: false })

    await writeAppSettings(filePath, first)
    await writeAppSettings(filePath, second)
    await writeAppSettings(filePath, third)

    expect(readAppSettings(filePath)).toEqual(third)
    expect(readAppSettings(`${filePath}.bak`)).toEqual(second)
  })

  it('serializes writes to the same settings file', async () => {
    const filePath = temporarySettingsPath()
    const events: string[] = []
    let releaseFirst!: () => void
    let signalFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve })
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = writeAppSettings(filePath, settings({ workspace: 'D:\\First' }), {
      beforeReplace: async () => {
        events.push('first:start')
        signalFirstStarted()
        await firstGate
        events.push('first:end')
      },
    })
    await firstStarted
    const second = writeAppSettings(filePath, settings({ workspace: 'D:\\Second' }), {
      beforeReplace: () => { events.push('second') },
    })

    await Promise.resolve()
    expect(events).toEqual(['first:start'])
    releaseFirst()
    await Promise.all([first, second])

    expect(events).toEqual(['first:start', 'first:end', 'second'])
    expect(readAppSettings(filePath).workspace).toBe('D:\\Second')
  })

  it('does not read or replace a hard-linked settings target', async () => {
    const filePath = temporarySettingsPath()
    const victim = path.join(path.dirname(filePath), 'victim.json')
    const original = `${JSON.stringify(settings({ workspace: 'D:\\Victim' }))}\n`
    fs.writeFileSync(victim, original, 'utf8')
    fs.linkSync(victim, filePath)

    expect(readAppSettings(filePath, 'D:\\SafeDefault').workspace).toBe('D:\\SafeDefault')
    await expect(writeAppSettings(
      filePath,
      settings({ workspace: 'D:\\Replacement' }),
    )).rejects.toThrow('单链接普通文件')
    expect(fs.readFileSync(victim, 'utf8')).toBe(original)
  })

  it('waits out a scanner briefly holding the settings file or its backup', async () => {
    const filePath = temporarySettingsPath()
    const previous = settings({ workspace: 'D:\\Previous' })
    const next = settings({ workspace: 'D:\\Next', theme: 'light' })
    await writeAppSettings(filePath, previous)
    const originalRename = fs.promises.rename.bind(fs.promises)
    const held = new Map([[path.resolve(filePath), 2], [path.resolve(`${filePath}.bak`), 1]])
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const target = path.resolve(String(to))
      const remaining = held.get(target) ?? 0
      if (remaining > 0) {
        held.set(target, remaining - 1)
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return originalRename(from, to)
    })

    let hookCalls = 0

    await writeAppSettings(filePath, next, { beforeReplace: () => { hookCalls += 1 } })

    expect([...held.values()]).toEqual([0, 0])
    expect(hookCalls).toBe(3)
    expect(readAppSettings(filePath)).toEqual(next)
    expect(readAppSettings(`${filePath}.bak`)).toEqual(previous)
    expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('keeps the original error and the previous settings when the file stays held', async () => {
    const filePath = temporarySettingsPath()
    const previous = settings({ workspace: 'D:\\Previous' })
    await writeAppSettings(filePath, previous)
    const originalRename = fs.promises.rename.bind(fs.promises)
    let heldAttempts = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(filePath)) {
        heldAttempts += 1
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return originalRename(from, to)
    })

    await expect(writeAppSettings(filePath, settings({ workspace: 'D:\\Next' })))
      .rejects.toThrow('EPERM: operation not permitted, rename')
    expect(heldAttempts).toBe(5)
    expect(readAppSettings(filePath)).toEqual(previous)
    expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('checks the settings file again before retrying a held replacement', async () => {
    const filePath = temporarySettingsPath()
    const alias = path.join(path.dirname(filePath), 'settings-alias.json')
    await writeAppSettings(filePath, settings({ workspace: 'D:\\Previous' }))
    const before = fs.readFileSync(filePath, 'utf8')
    const originalRename = fs.promises.rename.bind(fs.promises)
    let linked = false
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (!linked && path.resolve(String(to)) === path.resolve(filePath)) {
        linked = true
        fs.linkSync(filePath, alias)
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return originalRename(from, to)
    })

    await expect(writeAppSettings(filePath, settings({ workspace: 'D:\\Next' })))
      .rejects.toThrow('单链接普通文件')
    expect(linked).toBe(true)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before)
    expect(fs.lstatSync(filePath).nlink).toBe(2)
  })
})

describe('relay endpoint selections', () => {
  it('leaves the route preference unstored, meaning auto, until one is explicitly chosen', async () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath)).not.toHaveProperty('relayEndpointIds')
    await writeAppSettings(filePath, settings())
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath)).not.toHaveProperty('relayEndpointIds')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).not.toHaveProperty('relayEndpointIds')
  })

  it('round-trips explicit endpoint choices including a return to primary', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ relayEndpointIds: { solov: 'direct', 'solov-api': 'primary' } }))
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'direct', 'solov-api': 'primary' })

    await updateAppSettings(filePath, { version: 2, relayEndpointIds: { solov: 'primary' } })
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'primary', 'solov-api': 'primary' })
  })

  it('round-trips an explicit auto choice next to a pinned line on the other site', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ relayEndpointIds: { solov: 'direct', 'solov-api': 'direct' } }))
    await updateAppSettings(filePath, { version: 2, relayEndpointIds: { solov: 'auto' } })
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'auto', 'solov-api': 'direct' })
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).relayEndpointIds).toEqual({ solov: 'auto', 'solov-api': 'direct' })
  })

  it('never persists or merges the active runtime endpoint snapshot', async () => {
    const filePath = temporarySettingsPath()
    const snapshot = settings({
      relayEndpointIds: { solov: 'direct' }, activeRelayEndpointIds: { solov: 'auto', 'solov-api': 'primary' },
      relayRouteLines: { solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } },
    })
    await writeAppSettings(filePath, snapshot)
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'direct' })
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).not.toHaveProperty('activeRelayEndpointIds')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).not.toHaveProperty('relayRouteLines')
    expect(mergeAppSettings(snapshot, { version: 2 })).not.toHaveProperty('activeRelayEndpointIds')
    expect(mergeAppSettings(snapshot, { version: 2 })).not.toHaveProperty('relayRouteLines')
  })

  it.each([
    null,
    'https://other.example/v1',
    [],
    {},
    { solov: 'https://other.example/v1' },
    { solov: 'DIRECT' },
    { solov: 'Auto' },
    { 'solov-api': 'backup' },
    { unknown: 'primary' },
    { sub2api: 'auto' },
  ])('omits unsupported stored endpoint selections without discarding other settings: %j', (relayEndpointIds) => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ workspace: 'D:\\Keep' }), relayEndpointIds }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ workspace: 'D:\\Keep' }))
  })

  it('retains each site\'s own valid choice while omitting unknown sites and unknown values', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      ...settings(), relayEndpointIds: { solov: 'auto', 'solov-api': 'direct', unknown: 'primary', sub2api: 'direct' },
    }), 'utf8')
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'auto', 'solov-api': 'direct' })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), relayEndpointIds: { solov: 'direct', 'solov-api': 'backup' } }), 'utf8')
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'direct' })
  })

  it('merges a partial endpoint update without reverting the other site', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ relayEndpointIds: { 'solov-api': 'primary' } }))
    const selected = await updateAppSettings(filePath, { version: 2, relayEndpointIds: { solov: 'direct' } })
    expect(selected.relayEndpointIds).toEqual({ solov: 'direct', 'solov-api': 'primary' })

    const unchanged = await updateAppSettings(filePath, { version: 2, relayEndpointIds: { 'solov-api': 'primary' } })
    expect(unchanged.relayEndpointIds).toEqual(selected.relayEndpointIds)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).relayEndpointIds).toEqual(selected.relayEndpointIds)
  })

  it('ignores invalid endpoint updates and sanitizes an untrusted merge base', () => {
    const base = settings({ relayEndpointIds: { solov: 'direct', 'solov-api': 'primary' } })
    const invalid = { solov: 'https://other.example/v1', 'solov-api': 'backup', unknown: 'primary' }
    expect(mergeAppSettings(base, { version: 2, relayEndpointIds: invalid as never }).relayEndpointIds)
      .toEqual(base.relayEndpointIds)
    expect(mergeAppSettings(settings({ relayEndpointIds: invalid as never }), { version: 2 }))
      .not.toHaveProperty('relayEndpointIds')
    expect(mergeAppSettings(settings(), { version: 2, relayEndpointIds: {} })).not.toHaveProperty('relayEndpointIds')
  })

  it('keeps the standing instructions across saves of other settings and clears them with an empty update', async () => {
    const filePath = temporarySettingsPath()
    await updateAppSettings(filePath, { version: 2, standingInstructions: '回答简短一点' })
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).standingInstructions).toBe('回答简短一点')
    await updateAppSettings(filePath, { version: 2, standingInstructions: '' })
    expect(readAppSettings(filePath)).not.toHaveProperty('standingInstructions')

    // A hand-edited value that is not text, or longer than the settings page allows, reads back as never written.
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), standingInstructions: 42 }))
    expect(readAppSettings(filePath)).not.toHaveProperty('standingInstructions')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), standingInstructions: '字'.repeat(2001) }))
    expect(readAppSettings(filePath)).not.toHaveProperty('standingInstructions')
  })

  it('preserves concurrent endpoint updates to different sites', async () => {
    const filePath = temporarySettingsPath()
    await Promise.all([
      updateAppSettings(filePath, { version: 2, relayEndpointIds: { solov: 'direct' } }),
      updateAppSettings(filePath, { version: 2, relayEndpointIds: { 'solov-api': 'primary' } }),
    ])
    expect(readAppSettings(filePath).relayEndpointIds).toEqual({ solov: 'direct', 'solov-api': 'primary' })
  })
})

describe('field-wise settings updates (①栏11)', () => {
  it('merges an update over the persisted record, leaving unmentioned fields alone', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({
      relaySiteId: 'solov-api',
      mirrorPolicy: 'official-first',
      sidebarMoreExpanded: true,
    }))

    const merged = await updateAppSettings(filePath, { version: 2, theme: 'light' })

    expect(merged).toEqual(settings({
      theme: 'light',
      relaySiteId: 'solov-api',
      mirrorPolicy: 'official-first',
      sidebarMoreExpanded: true,
    }))
    expect(readAppSettings(filePath)).toEqual(merged)
  })

  it('merges into the defaults when no settings file exists yet', async () => {
    const filePath = temporarySettingsPath()

    const merged = await updateAppSettings(filePath, { version: 2, theme: 'light' }, {}, 'D:\\Home')

    expect(merged).toEqual({ ...defaultAppSettings('D:\\Home'), theme: 'light' })
    expect(readAppSettings(filePath, 'D:\\Home')).toEqual(merged)
  })

  it('clears the pinned mirrorPolicy via the explicit auto marker, and only via it', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ mirrorPolicy: 'mirror-first' }))

    // An unrelated update must keep the pinned policy...
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath).mirrorPolicy).toBe('mirror-first')

    // ...and 'auto' must clear it back to the absent/probe default.
    const merged = await updateAppSettings(filePath, { version: 2, mirrorPolicy: 'auto' })
    expect(merged.mirrorPolicy).toBeUndefined()
    expect(readAppSettings(filePath)).not.toHaveProperty('mirrorPolicy')
  })

  it('clears sidebarMoreExpanded with an explicit false, back to the omitted default', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ sidebarMoreExpanded: true }))

    const merged = await updateAppSettings(filePath, { version: 2, sidebarMoreExpanded: false })

    expect(merged).not.toHaveProperty('sidebarMoreExpanded')
    expect(readAppSettings(filePath)).not.toHaveProperty('sidebarMoreExpanded')
  })

  it('lets two concurrent single-intent updates both survive, regardless of order', async () => {
    // The regression this whole feature exists for: update B is enqueued
    // while update A is still in flight, and B's merge base must be the
    // record A actually produced -- not the one both saw at call time.
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())

    const first = updateAppSettings(filePath, { version: 2, relaySiteId: 'solov-api' })
    const second = updateAppSettings(filePath, { version: 2, sidebarMoreExpanded: true })
    await Promise.all([first, second])

    expect(readAppSettings(filePath)).toEqual(settings({
      relaySiteId: 'solov-api',
      sidebarMoreExpanded: true,
    }))
  })

  it('exposes the same merge as a pure function for the IPC layer to reuse', () => {
    const base = settings({ relaySiteId: 'solov', mirrorPolicy: 'mirror-first' })

    expect(mergeAppSettings(base, { version: 2 })).toEqual(base)
    expect(mergeAppSettings(base, { version: 2, relaySiteId: 'solov-api' }).relaySiteId).toBe('solov-api')
    expect(mergeAppSettings(base, { version: 2, mirrorPolicy: 'auto' })).not.toHaveProperty('mirrorPolicy')
    expect(mergeAppSettings(base, { version: 2, workspace: 'D:\\Elsewhere' }).workspace).toBe('D:\\Elsewhere')
  })

  // 0.2.25 总单 Q1：设置页「更换」那一刻跟着那个文件夹走，首页「打开」拿它跟各工具最近一条对话比。
  it('keeps the settings-page folder choice time only while the stored folder is that folder', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ workspace: 'D:\\Old' }))

    const chosen = await updateAppSettings(filePath, { version: 2, workspace: 'D:\\Chosen', workspaceChosenAt: 1_700_000_000_000 })
    expect(chosen).toMatchObject({ workspace: 'D:\\Chosen', workspaceChosenAt: 1_700_000_000_000 })
    expect(readAppSettings(filePath)).toMatchObject({ workspace: 'D:\\Chosen', workspaceChosenAt: 1_700_000_000_000 })
    // The renderer-side marker never reaches the file.
    expect(readAppSettings(filePath)).not.toHaveProperty('workspaceChosen')

    // Unrelated writes and a rewrite of the same folder keep it.
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    await updateAppSettings(filePath, { version: 2, workspace: 'D:\\Chosen' })
    expect(readAppSettings(filePath).workspaceChosenAt).toBe(1_700_000_000_000)

    // Another path (the home folder picker) switching to a different folder drops it.
    const elsewhere = await updateAppSettings(filePath, { version: 2, workspace: 'D:\\Picked' })
    expect(elsewhere).not.toHaveProperty('workspaceChosenAt')
    expect(readAppSettings(filePath)).not.toHaveProperty('workspaceChosenAt')
  })

  it('reads back only a sane folder choice time', () => {
    const filePath = temporarySettingsPath()
    for (const workspaceChosenAt of [0, -5, 1.5, Number.MAX_VALUE, '1700000000000', null, true]) {
      fs.writeFileSync(filePath, JSON.stringify({ ...settings(), workspaceChosenAt }), 'utf8')
      expect(readAppSettings(filePath)).not.toHaveProperty('workspaceChosenAt')
    }
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), workspaceChosenAt: 1_700_000_000_000 }), 'utf8')
    expect(readAppSettings(filePath).workspaceChosenAt).toBe(1_700_000_000_000)
    expect(mergeAppSettings(settings(), { version: 2, workspace: 'D:\\X', workspaceChosenAt: Number.NaN })).not.toHaveProperty('workspaceChosenAt')
  })

  it('keeps the CLI version preference absent until the user asks for latest, and clears it again', async () => {
    const filePath = temporarySettingsPath()
    // Absent = 装已验证名单里的推荐版本,这是 N1 有意的默认。
    expect(readAppSettings(filePath)).not.toHaveProperty('alwaysInstallLatestCli')
    await updateAppSettings(filePath, { version: 2, alwaysInstallLatestCli: true })
    expect(readAppSettings(filePath).alwaysInstallLatestCli).toBe(true)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).alwaysInstallLatestCli).toBe(true)
    await updateAppSettings(filePath, { version: 2, alwaysInstallLatestCli: false })
    expect(readAppSettings(filePath)).not.toHaveProperty('alwaysInstallLatestCli')
  })

  it('keeps restart hints on by default and persists only an explicit opt-out', async () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath)).not.toHaveProperty('toolRouteRestartHints')
    await updateAppSettings(filePath, { version: 2, toolRouteRestartHints: false })
    expect(readAppSettings(filePath).toolRouteRestartHints).toBe(false)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).toolRouteRestartHints).toBe(false)
    await updateAppSettings(filePath, { version: 2, toolRouteRestartHints: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('toolRouteRestartHints')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), toolRouteRestartHints: 'no' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('toolRouteRestartHints')
  })

  it('drops a malformed CLI version preference instead of failing the whole read', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), alwaysInstallLatestCli: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('alwaysInstallLatestCli')
  })

  it('persists only an explicit crash-reporting opt-out, and survives an unrelated save', async () => {
    const filePath = temporarySettingsPath()
    // 缺省 = 上报开启,所以文件里没有这个字段才是默认状态。
    expect(readAppSettings(filePath)).not.toHaveProperty('crashReporting')
    await updateAppSettings(filePath, { version: 2, crashReporting: false })
    expect(readAppSettings(filePath).crashReporting).toBe(false)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).crashReporting).toBe(false)
    await updateAppSettings(filePath, { version: 2, crashReporting: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('crashReporting')
  })

  it('rotates the private problem batch with opt-out and never exposes it through the settings model', async () => {
    const filePath = temporarySettingsPath()
    const batch = '7b28b724-39c9-4ef9-8c2d-42aeb55ad090'
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), problemReportingNoticeShown: true }))
    expect(readProblemReportingBatch(filePath, batch)).toBe(batch)
    await updateAppSettings(filePath, { version: 2, crashReporting: false })
    expect(readProblemReportingBatch(filePath, batch)).toBeNull()
    await updateAppSettings(filePath, { version: 2, crashReporting: true })
    const renewed = readProblemReportingBatch(filePath, batch)
    expect(renewed).toBeTruthy()
    expect(renewed).not.toBe(batch)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readProblemReportingBatch(filePath, batch)).toBe(renewed)
    expect(readAppSettings(filePath)).not.toHaveProperty('problemReportingBatch')
    expect((await normalizeAppSettings(filePath)).written).toBe(false)
    expect(readProblemReportingBatch(filePath, 'bad')).toBeNull()
  })

  it('still reports a primary read error to the problem reporting caller', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify(settings({ problemReportingNoticeShown: true })))
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('busy') })
    expect(() => readProblemReportingBatch(filePath, '7b28b724-39c9-4ef9-8c2d-42aeb55ad090')).toThrow('busy')
  })

  it('reads a malformed crash-reporting value as "reporting on"', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), crashReporting: 'no' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('crashReporting')
  })

  it('keeps the Codex Desktop Chinese runtime patch unanswered until the user answers it', () => {
    const base = settings()

    expect(base).not.toHaveProperty('codexDesktopChineseRuntimePatch')
    const enabled = mergeAppSettings(base, { version: 2, codexDesktopChineseRuntimePatch: 'enabled' })
    expect(enabled.codexDesktopChineseRuntimePatch).toBe('enabled')
    expect(mergeAppSettings(enabled, { version: 2 }).codexDesktopChineseRuntimePatch).toBe('enabled')
    expect(mergeAppSettings(enabled, { version: 2, codexDesktopChineseRuntimePatch: 'disabled' }).codexDesktopChineseRuntimePatch)
      .toBe('disabled')
  })

  it('never lets an unrecognized stored choice read as permission to open the debugging port', () => {
    const stored = { ...settings(), codexDesktopChineseRuntimePatch: 'yes' } as unknown as AppSettings

    expect(mergeAppSettings(stored, { version: 2 })).not.toHaveProperty('codexDesktopChineseRuntimePatch')
    expect(mergeAppSettings(settings(), { version: 2, codexDesktopChineseRuntimePatch: 'yes' as never }))
      .not.toHaveProperty('codexDesktopChineseRuntimePatch')
  })
})

describe('UI and window preferences', () => {
  const windowState = { bounds: { x: -1500, y: 40, width: 1280, height: 820 }, maximized: true }

  it('turns desktop notifications on by default and keeps only an explicit opt-out', async () => {
    const filePath = temporarySettingsPath()
    // 老版本从不写 false：没存过值的一律按新默认打开。
    expect(readAppSettings(filePath)).not.toHaveProperty('desktopNotifications')
    await writeAppSettings(filePath, settings({ desktopNotifications: true, windowState }))
    expect(readAppSettings(filePath)).not.toHaveProperty('desktopNotifications')
    await updateAppSettings(filePath, { version: 2, desktopNotifications: false })
    expect(readAppSettings(filePath).desktopNotifications).toBe(false)
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath).desktopNotifications).toBe(false)
    expect(readAppSettings(filePath).windowState).toEqual(windowState)
    await updateAppSettings(filePath, { version: 2, desktopNotifications: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('desktopNotifications')
  })

  it('turns app auto-update on by default and keeps only an explicit opt-out', async () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath)).not.toHaveProperty('autoUpdate')
    await updateAppSettings(filePath, { version: 2, autoUpdate: false })
    expect(readAppSettings(filePath).autoUpdate).toBe(false)
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath).autoUpdate).toBe(false)
    await updateAppSettings(filePath, { version: 2, autoUpdate: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('autoUpdate')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), autoUpdate: 'off' }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'mist' }))
  })

  it('keeps display acceleration on by default and stores only an explicit opt-out', async () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath)).not.toHaveProperty('hardwareAcceleration')
    await updateAppSettings(filePath, { version: 2, hardwareAcceleration: false })
    expect(readAppSettings(filePath).hardwareAcceleration).toBe(false)
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath).hardwareAcceleration).toBe(false)
    await updateAppSettings(filePath, { version: 2, hardwareAcceleration: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('hardwareAcceleration')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), hardwareAcceleration: 'off' }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'mist' }))
  })

  it('keeps large text off by default and stores only an explicit opt-in', async () => {
    const filePath = temporarySettingsPath()
    expect(readAppSettings(filePath)).not.toHaveProperty('largeText')
    await updateAppSettings(filePath, { version: 2, largeText: true })
    expect(readAppSettings(filePath).largeText).toBe(true)
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath).largeText).toBe(true)
    await updateAppSettings(filePath, { version: 2, largeText: false })
    expect(readAppSettings(filePath)).not.toHaveProperty('largeText')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), largeText: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'mist' }))
  })

  // D81: large text may be switched on once for a user whose Windows text
  // size is raised. Any write that names largeText or uiScale -- switching it
  // off, choosing 自动 again, restoring the default appearance -- records that
  // a text size was chosen, so a later launch never switches it back on.
  it('records a chosen text size on any write that names large text or zoom, and keeps it', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ uiSkin: 'mist' }))
    await updateAppSettings(filePath, { version: 2, theme: 'light', reducedMotion: true })
    expect(readAppSettings(filePath)).not.toHaveProperty('textSizeChosen')
    await updateAppSettings(filePath, { version: 2, largeText: false })
    expect(readAppSettings(filePath).textSizeChosen).toBe(true)
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath).textSizeChosen).toBe(true)

    for (const update of [{ version: 2, largeText: true }, { version: 2, uiScale: 'auto' }, { version: 2, uiScale: '110' }] as const) {
      expect(mergeAppSettings(settings({ uiSkin: 'mist' }), update).textSizeChosen).toBe(true)
    }
  })

  it('reads the chosen text size record only as an explicit true', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), textSizeChosen: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'mist' }))
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), textSizeChosen: true }), 'utf8')
    expect(readAppSettings(filePath).textSizeChosen).toBe(true)
  })

  it.each([true, false])('resumes following Windows text size after an appearance reset with large text %s', async (largeText) => {
    const filePath = temporarySettingsPath()
    await updateAppSettings(filePath, { version: 2, uiScale: '125', largeText: !largeText })
    await updateAppSettings(filePath, { version: 2, uiScale: 'auto', largeText, followSystemTextSize: true })
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    const reset = readAppSettings(filePath)
    expect(reset).not.toHaveProperty('textSizeChosen')
    expect(reset).not.toHaveProperty('uiScale')
    expect(reset.followSystemTextSize).toBe(true)
    expect(reset.largeText === true).toBe(largeText)

    for (const choice of [{ largeText: false }, { largeText: true }, { uiScale: 'auto' }, { uiScale: '100' }] as const) {
      const chosen = mergeAppSettings(reset, { version: 2, ...choice })
      expect(chosen.textSizeChosen).toBe(true)
      expect(chosen).not.toHaveProperty('followSystemTextSize')
    }
  })

  it('rejects malformed persisted notification preferences without discarding other settings', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ ...settings({ uiSkin: 'mist' }), desktopNotifications: 'enabled' }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'mist' }))
  })

  it('round-trips appearance, relative scale, closing preference and normal window bounds', async () => {
    const filePath = temporarySettingsPath()
    const next = settings({
      uiSkin: 'mist', reducedMotion: true, uiScale: '110', closeBehavior: 'tray', windowState,
    })
    await writeAppSettings(filePath, next)
    expect(readAppSettings(filePath)).toEqual(next)
  })

  it('keeps the tray hint marker once set and ignores anything but true', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('trayHintShown')
    await updateAppSettings(filePath, { version: 2, trayHintShown: true })
    expect(readAppSettings(filePath)).toMatchObject({ trayHintShown: true })
    await updateAppSettings(filePath, { version: 2, trayHintShown: false, closeBehavior: 'tray' })
    expect(readAppSettings(filePath)).toMatchObject({ trayHintShown: true, closeBehavior: 'tray' })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), trayHintShown: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('trayHintShown')
  })

  it('only ever adds to the offered model upgrade list and drops malformed entries', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('offeredModelUpgrades')
    await updateAppSettings(filePath, { version: 2, offeredModelUpgrades: ['claude:claude-opus-5-5'] })
    await updateAppSettings(filePath, { version: 2, offeredModelUpgrades: ['codex:gpt-7', 'claude:claude-opus-5-5'] })
    await updateAppSettings(filePath, { version: 2, closeBehavior: 'tray' })
    expect(readAppSettings(filePath).offeredModelUpgrades).toEqual(['claude:claude-opus-5-5', 'codex:gpt-7'])
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), offeredModelUpgrades: ['claude:claude-opus-5-5', 'no colon', 42, '../x:y'] }), 'utf8')
    expect(readAppSettings(filePath).offeredModelUpgrades).toEqual(['claude:claude-opus-5-5'])
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), offeredModelUpgrades: 'claude:claude-opus-5-5' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('offeredModelUpgrades')
  })

  // #1154 第 2 条：远端默认型号能带 : / @ +、最长 128 个字，照原样记的话读回来被丢掉，每次开机都再问。
  it('keeps the offered upgrade record for a remote default the record cannot spell out', async () => {
    expect(offeredModelUpgradeKey('claude', 'claude-opus-5-5')).toBe('claude:claude-opus-5-5')
    expect(offeredModelUpgradeKey('codex', 'gpt-6.1_sol')).toBe('codex:gpt-6.1_sol')
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    const awkward = ['anthropic/claude-opus-6', 'vendor:gpt-7', 'model@2026+fast', `m${'x'.repeat(127)}`]
    const keys = awkward.map((model) => offeredModelUpgradeKey('claude', model))
    for (const key of keys) {
      expect(key).toMatch(/^claude:sha256-[0-9a-f]{64}$/)
      await updateAppSettings(filePath, { version: 2, offeredModelUpgrades: [key] })
    }
    expect(new Set(keys).size).toBe(awkward.length)
    expect(readAppSettings(filePath).offeredModelUpgrades).toEqual(keys)
    expect(offeredModelUpgradeKey('codex', 'anthropic/claude-opus-6')).not.toBe(keys[0])
  })

  it('only ever adds to the seeded tool defaults and drops entries it does not know', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('seededToolDefaults')
    await updateAppSettings(filePath, { version: 2, seededToolDefaults: ['codex:response-language'] })
    await updateAppSettings(filePath, { version: 2, seededToolDefaults: ['claude:fallbackModel', 'codex:response-language'] })
    await updateAppSettings(filePath, { version: 2, closeBehavior: 'tray' })
    expect(readAppSettings(filePath).seededToolDefaults).toEqual(['claude:fallbackModel', 'codex:response-language'])
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), seededToolDefaults: ['vscode:login-prompt', 'gemini:anything', 42] }), 'utf8')
    expect(readAppSettings(filePath).seededToolDefaults).toEqual(['vscode:login-prompt'])
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), seededToolDefaults: 'claude:fallbackModel' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('seededToolDefaults')
  })

  // 0.2.24 深查「反复切换」N5：切回官方前记下的型号，每家各记各的，改别的设置时原样留着。
  it('remembers the relay model per tool before an official switch and drops what it cannot read', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('relayModelsBeforeOfficial')
    await updateAppSettings(filePath, { version: 2, relayModelsBeforeOfficial: { grok: 'grok-code-fast' } })
    await updateAppSettings(filePath, { version: 2, relayModelsBeforeOfficial: { codex: ' gpt-5.4-mini ' } })
    await updateAppSettings(filePath, { version: 2, closeBehavior: 'tray' })
    expect(readAppSettings(filePath).relayModelsBeforeOfficial).toEqual({ codex: 'gpt-5.4-mini', grok: 'grok-code-fast' })
    await updateAppSettings(filePath, { version: 2, relayModelsBeforeOfficial: { grok: 'grok-4' } })
    expect(readAppSettings(filePath).relayModelsBeforeOfficial).toEqual({ codex: 'gpt-5.4-mini', grok: 'grok-4' })

    fs.writeFileSync(filePath, JSON.stringify({
      ...settings(),
      relayModelsBeforeOfficial: { claude: 'claude-sonnet-5', codex: '', grok: 42, cursor: 'x', gemini: 'bad\u0007name' },
    }), 'utf8')
    expect(readAppSettings(filePath).relayModelsBeforeOfficial).toEqual({ claude: 'claude-sonnet-5' })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), relayModelsBeforeOfficial: ['claude-sonnet-5'] }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('relayModelsBeforeOfficial')
  })

  it('keeps the crash reporting notice marker once set without touching the reporting switch', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('crashReportingNoticeShown')
    await updateAppSettings(filePath, { version: 2, crashReportingNoticeShown: true })
    const shown = readAppSettings(filePath)
    expect(shown).toMatchObject({ crashReportingNoticeShown: true })
    expect(shown).not.toHaveProperty('crashReporting')
    await updateAppSettings(filePath, { version: 2, crashReportingNoticeShown: false, crashReporting: false })
    expect(readAppSettings(filePath)).toMatchObject({ crashReportingNoticeShown: true, crashReporting: false })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), crashReportingNoticeShown: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('crashReportingNoticeShown')
  })

  it('keeps the asked-first question answered once recorded and ignores anything but true', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('claudeCommandConfirmationAnswered')
    await updateAppSettings(filePath, { version: 2, claudeCommandConfirmationAnswered: true })
    expect(readAppSettings(filePath)).toMatchObject({ claudeCommandConfirmationAnswered: true })
    await updateAppSettings(filePath, { version: 2, claudeCommandConfirmationAnswered: false })
    expect(readAppSettings(filePath)).toMatchObject({ claudeCommandConfirmationAnswered: true })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), claudeCommandConfirmationAnswered: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('claudeCommandConfirmationAnswered')
  })

  it('remembers the official account for Antigravity until it is switched back, and ignores anything but true', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('antigravityOfficial')
    await updateAppSettings(filePath, { version: 2, antigravityOfficial: true })
    expect(readAppSettings(filePath)).toMatchObject({ antigravityOfficial: true })
    // A save that does not mention it (the settings page) keeps it.
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(readAppSettings(filePath)).toMatchObject({ antigravityOfficial: true })
    await updateAppSettings(filePath, { version: 2, antigravityOfficial: false })
    expect(readAppSettings(filePath)).not.toHaveProperty('antigravityOfficial')
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), antigravityOfficial: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('antigravityOfficial')
  })

  it('keeps the usage stats notice marker once set', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    expect(readAppSettings(filePath)).not.toHaveProperty('usageStatsNoticeShown')
    await updateAppSettings(filePath, { version: 2, usageStatsNoticeShown: true })
    expect(readAppSettings(filePath)).toMatchObject({ usageStatsNoticeShown: true })
    await updateAppSettings(filePath, { version: 2, usageStatsNoticeShown: false })
    expect(readAppSettings(filePath)).toMatchObject({ usageStatsNoticeShown: true })
    fs.writeFileSync(filePath, JSON.stringify({ ...settings(), usageStatsNoticeShown: 'yes' }), 'utf8')
    expect(readAppSettings(filePath)).not.toHaveProperty('usageStatsNoticeShown')
  })

  it('keeps the problem reporting notice separate from earlier notices and privacy choices', async () => {
    const filePath = temporarySettingsPath()
    const previous = settings({ crashReporting: false, crashReportingNoticeShown: true, usageStatsNoticeShown: true })
    await writeAppSettings(filePath, previous)
    expect(readAppSettings(filePath)).not.toHaveProperty('problemReportingNoticeShown')
    await updateAppSettings(filePath, { version: 2, problemReportingNoticeShown: true })
    expect(readAppSettings(filePath)).toEqual({ ...previous, problemReportingNoticeShown: true })
    await updateAppSettings(filePath, { version: 2, problemReportingNoticeShown: false })
    await normalizeAppSettings(filePath)
    expect(readAppSettings(filePath)).toEqual({ ...previous, problemReportingNoticeShown: true })
    for (const value of [false, 1, 'true', null, {}]) {
      fs.writeFileSync(filePath, JSON.stringify({ ...previous, problemReportingNoticeShown: value }), 'utf8')
      expect(readAppSettings(filePath)).toEqual(previous)
    }
  })

  it('does not mark the problem reporting notice shown when the write fails', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    const update = { version: 2, problemReportingNoticeShown: true } as const
    await expect(updateAppSettings(filePath, update, { beforeReplace: () => { throw new Error('disk') } })).rejects.toThrow('disk')
    expect(readAppSettings(filePath)).toEqual(settings())
    await updateAppSettings(filePath, update)
    expect(readAppSettings(filePath)).toEqual(settings({ problemReportingNoticeShown: true }))
  })

  it('never replaces damaged preferences with defaults just to remember the problem notice', async () => {
    const filePath = temporarySettingsPath()
    const update = { version: 2, problemReportingNoticeShown: true } as const
    fs.writeFileSync(filePath, '{"version":2,"crashReporting":f', 'utf8')
    fs.writeFileSync(`${filePath}.bak`, '{', 'utf8')
    await expect(updateAppSettings(filePath, update)).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{"version":2,"crashReporting":f')
    expect(fs.readFileSync(`${filePath}.bak`, 'utf8')).toBe('{')
  })

  it('remembers the notice on a new installation and preserves legacy choices when concurrent updates are queued', async () => {
    const filePath = temporarySettingsPath()
    const update = { version: 2, problemReportingNoticeShown: true } as const
    await updateAppSettings(filePath, update)
    expect(readAppSettings(filePath).problemReportingNoticeShown).toBe(true)
    fs.writeFileSync(filePath, JSON.stringify(settings({ uiScale: '110' })), 'utf8')
    await Promise.all([updateAppSettings(filePath, { version: 2, crashReporting: false }), updateAppSettings(filePath, update)])
    expect(readAppSettings(filePath)).toMatchObject({ uiScale: '110', crashReporting: false, problemReportingNoticeShown: true })
  })

  it('migrates old v2 records to the first-run light and mist appearance', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings())
    const result = readAppSettings(filePath)
    expect(result).toMatchObject({ theme: 'light', uiSkin: 'mist' })
    expect(result).not.toHaveProperty('uiScale')
    expect(result).not.toHaveProperty('closeBehavior')
    expect(result).not.toHaveProperty('windowState')
  })

  it('drops malformed optional UI fields without losing workspace or legacy preferences', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({
      ...settings({ workspace: 'D:\\Keep', officialProviders: ['claude'] }),
      uiSkin: 'unknown-skin', reducedMotion: 'true', uiScale: 110, closeBehavior: 'hide',
      windowState: { bounds: { x: 0, y: 0, width: -1, height: 820 }, maximized: true },
    }), 'utf8')
    expect(readAppSettings(filePath)).toEqual(settings({ workspace: 'D:\\Keep', officialProviders: ['claude'] }))
  })

  it('preserves preferences during unrelated writes and clears them only through explicit reset markers', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({
      uiSkin: 'aurora', reducedMotion: true, uiScale: '100', closeBehavior: 'quit', windowState,
    }))
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(readAppSettings(filePath)).toMatchObject({ uiSkin: 'aurora', reducedMotion: true, uiScale: '100', closeBehavior: 'quit', windowState })

    const reset = await updateAppSettings(filePath, {
      version: 2, uiSkin: 'auto', reducedMotion: false, uiScale: 'auto', closeBehavior: 'ask', windowState: null,
    })
    // Choosing 自动 again is still a chosen text size (D81); that record is not a preference to reset.
    expect(reset).toEqual(settings({ theme: 'light', textSizeChosen: true }))
    expect(readAppSettings(filePath)).toEqual(reset)
  })

  it('serializes window movement and appearance changes without reverting either writer', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ uiSkin: 'dawn' }))
    await Promise.all([
      updateAppSettings(filePath, { version: 2, windowState }),
      updateAppSettings(filePath, { version: 2, uiSkin: 'obsidian', reducedMotion: true }),
      updateAppSettings(filePath, { version: 2, uiScale: '90' }),
    ])
    expect(readAppSettings(filePath)).toEqual(settings({ uiSkin: 'obsidian', reducedMotion: true, uiScale: '90', textSizeChosen: true, windowState }))
  })

  it('retains confirmed preferences and the valid backup if an appearance update cannot be replaced', async () => {
    const filePath = temporarySettingsPath()
    const previous = settings({ uiSkin: 'mist', windowState })
    await writeAppSettings(filePath, previous)
    await expect(updateAppSettings(filePath, { version: 2, uiSkin: 'aurora' }, {
      beforeReplace: () => { throw new Error('appearance write failed') },
    })).rejects.toThrow('appearance write failed')
    expect(readAppSettings(filePath)).toEqual(previous)
    expect(readAppSettings(`${filePath}.bak`)).toEqual(previous)
  })
})

describe('damaged settings recovery', () => {
  function keptPaths(filePath: string): string[] {
    const directory = path.dirname(filePath)
    return fs.readdirSync(directory)
      .filter((name) => name.startsWith('settings.json.corrupt-') && name.endsWith('.bak'))
      .map((name) => path.join(directory, name)).sort()
  }

  function keptFiles(filePath: string): Buffer[] {
    return keptPaths(filePath).map((file) => fs.readFileSync(file))
  }

  async function failAfterPreserving(filePath: string): Promise<void> {
    const store = new AppSettingsStore(filePath)
    await expect(store.update({ version: 2, reducedMotion: true }, {
      beforeReplace: () => { throw new Error('replacement failed') },
    })).rejects.toThrow('replacement failed')
  }

  for (const hasBackup of [true, false]) {
    it.each([
      ['empty', Buffer.alloc(0)],
      ['zero-filled', Buffer.alloc(96)],
      ['truncated', Buffer.from('{"version":2,"workspace":"unfinished')],
    ] as const)(`repairs the %s primary ${hasBackup ? 'with' : 'without'} a backup across restarts`, async (_name, broken) => {
      const filePath = temporarySettingsPath()
      const home = path.dirname(filePath)
      const backup = JSON.stringify(settings({ largeText: true, uiScale: '125', problemReportingNoticeShown: true }))
      fs.writeFileSync(filePath, broken)
      if (hasBackup) fs.writeFileSync(filePath + '.bak', backup)
      for (let start = 0; start < 3; start += 1) {
        const store = new AppSettingsStore(filePath, home)
        expect(store.read().crashReporting).toBe(false)
        const result = await store.normalize()
        expect(result.written).toBe(start === 0)
        expect(result.settings.settingsUnavailable).toBeUndefined()
        expect(result.settings.crashReporting).toBe(false)
        expect(result.settings.problemReportingNoticeShown).toBeUndefined()
        if (hasBackup) expect(result.settings).toMatchObject({ largeText: true, uiScale: '125' })
        else expect(result.settings.workspace).toBe(home)
        if (hasBackup && start === 0) expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
        await store.update({ version: 2, reducedMotion: true })
        await store.setOfficialProvider('codex', true)
        expect(store.read()).toMatchObject({ reducedMotion: true, officialProviders: ['codex'], crashReporting: false })
        expect(store.read().problemReportingNoticeShown).toBeUndefined()
        expect(keptFiles(filePath)).toEqual([broken])
      }
    })
  }

  it('repairs only the missing workspace and keeps the original bytes and the older backup', async () => {
    const filePath = temporarySettingsPath()
    const home = path.dirname(filePath)
    const store = new AppSettingsStore(filePath, home)
    const original = Buffer.from(JSON.stringify({
      version: 2, workspaceChosenAt: 1234, theme: 'dark', uiSkin: 'mist', reducedMotion: true,
      checkUpdatesOnStartup: false, crashReporting: false, standingInstructions: '请用中文回答',
    }, null, 4) + '\r\n')
    const backup = JSON.stringify(settings({ largeText: true, problemReportingNoticeShown: true }))
    fs.writeFileSync(filePath, original)
    fs.writeFileSync(filePath + '.bak', backup)

    const expected = settings({
      workspace: home, theme: 'dark', reducedMotion: true, checkUpdatesOnStartup: false,
      crashReporting: false, standingInstructions: '请用中文回答',
    })
    expect(readAppSettings(filePath, home)).toEqual(expected)
    expect(fs.readFileSync(filePath)).toEqual(original)
    expect(await store.normalize()).toEqual({ written: true, settings: expected })
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    expect(keptFiles(filePath)).toEqual([original])
    await store.update({ version: 2, closeBehavior: 'quit' })
    const restarted = new AppSettingsStore(filePath, home)
    expect(restarted.read()).toEqual({ ...expected, closeBehavior: 'quit' })
    expect((await restarted.normalize()).written).toBe(false)
    expect(keptFiles(filePath)).toEqual([original])
  })

  it('recovers a missing workspace on a direct save without inheriting reporting consent', async () => {
    const filePath = temporarySettingsPath()
    const home = path.dirname(filePath)
    const original = Buffer.from('{"version":2,"largeText":true,"problemReportingNoticeShown":true}')
    fs.writeFileSync(filePath, original)
    const store = new AppSettingsStore(filePath, home)
    expect(store.read()).toMatchObject({ workspace: home, largeText: true, crashReporting: false })
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    expect(fs.readFileSync(filePath)).toEqual(original)
    await store.update({ version: 2, reducedMotion: true })
    expect(store.read()).toEqual(settings({ workspace: home, largeText: true, reducedMotion: true, crashReporting: false }))
    expect(keptFiles(filePath)).toEqual([original])
  })

  it('migrates a legacy record without a workspace on the first save before startup normalization', async () => {
    const filePath = temporarySettingsPath()
    const home = path.dirname(filePath)
    const original = Buffer.from('{"version":1,"scanOnStartup":true}')
    fs.writeFileSync(filePath, original)
    const store = new AppSettingsStore(filePath, home)
    await store.update({ version: 2, reducedMotion: true })
    expect(store.read()).toEqual(settings({ workspace: home, runDiagnosticsOnStartup: true, reducedMotion: true, crashReporting: false }))
    expect(keptFiles(filePath)).toEqual([original])
  })

  it.each(['update', 'write', 'switch'] as const)('can recover on the first %s without a startup pass', async action => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const broken = Buffer.from([0xff, 0xef, 0, 0x7b])
    fs.writeFileSync(filePath, broken)
    fs.writeFileSync(filePath + '.bak', JSON.stringify(settings({ uiScale: '110', problemReportingNoticeShown: true })))
    if (action === 'write') await store.write(settings({ largeText: true, problemReportingNoticeShown: true }))
    else if (action === 'switch') await store.setOfficialProvider('claude', true)
    else await store.update({ version: 2, largeText: true })
    const saved = store.read()
    expect(saved).toMatchObject({ uiScale: '110', crashReporting: false })
    expect(saved.problemReportingNoticeShown).toBeUndefined()
    expect(saved.settingsUnavailable).toBeUndefined()
    if (action === 'switch') expect(saved.officialProviders).toEqual(['claude'])
    else expect(saved.largeText).toBe(true)
    expect(keptFiles(filePath)).toEqual([broken])
  })

  it('keeps both damaged files before a later save can rotate the backup', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    fs.writeFileSync(filePath, '{')
    fs.writeFileSync(filePath + '.bak', '[bad')
    await store.normalize()
    await store.update({ version: 2, reducedMotion: true })
    expect(store.read()).toMatchObject({ reducedMotion: true, crashReporting: false })
    expect(keptFiles(filePath).map(bytes => bytes.toString()).sort()).toEqual(['[bad', '{'])
  })

  it('reuses the same durable copies after failed replacements of a damaged primary and backup', async () => {
    const filePath = temporarySettingsPath()
    const primary = Buffer.from([0xff, 0, 0x7b])
    const backup = Buffer.alloc(0)
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', backup)
    await failAfterPreserving(filePath)
    const copies = keptPaths(filePath)
    expect(copies).toHaveLength(2)
    await failAfterPreserving(filePath)
    expect(fs.readFileSync(filePath)).toEqual(primary)
    expect(fs.readFileSync(filePath + '.bak')).toEqual(backup)
    expect(keptPaths(filePath)).toEqual(copies)
    expect((await new AppSettingsStore(filePath).normalize()).written).toBe(true)
    expect(keptPaths(filePath)).toEqual(copies)
    expect(keptFiles(filePath)).toEqual(expect.arrayContaining([primary, backup]))
  })

  it.each([true, false])('rejects byte differences hidden by decoding and reuses the fallback (first copy kept: %s)', async keepFirst => {
    const filePath = temporarySettingsPath()
    const original = Buffer.from([0xff, 0x7b])
    const changed = Buffer.from([0xfe, 0x7b])
    fs.writeFileSync(filePath, original)
    await failAfterPreserving(filePath)
    const [first] = keptPaths(filePath)
    fs.writeFileSync(first, changed)
    await failAfterPreserving(filePath)
    const copies = keptPaths(filePath)
    expect(copies).toHaveLength(2)
    expect(fs.readFileSync(first)).toEqual(changed)
    if (!keepFirst) fs.unlinkSync(first)
    await new AppSettingsStore(filePath).normalize()
    expect(keptPaths(filePath)).toEqual(copies.filter(copy => keepFirst || copy !== first))
    if (keepFirst) expect(fs.readFileSync(first)).toEqual(changed)
    expect(keptFiles(filePath)).toContainEqual(original)
  })

  it('keeps the original if the matching copy cannot be flushed again', async () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, '{')
    await failAfterPreserving(filePath)
    const [copy] = keptPaths(filePath)
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (String(args[0]) === copy) vi.spyOn(handle, 'sync').mockRejectedValue(new Error('flush failed'))
      return handle
    })
    await expect(new AppSettingsStore(filePath).normalize()).rejects.toThrow('flush failed')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    expect(keptPaths(filePath)).toEqual([copy])
  })

  it('never overwrites conflicting copies or the original when neither candidate can be used', async () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, '{')
    await failAfterPreserving(filePath)
    const [first] = keptPaths(filePath)
    fs.writeFileSync(first, 'one')
    await failAfterPreserving(filePath)
    const [second] = keptPaths(filePath).filter(copy => copy !== first)
    fs.writeFileSync(second, 'two')
    await expect(new AppSettingsStore(filePath).normalize()).rejects.toThrow('原文件已保留')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    expect(keptFiles(filePath).map(bytes => bytes.toString()).sort()).toEqual(['one', 'two'])
  })

  it('rejects a linked copy on retry and rechecks a reused copy immediately before replacing', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    fs.writeFileSync(filePath, '{')
    await failAfterPreserving(filePath)
    const [copy] = keptPaths(filePath)
    const link = filePath + '.link'
    fs.linkSync(copy, link)
    await expect(store.normalize()).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    expect(fs.readFileSync(link, 'utf8')).toBe('{')
    fs.unlinkSync(link)
    await expect(store.update({ version: 2, largeText: true }, {
      beforeReplace: () => { fs.writeFileSync(copy, 'changed') },
    })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    expect(keptPaths(filePath)).toEqual([copy])
  })

  it.each([true, false])('keeps an explicit reporting switch to %s during recovery but requires a fresh problem notice', async enabled => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const batch = '7b28b724-39c9-4ef9-8c2d-42aeb55ad090'
    const old = settings({ crashReporting: !enabled, problemReportingNoticeShown: true, largeText: true })
    fs.writeFileSync(filePath, JSON.stringify(old))
    fs.writeFileSync(filePath + '.bak', JSON.stringify({ ...old, problemReportingBatch: batch }))
    expect(store.read().crashReporting !== false).toBe(!enabled)
    fs.writeFileSync(filePath, '{')
    const saved = await store.update({ version: 2, crashReporting: enabled })
    expect(saved.crashReporting !== false).toBe(enabled)
    expect(saved.problemReportingNoticeShown).toBeUndefined()
    expect(saved.largeText).toBe(true)
    expect(readProblemReportingBatch(filePath, batch)).toBeNull()
    await store.update({ version: 2, trayHintShown: true })
    expect(store.read().crashReporting !== false).toBe(enabled)
    expect(readProblemReportingBatch(filePath, batch)).toBeNull()
    await store.update({ version: 2, problemReportingNoticeShown: true })
    expect(readProblemReportingBatch(filePath, batch)).toBe(enabled ? batch : null)
  })

  it('prefers BOM-prefixed settings to an older backup and preserves literal replacement characters', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const preferences = { uiScale: '125', standingInstructions: '保留\uFFFD和\uFEFF原文' } as const
    fs.writeFileSync(filePath, '\uFEFF' + JSON.stringify(settings(preferences)))
    fs.writeFileSync(filePath + '.bak', JSON.stringify(settings({ uiScale: '110' })))
    expect(store.read()).toMatchObject(preferences)
    await store.normalize()
    await store.update({ version: 2, reducedMotion: true })
    expect(new AppSettingsStore(filePath).read()).toMatchObject({ ...preferences, reducedMotion: true })
    expect(keptFiles(filePath)).toEqual([])
  })

  it.each([
    [{ version: 1, workspace: 'D:\\Legacy', scanOnStartup: true }, { workspace: 'D:\\Legacy', runDiagnosticsOnStartup: true }],
    [settings({ uiScale: '125', problemReportingNoticeShown: true }), { uiScale: '125' }],
  ] as const)('recovers a BOM-prefixed backup without restoring consent (case %#)', async (backup, expected) => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const original = Buffer.from('\uFEFF' + JSON.stringify(backup))
    fs.writeFileSync(filePath, '{')
    fs.writeFileSync(filePath + '.bak', original)
    const result = await store.normalize()
    expect(result.settings).toMatchObject({ ...expected, version: 2, crashReporting: false })
    expect(result.settings.problemReportingNoticeShown).toBeUndefined()
    expect(fs.readFileSync(filePath + '.bak')).toEqual(original)
    await store.setOfficialProvider('codex', true)
    expect(new AppSettingsStore(filePath).read()).toMatchObject({ ...expected, officialProviders: ['codex'] })
    expect(keptFiles(filePath)).toEqual([Buffer.from('{')])
  })

  function invalidUtf8Settings(version = 2, invalidByte = 0xff): Buffer {
    const source = settings({ standingInstructions: 'beforeXafter', problemReportingNoticeShown: true })
    const bytes = Buffer.from(JSON.stringify({ ...source, version }))
    bytes[bytes.indexOf('Xafter')] = invalidByte
    return bytes
  }

  it('keeps a recognizable newer version even if a string contains invalid UTF-8', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 3, max: 99 }), fc.integer({ min: 0x80, max: 0xbf }), async (version, byte) => {
      const filePath = temporarySettingsPath()
      const store = new AppSettingsStore(filePath)
      const newer = invalidUtf8Settings(version, byte)
      const backup = Buffer.concat([Buffer.from('\uFEFF'), newer])
      fs.writeFileSync(filePath, newer)
      await expect(store.setOfficialProvider('codex', true)).rejects.toThrow()
      expect(fs.readFileSync(filePath)).toEqual(newer)
      fs.writeFileSync(filePath, '{')
      fs.writeFileSync(filePath + '.bak', backup)
      expect((await store.normalize()).written).toBe(false)
      expect(fs.readFileSync(filePath + '.bak')).toEqual(backup)
      expect(keptFiles(filePath)).toEqual([])
    }), { numRuns: 12 })
  })

  it('does not rotate a newer BOM-prefixed backup even when the primary is readable', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = JSON.stringify(settings({ uiScale: '110' }))
    const backup = '\uFEFF{"version":3}'
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', backup)
    expect((await store.normalize()).written).toBe(false)
    await expect(store.update({ version: 2, reducedMotion: true })).rejects.toThrow()
    await expect(store.write(settings())).rejects.toThrow()
    await expect(store.setOfficialProvider('codex', true)).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(primary)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    expect(keptFiles(filePath)).toEqual([])
  })

  it('keeps a newer backup that arrives while preparing to rotate the primary', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = JSON.stringify(settings({ uiScale: '125' }))
    const newer = '\uFEFF{"version":3}'
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', JSON.stringify(settings()))
    const copyFile = fs.promises.copyFile.bind(fs.promises)
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
      await copyFile(...args)
      fs.writeFileSync(filePath + '.bak', newer)
    })
    await expect(store.update({ version: 2, reducedMotion: true })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(primary)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(newer)
  })

  it('preserves both originals when a damaged backup would still parse with lossy UTF-8 decoding', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = Buffer.from('{')
    const backup = invalidUtf8Settings()
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', backup)
    await store.normalize()
    await store.update({ version: 2, reducedMotion: true })
    await store.setOfficialProvider('codex', true)
    const reopened = new AppSettingsStore(filePath)
    await reopened.normalize()
    const originals = keptFiles(filePath)
    expect(originals).toHaveLength(2)
    expect(originals).toEqual(expect.arrayContaining([primary, backup]))
    expect(reopened.read()).toMatchObject({ reducedMotion: true, officialProviders: ['codex'], crashReporting: false })
    expect(reopened.read().standingInstructions).toBeUndefined()
  })

  it('rejects a lossy primary for preferences and reporting before a direct save', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = invalidUtf8Settings()
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', JSON.stringify(settings({ standingInstructions: 'valid\uFFFD' })))
    expect(readProblemReportingBatch(filePath, '7b28b724-39c9-4ef9-8c2d-42aeb55ad090')).toBeNull()
    expect(store.read()).toMatchObject({ standingInstructions: 'valid\uFFFD', crashReporting: false })
    await store.update({ version: 2, reducedMotion: true })
    expect(store.read()).toMatchObject({ standingInstructions: 'valid\uFFFD', reducedMotion: true, crashReporting: false })
    expect(store.read().problemReportingNoticeShown).toBeUndefined()
    expect(keptFiles(filePath)).toEqual([primary])
  })

  it('keeps the exact truncated preferences and does not inherit consent on concurrent saves', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 48 }), async (tail) => {
      const filePath = temporarySettingsPath()
      const store = new AppSettingsStore(filePath)
      const broken = '{"version":2,"workspace":' + JSON.stringify(tail)
      fs.writeFileSync(filePath, broken)
      await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
      await failAfterPreserving(filePath)
      expect(fs.readFileSync(filePath, 'utf8')).toBe(broken)
      await Promise.all([store.update({ version: 2, largeText: true, crashReporting: true }), store.setOfficialProvider('codex', true)])
      expect(keptFiles(filePath)).toEqual([Buffer.from(broken)])
      expect(store.read()).toMatchObject({ largeText: true, officialProviders: ['codex'], crashReporting: false })
      expect(store.read().problemReportingNoticeShown).toBeUndefined()
    }), { numRuns: 12 })
  })

  it('does not replace a damaged primary if preserving it fails, and retries from the latest backup', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    fs.writeFileSync(filePath, '{')
    const backup = JSON.stringify(settings({ largeText: true }))
    fs.writeFileSync(filePath + '.bak', backup)
    const open = fs.promises.open.bind(fs.promises)
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).includes('settings.json.corrupt-')) throw new Error('disk full')
      return open(...args)
    })
    await expect(store.normalize()).rejects.toThrow('disk full')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    spy.mockRestore()
    fs.writeFileSync(filePath + '.bak', JSON.stringify({ version: 1, workspace: 'D:\\Restored', scanOnStartup: true }))
    await Promise.all([store.update({ version: 2, uiScale: '110' }), store.setOfficialProvider('claude', true)])
    expect(store.read()).toMatchObject({
      version: 2, workspace: 'D:\\Restored', runDiagnosticsOnStartup: true, uiScale: '110', officialProviders: ['claude'], crashReporting: false,
    })
    expect(keptFiles(filePath)).toEqual([Buffer.from('{')])
  })

  it('keeps a recoverable backup when the first read is temporarily blocked', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    fs.writeFileSync(filePath, '')
    const backup = JSON.stringify(settings({ largeText: true }))
    fs.writeFileSync(filePath + '.bak', backup)
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('busy') })
    expect((await store.normalize()).written).toBe(false)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('')
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    expect(keptFiles(filePath)).toHaveLength(0)
    expect(await store.normalize()).toMatchObject({ written: true, settings: { largeText: true, crashReporting: false } })
  })

  it.each(['primary', 'backup'] as const)('aborts recovery when the %s changes before replacement', async changed => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const backup = JSON.stringify(settings({ largeText: true }))
    fs.writeFileSync(filePath, '{')
    fs.writeFileSync(filePath + '.bak', backup)
    const newer = '{"version":3}'
    const beforeReplace = vi.fn(() => fs.writeFileSync(changed === 'primary' ? filePath : filePath + '.bak', newer))
    await expect(store.update({ version: 2, trayHintShown: true }, { beforeReplace })).rejects.toThrow()
    expect(beforeReplace).toHaveBeenCalledOnce()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(changed === 'primary' ? newer : '{')
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(changed === 'backup' ? newer : backup)
  })
})

describe('startup settings normalization', () => {
  it('rebuilds a missing primary once from the intact backup without restoring reporting consent', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const preferences = settings({ workspace: 'D:\\Restored', uiScale: '110', officialProviders: ['claude'] })
    const backup = JSON.stringify({ ...preferences, problemReportingNoticeShown: true, problemReportingBatch: '7b28b724-39c9-4ef9-8c2d-42aeb55ad090' })
    fs.writeFileSync(filePath + '.bak', backup)
    const recovered = { ...preferences, crashReporting: false }
    expect(store.read()).toEqual({ ...recovered, settingsUnavailable: true })
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    expect(fs.existsSync(filePath)).toBe(false)
    expect(await store.normalize()).toEqual({ written: true, settings: recovered })
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual(recovered)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    expect(fs.readdirSync(path.dirname(filePath)).sort()).toEqual(['settings.json', 'settings.json.bak'])
    const restarted = new AppSettingsStore(filePath)
    expect(await restarted.normalize()).toEqual({ written: false, settings: recovered })
    await restarted.update({ version: 2, reducedMotion: true })
    expect(restarted.read()).toEqual({ ...recovered, reducedMotion: true })
  })

  it.each(['normalize', 'setOfficialProvider'] as const)('preserves the private transfer index on %s with only a valid backup', async operation => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const transferIndex = { archives: { ['a'.repeat(64)]: 'b'.repeat(64) }, themeBatch: '7b28b724-39c9-4ef9-8c2d-42aeb55ad090' }
    const backup = JSON.stringify({ ...settings({ problemReportingNoticeShown: true }), transferIndex })
    fs.writeFileSync(filePath + '.bak', backup)
    if (operation === 'normalize') await store.normalize()
    else await store.setOfficialProvider('codex', true)
    expect(readTransferIndex(filePath)).toEqual(transferIndex)
    expect(store.read()).not.toHaveProperty('transferIndex')
    expect(store.read()).not.toHaveProperty('problemReportingNoticeShown')
    expect(store.read().crashReporting).toBe(false)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
  })

  it('can merge a first save into a legacy backup when the primary is missing', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 48 }), async suffix => {
      const filePath = temporarySettingsPath()
      const store = new AppSettingsStore(filePath)
      const workspace = 'D:\\Restored' + suffix
      const backup = JSON.stringify({ version: 1, workspace, scanOnStartup: true })
      fs.writeFileSync(filePath + '.bak', backup)
      await store.update({ version: 2, reducedMotion: true, crashReporting: true })
      expect(store.read()).toEqual(settings({ workspace, runDiagnosticsOnStartup: true, reducedMotion: true, crashReporting: false }))
      expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    }), { numRuns: 12 })
  })

  it.each(['primary', 'backup'] as const)('abandons a missing-primary recovery if the %s changes before replacement', async changed => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const backup = JSON.stringify(settings({ largeText: true }))
    fs.writeFileSync(filePath + '.bak', backup)
    const newer = JSON.stringify(settings({ theme: 'dark' }))
    const beforeReplace = vi.fn(() => fs.writeFileSync(changed === 'primary' ? filePath : filePath + '.bak', newer))
    await expect(store.setOfficialProvider('codex', true, { beforeReplace })).rejects.toThrow()
    expect(beforeReplace).toHaveBeenCalledOnce()
    if (changed === 'primary') expect(fs.readFileSync(filePath, 'utf8')).toBe(newer)
    else expect(fs.existsSync(filePath)).toBe(false)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(changed === 'backup' ? newer : backup)
  })

  it('refuses to recreate a missing primary from a hard-linked backup', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const original = path.join(path.dirname(filePath), 'other.json')
    const content = JSON.stringify(settings({ largeText: true }))
    fs.writeFileSync(original, content)
    fs.linkSync(original, filePath + '.bak')
    expect((await store.normalize()).written).toBe(false)
    expect(store.read().largeText).toBeUndefined()
    await expect(store.update({ version: 2, theme: 'dark' })).rejects.toThrow()
    expect(fs.existsSync(filePath)).toBe(false)
    expect(fs.readFileSync(original, 'utf8')).toBe(content)
    expect(fs.statSync(original).nlink).toBe(2)
  })

  it.each([
    ['a newer BOM-prefixed primary and an old backup', '\uFEFF{"version":3}', JSON.stringify(settings({ uiScale: '110' }))],
    ['a broken primary and a newer BOM-prefixed backup', '{', '\uFEFF{"version":3}'],
    ['incomplete JSON with a newer backup', '{"version":2,"crashReporting":f', '{"version":3}'],
    ['empty primary with an unsupported backup', '', '{"version":0}'],
    ['a newer primary', JSON.stringify({ ...settings({ largeText: true, uiScale: '110' }), version: 3 }), undefined],
    ['a newer primary and an old backup', '{"version":3}', JSON.stringify(settings())],
    ['a newer format without a workspace', '{"version":3, "reducedMotion":true, "future":[1]}\r\n', undefined],
    ['conflicting versions without a workspace', '{"version":3,"version":2}', undefined],
    ['a missing workspace with a newer backup', '{"version":2,"largeText":true}', '{"version":3}'],
    ['an explicitly invalid workspace', '{"version":2,"workspace":null}', undefined],
    ['an unknown format and an old backup', '{}', JSON.stringify(settings({ problemReportingNoticeShown: true }))],
    ['an unreadable backup alone', undefined, '{'],
    ['a newer backup alone', undefined, '{"version":3}'],
    ['an old backup alone when primary access is denied', undefined, JSON.stringify(settings()), 'EACCES'],
  ])('keeps %s untouched at startup and when recording a notice', async (_name, primary, backup, errorCode?: string) => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    if (primary !== undefined) fs.writeFileSync(filePath, primary)
    if (backup !== undefined) fs.writeFileSync(filePath + '.bak', backup)
    if (errorCode) {
      const lstatSync = fs.lstatSync
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(target) === filePath) throw Object.assign(new Error('access denied'), { code: errorCode })
        return lstatSync(target, options)
      }) as typeof fs.lstatSync)
    }
    const snapshot = () => fs.readdirSync(path.dirname(filePath)).map((name) => [name, fs.readFileSync(path.join(path.dirname(filePath), name), 'utf8')])
    const before = snapshot()
    expect((await store.normalize()).written).toBe(false)
    expect(store.read().crashReporting).toBe(false)
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    await expect(store.update({ version: 2, windowState: null })).rejects.toThrow()
    await expect(store.write(settings())).rejects.toThrow()
    await expect(store.setOfficialProvider('codex', true)).rejects.toThrow()
    expect(snapshot()).toEqual(before)
  })

  it('never overwrites a newer format and resumes after the primary is repaired', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 48 }), async (tail) => {
      const broken = JSON.stringify({ version: 3, workspace: tail })
      fs.writeFileSync(filePath, broken)
      await expect(store.update({ version: 2, largeText: true })).rejects.toThrow()
      await expect(store.write(settings())).rejects.toThrow()
      expect(fs.readFileSync(filePath, 'utf8')).toBe(broken)
      expect(fs.existsSync(filePath + '.bak')).toBe(false)
    }), { numRuns: 12 })
    fs.writeFileSync(filePath, JSON.stringify(settings({ largeText: true })))
    expect(store.read().crashReporting).toBeUndefined()
    await store.update({ version: 2, problemReportingNoticeShown: true })
    expect(store.read()).toEqual(settings({ largeText: true, problemReportingNoticeShown: true }))
  })

  it('refuses to restore a stale backup on a temporary primary read failure', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = JSON.stringify(settings({ crashReporting: false, largeText: true }))
    const backup = JSON.stringify(settings())
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', backup)
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('busy') })
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(primary)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
  })

  it('does not let automatic text size or tray updates restore an old reporting choice', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const backup = JSON.stringify(settings({ problemReportingNoticeShown: true }))
    fs.writeFileSync(filePath, '{')
    fs.writeFileSync(filePath + '.bak', backup)
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
    await store.update({ version: 2, largeText: true })
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
    await store.update({ version: 2, trayHintShown: true })
    expect(store.read()).toMatchObject({ largeText: true, trayHintShown: true, crashReporting: false })
    expect(store.read().problemReportingNoticeShown).toBeUndefined()
  })

  it('keeps both files when the primary cannot be verified for backup during a notice write', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    const primary = JSON.stringify(settings({ crashReporting: false }))
    const backup = JSON.stringify(settings())
    fs.writeFileSync(filePath, primary)
    fs.writeFileSync(filePath + '.bak', backup)
    const originalWrite = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await originalWrite(...args)
      vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('busy') })
      return handle
    })
    await expect(store.update({ version: 2, problemReportingNoticeShown: true })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(primary)
    expect(fs.readFileSync(filePath + '.bak', 'utf8')).toBe(backup)
  })

  it('does not acknowledge the notice over a changed privacy decision during replacement', async () => {
    const filePath = temporarySettingsPath()
    const store = new AppSettingsStore(filePath)
    await store.write(settings())
    const changed = JSON.stringify(settings({ crashReporting: false }))
    await expect(store.update({ version: 2, problemReportingNoticeShown: true }, {
      beforeReplace: () => { fs.writeFileSync(filePath, changed) },
    })).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(changed)
  })

  it('writes once when the file is missing and leaves an already-normalized file untouched', async () => {
    const filePath = temporarySettingsPath()
    const first = await normalizeAppSettings(filePath, 'D:\\Workspace')
    expect(first.written).toBe(true)
    expect(first.settings.workspace).toBe('D:\\Workspace')
    const before = fs.statSync(filePath).mtimeMs
    const content = fs.readFileSync(filePath, 'utf8')

    const second = await normalizeAppSettings(filePath, 'D:\\Workspace')
    expect(second.written).toBe(false)
    expect(second.settings).toEqual(first.settings)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(content)
    expect(fs.statSync(filePath).mtimeMs).toBe(before)
    expect(fs.existsSync(`${filePath}.bak`)).toBe(false)
  })

  it('rewrites a legacy file into the current shape', async () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, workspace: 'D:\\Legacy', theme: 'light', scanOnStartup: true }), 'utf8')
    const result = await normalizeAppSettings(filePath)
    expect(result.written).toBe(true)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toMatchObject({ version: 2, workspace: 'D:\\Legacy' })
    expect((await normalizeAppSettings(filePath)).written).toBe(false)
  })
})

describe('unchanged settings updates (0.2.24 性能深查 R4)', () => {
  const windowState = { bounds: { x: 120, y: 80, width: 1280, height: 820 }, maximized: false }

  // 开机界面把当前深浅色发一遍、关窗存一遍窗口位置，多数时候什么都没变。
  it('leaves the file, its backup and the replace hook alone when an update changes nothing on disk', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ theme: 'dark', windowState }))
    const content = fs.readFileSync(filePath, 'utf8')
    const before = fs.statSync(filePath)
    let hookCalls = 0
    const hooks = { beforeReplace: () => { hookCalls += 1 } }

    const unchanged = await updateAppSettings(filePath, { version: 2, theme: 'dark' }, hooks)
    await updateAppSettings(filePath, { version: 2, windowState }, hooks)

    expect(unchanged).toEqual(settings({ theme: 'dark', windowState }))
    expect(hookCalls).toBe(0)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(content)
    expect(fs.statSync(filePath).ino).toBe(before.ino)
    expect(fs.statSync(filePath).mtimeMs).toBe(before.mtimeMs)
    expect(fs.existsSync(`${filePath}.bak`)).toBe(false)

    await updateAppSettings(filePath, { version: 2, theme: 'light' }, hooks)
    expect(hookCalls).toBe(1)
    expect(readAppSettings(filePath).theme).toBe('light')
    expect(readAppSettings(`${filePath}.bak`).theme).toBe('dark')
  })

  // C 盘满、杀毒锁住文件：没变的那次不碰盘，也就不会因为写不进去而失败。
  it('does not fail an unchanged update when the settings file could not be replaced', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ theme: 'dark' }))
    const locked = { beforeReplace: () => { throw new Error('disk full') } }

    await expect(updateAppSettings(filePath, { version: 2, theme: 'dark' }, locked)).resolves.toMatchObject({ theme: 'dark' })
    await expect(updateAppSettings(filePath, { version: 2, theme: 'light' }, locked)).rejects.toThrow('disk full')
    expect(readAppSettings(filePath).theme).toBe('dark')
  })

  it('still rewrites a primary it cannot parse even when the backup already holds the same record', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ theme: 'dark' }))
    await writeAppSettings(filePath, settings({ theme: 'light' }))
    fs.writeFileSync(filePath, '{ broken', 'utf8')

    const merged = await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    expect(merged.theme).toBe('dark')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toMatchObject({ theme: 'dark' })
  })
})

describe('settings write notifications (0.2.24 性能深查 R5)', () => {
  it('notifies after the file is replaced, skips unchanged and failed writes, and stops after unsubscribing', async () => {
    const filePath = temporarySettingsPath()
    const seen: string[] = []
    const stop = onAppSettingsWritten(filePath, () => { seen.push(readAppSettings(filePath).theme) })

    await writeAppSettings(filePath, settings({ theme: 'dark' }))
    await updateAppSettings(filePath, { version: 2, theme: 'dark' })
    await expect(updateAppSettings(filePath, { version: 2, theme: 'light' }, {
      beforeReplace: () => { throw new Error('disk full') },
    })).rejects.toThrow('disk full')
    await setOfficialProvider(filePath, 'codex', true)
    expect(seen).toEqual(['dark', 'dark'])

    stop()
    await updateAppSettings(filePath, { version: 2, theme: 'light' })
    expect(seen).toEqual(['dark', 'dark'])
  })

  it('keeps a completed write successful when a listener throws, and still tells the other listeners', async () => {
    const filePath = temporarySettingsPath()
    const other = vi.fn()
    const stopBroken = onAppSettingsWritten(filePath, () => { throw new Error('listener broke') })
    const stopOther = onAppSettingsWritten(path.join(path.dirname(filePath), '.', 'settings.json'), other)
    try {
      await expect(updateAppSettings(filePath, { version: 2, theme: 'dark' })).resolves.toMatchObject({ theme: 'dark' })
      expect(other).toHaveBeenCalledTimes(1)
      expect(readAppSettings(filePath).theme).toBe('dark')
    } finally {
      stopBroken()
      stopOther()
    }
  })
})

describe('settings read cache (0.2.22 性能体检第 8 条)', () => {
  it('serves repeated reads of an unchanged file without reopening it', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify(settings({ theme: 'dark', uiSkin: 'aurora' })), 'utf8')
    const first = readAppSettings(filePath)
    expect(first).toMatchObject({ theme: 'dark', uiSkin: 'aurora' })

    const opened = vi.spyOn(fs, 'openSync')
    const second = readAppSettings(filePath)
    expect(opened).not.toHaveBeenCalled()
    expect(second).toEqual(first)
    // 给出去的是副本：调用方改了拿到的对象，不能改到缓存里。
    expect(second).not.toBe(first)
    second.theme = 'light'
    expect(readAppSettings(filePath).theme).toBe('dark')
  })

  it('reads the file again after it is rewritten in place', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify(settings({ theme: 'dark' })), 'utf8')
    expect(readAppSettings(filePath).theme).toBe('dark')

    fs.writeFileSync(filePath, JSON.stringify(settings({ theme: 'light', largeText: true })), 'utf8')
    expect(readAppSettings(filePath)).toMatchObject({ theme: 'light', largeText: true })
  })

  it('reads again after an atomic rewrite that keeps the same byte length', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ uiSkin: 'mist' }))
    expect(readAppSettings(filePath).uiSkin).toBe('mist')

    // 「mist」和「dawn」一样长：大小和路径都没变，靠换了 inode 认出来。
    await writeAppSettings(filePath, settings({ uiSkin: 'dawn' }))
    expect(readAppSettings(filePath).uiSkin).toBe('dawn')
  })

  it('does not hide a damaged primary behind the cache', async () => {
    const filePath = temporarySettingsPath()
    await writeAppSettings(filePath, settings({ theme: 'dark', uiSkin: 'obsidian' }))
    await writeAppSettings(filePath, settings({ theme: 'light', uiSkin: 'aurora' }))
    expect(readAppSettings(filePath)).toMatchObject({ theme: 'light', uiSkin: 'aurora' })

    fs.writeFileSync(filePath, '{ broken', 'utf8')
    expect(readAppSettings(filePath)).toMatchObject({ theme: 'dark', uiSkin: 'obsidian' })
  })

  // Why this is safe: the cache only ever holds content that passed the full
  // safe read once, and it is keyed on the lstat identity of a plain, singly
  // linked file. Swapping the file for a symbolic link (or any other kind of
  // entry) changes that identity, so the next read goes through the full
  // validation again and rejects the link exactly as it did before the cache.
  it.runIf(process.platform !== 'win32')('stops serving the cache once the file becomes a symbolic link', () => {
    const filePath = temporarySettingsPath()
    fs.writeFileSync(filePath, JSON.stringify(settings({ theme: 'dark' })), 'utf8')
    expect(readAppSettings(filePath, 'D:\\Workspace').theme).toBe('dark')

    fs.renameSync(filePath, `${filePath}.moved`)
    fs.symlinkSync(`${filePath}.moved`, filePath)
    expect(readAppSettings(filePath, 'D:\\Workspace')).toEqual(defaultAppSettings('D:\\Workspace'))
  })
})
