import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { externalClientOfficialDownloadUrls, externalClientProcessIds, type ExternalClientStatus } from './external-client-contract'
import {
  EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION,
  createExternalClientSnapshotCache,
  parseExternalClientSnapshotCache,
  serializeExternalClientSnapshotCache,
} from './external-client-snapshot-cache'
import type { OptionalKeys, RequiredFields, SameShape } from './system-snapshot-cache'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-external-client-cache-'))
  temporaryDirectories.push(directory)
  return directory
}

function client(tool: ExternalClientStatus['tool'], overrides: Partial<ExternalClientStatus> = {}): ExternalClientStatus {
  return {
    tool, installed: true, version: '1.2.3', path: `C:\\Users\\Tester\\AppData\\Local\\${tool}\\${tool}.exe`, installDirectory: `C:\\Users\\Tester\\AppData\\Local\\${tool}`,
    running: false, installSupported: true, launchSupported: true, detectionError: null, installHint: null,
    configured: true, model: 'fixture-model', configurationSource: 'xingmang', configurationError: null,
    ...overrides,
  }
}

function clients(): ExternalClientStatus[] {
  return [
    client('workbuddy', { running: true, installSupported: false, officialDownloadUrl: null }),
    client('claudeDesktop', { configurationReady: true, officialDownloadUrl: externalClientOfficialDownloadUrls.claudeDesktop }),
  ]
}

// 0.2.26 及以前落盘的那一行：OpenCode 下架（2026-12-06）以前每份都有它，没装时带着它官网下载页。
function retiredOpenCodeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...client('opencode', { installed: false, version: null, path: null, installDirectory: null, configured: false, model: null, configurationSource: 'missing' }),
    installSupported: false, officialDownloadUrl: 'https://opencode.ai/desktop', ...overrides }
}

function document(clientsOnDisk: unknown, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION, savedAt: '2026-10-05T10:00:00.000Z', clients: clientsOnDisk, ...overrides })
}

describe('external client snapshot cache', () => {
  it('round-trips the last scan, marks every row with when it was saved and never claims a client is still running', () => {
    const scanned = clients()
    scanned[0].routePending = true
    scanned[0].routeRecheck = true
    scanned[0].keyPending = true
    scanned[1].usesAnotherAccount = true
    scanned[1] = { ...scanned[1], [externalClientProcessIds]: [731692] }
    const content = serializeExternalClientSnapshotCache(scanned, new Date('2026-10-05T10:00:05.000Z'))
    const parsed = parseExternalClientSnapshotCache(content!)

    expect(parsed).toEqual(clients().map((status) => ({ ...status, running: false, cachedAt: '2026-10-05T10:00:05.000Z' })))
    // Only an open client waits to switch routes or keys, and nothing here is known to be open.
    expect(parsed?.[0]).not.toHaveProperty('routePending')
    expect(parsed?.[0]).not.toHaveProperty('routeRecheck')
    expect(parsed?.[0]).not.toHaveProperty('keyPending')
    expect(parsed?.[1]).not.toHaveProperty('usesAnotherAccount')
    expect(content).not.toContain('731692')
    expect(parsed?.[1][externalClientProcessIds]).toBeUndefined()
  })

  // 同命令行工具：开机先摆的上次结果不下「被 CC Switch 接管」的结论，真的检测回来再说。
  it('does not carry a CC Switch takeover into the first paint', () => {
    const scanned = clients()
    scanned[1] = { ...scanned[1], configured: false, configurationReady: true, configurationSource: 'other', ccSwitchProfile: true }
    const parsed = parseExternalClientSnapshotCache(serializeExternalClientSnapshotCache(scanned, new Date('2026-10-05T10:00:05.000Z'))!)
    expect(parsed?.[1]).toMatchObject({ tool: 'claudeDesktop', configurationReady: true, configurationSource: 'other' })
    expect(parsed?.[1]).not.toHaveProperty('ccSwitchProfile')
  })

  it('remembers that Claude Desktop is on its official login so the first paint does not call it unconnected', () => {
    const scanned = clients()
    scanned[1] = { ...scanned[1], configured: false, configurationReady: false, configurationSource: 'other', officialAccount: true }
    const parsed = parseExternalClientSnapshotCache(serializeExternalClientSnapshotCache(scanned, new Date('2026-10-05T10:00:05.000Z'))!)
    expect(parsed?.[1]).toMatchObject({ tool: 'claudeDesktop', officialAccount: true })
    expect(parsed?.[0]).not.toHaveProperty('officialAccount')
    const row: Record<string, unknown> = { ...scanned[1], officialAccount: 'yes' }
    expect(parseExternalClientSnapshotCache(document([scanned[0], row]))).toBeNull()
  })

  it('keeps only a whole scan: one row for each client still managed', () => {
    const [workbuddy, claudeDesktop] = clients()
    expect(serializeExternalClientSnapshotCache([workbuddy], new Date())).toBeNull()
    expect(serializeExternalClientSnapshotCache([workbuddy, workbuddy], new Date())).toBeNull()
    expect(serializeExternalClientSnapshotCache([workbuddy, claudeDesktop, workbuddy], new Date())).toBeNull()
    expect(parseExternalClientSnapshotCache(document([workbuddy]))).toBeNull()
    expect(parseExternalClientSnapshotCache(document([workbuddy, claudeDesktop, claudeDesktop]))).toBeNull()
  })

  it('reads a file saved before OpenCode was retired, leaving its row out instead of throwing the whole scan away', () => {
    const [workbuddy, claudeDesktop] = clients()
    for (const opencode of [retiredOpenCodeRow(), retiredOpenCodeRow({ installed: true, version: '1.19.6', officialDownloadUrl: null }), retiredOpenCodeRow({ officialDownloadUrl: 'https://opencode.ai/download' }), retiredOpenCodeRow({ installed: 'yes' })]) {
      const parsed = parseExternalClientSnapshotCache(document([workbuddy, claudeDesktop, opencode]))
      expect(parsed?.map((status) => status.tool)).toEqual(['workbuddy', 'claudeDesktop'])
    }
    // Dropping the retired row does not make an incomplete or broken rest whole.
    expect(parseExternalClientSnapshotCache(document([workbuddy, retiredOpenCodeRow()]))).toBeNull()
    expect(parseExternalClientSnapshotCache(document([workbuddy, { ...claudeDesktop, installed: 'yes' }, retiredOpenCodeRow()]))).toBeNull()
    // A scan never writes it back.
    expect(serializeExternalClientSnapshotCache([workbuddy, claudeDesktop], new Date())).not.toContain('opencode')
  })

  it('keeps no command output secrets on disk and hands nothing it does not know back to the page', () => {
    const leaked = clients().map((status) => status.tool === 'workbuddy'
      ? { ...status, detectionError: 'Authorization: Bearer sk-live-secret-value failed', extra: 'not a status field' }
      : status)
    const content = serializeExternalClientSnapshotCache(leaked, new Date())!
    expect(content).not.toContain('sk-live-secret-value')
    expect(content).not.toContain('not a status field')

    const smuggled = JSON.parse(content) as { clients: Record<string, unknown>[] }
    smuggled.clients[0].injected = '<img src=x>'
    const parsed = parseExternalClientSnapshotCache(JSON.stringify(smuggled))
    expect(parsed?.[0]).not.toHaveProperty('injected')
  })

  it('ignores a file in another format version or with a broken row, including a download page off the allowlist', () => {
    const rows = clients()
    expect(parseExternalClientSnapshotCache(document(rows, { version: EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION + 1 }))).toBeNull()
    expect(parseExternalClientSnapshotCache(document(rows, { savedAt: 'yesterday' }))).toBeNull()
    expect(parseExternalClientSnapshotCache('{not json')).toBeNull()
    expect(parseExternalClientSnapshotCache(document({ workbuddy: rows[0] }))).toBeNull()
    const broken: Array<[string, unknown]> = [
      ['tool', 'notepad'], ['installed', 'yes'], ['version', 3], ['running', undefined], ['detectionError', 404],
      ['configurationSource', 'elsewhere'], ['configurationReady', 'true'], ['model', ['a']],
      ['officialDownloadUrl', 'https://evil.example/download'],
      // OpenCode 的官网下载页随它下架拿出了白名单：别家那一行拿它冒充不认。
      ['officialDownloadUrl', 'https://opencode.ai/desktop'],
    ]
    for (const [field, value] of broken) {
      const row: Record<string, unknown> = { ...rows[1], [field]: value }
      expect(parseExternalClientSnapshotCache(document([rows[0], row])), `${field}=${String(value)}`).toBeNull()
    }
    // 更新前落盘的 WorkBuddy 那一行带着下线了的下载页：整份照认，那一条交给首页前扔掉；别家拿它冒充不认。
    const retired = parseExternalClientSnapshotCache(document([{ ...rows[0], officialDownloadUrl: 'https://www.workbuddy.ai/' }, rows[1]]))
    expect(retired).not.toBeNull()
    expect(retired?.[0]).not.toHaveProperty('officialDownloadUrl')
    expect(parseExternalClientSnapshotCache(document([rows[0], { ...rows[1], officialDownloadUrl: 'https://www.workbuddy.ai/' }]))).toBeNull()
    // A foreign download page from this process is simply not written down.
    const saved = serializeExternalClientSnapshotCache([{ ...rows[0], officialDownloadUrl: 'https://evil.example/download' }, rows[1]], new Date())
    expect(saved).not.toContain('evil.example')
  })

  it('trips the shape pins when a required client field changes or an optional one is added', () => {
    // 真正的检查发生在 npm run typecheck：带 @ts-expect-error 的几行必须一直编译不过。
    const unchanged: SameShape<RequiredFields<ExternalClientStatus>, RequiredFields<ExternalClientStatus>> = true
    // @ts-expect-error a new required field is exactly what an older file would be missing
    const requiredAdded: SameShape<RequiredFields<ExternalClientStatus & { addedLater: string }>, RequiredFields<ExternalClientStatus>> = true
    // @ts-expect-error a retyped required field no longer matches what older files hold
    const retyped: SameShape<RequiredFields<Omit<ExternalClientStatus, 'installed'> & { installed: string }>, RequiredFields<ExternalClientStatus>> = true
    // @ts-expect-error a new optional field has to be sorted into what is saved first
    const optionalAdded: SameShape<OptionalKeys<ExternalClientStatus & { addedLater?: string }>, OptionalKeys<ExternalClientStatus>> = true
    expect([unchanged, requiredAdded, retyped, optionalAdded]).toEqual([true, true, true, true])
  })

  it('writes atomically to the data directory and reads it back once per process', async () => {
    const directory = tempDirectory()
    const filePath = path.join(directory, 'nested', 'external-client-snapshot.json')
    const writer = createExternalClientSnapshotCache({ filePath, now: () => new Date('2026-10-05T10:00:05.000Z') })
    await writer.save(clients())
    expect(fs.readdirSync(path.dirname(filePath))).toEqual(['external-client-snapshot.json'])
    // A partial list leaves the last whole one in place.
    await writer.save(clients().slice(0, 1))
    const reader = createExternalClientSnapshotCache({ filePath })
    const first = reader.load()
    expect(reader.load()).toBe(first)
    const loaded = await first
    expect(loaded?.map((status) => [status.tool, status.cachedAt])).toEqual([
      ['workbuddy', '2026-10-05T10:00:05.000Z'], ['claudeDesktop', '2026-10-05T10:00:05.000Z'],
    ])
  })

  it('answers null with a warning instead of throwing when the file cannot be trusted', async () => {
    const directory = tempDirectory()
    const filePath = path.join(directory, 'external-client-snapshot.json')
    const warnings: string[] = []
    fs.writeFileSync(path.join(directory, 'elsewhere.json'), serializeExternalClientSnapshotCache(clients(), new Date())!)
    fs.linkSync(path.join(directory, 'elsewhere.json'), filePath)
    const cache = createExternalClientSnapshotCache({ filePath, onWarning: (code) => warnings.push(code) })
    await expect(cache.load()).resolves.toBeNull()
    expect(warnings).toEqual(['external-client-cache-read-failed'])
  })

  it('answers null when there is no file yet', async () => {
    const cache = createExternalClientSnapshotCache({ filePath: path.join(tempDirectory(), 'external-client-snapshot.json') })
    await expect(cache.load()).resolves.toBeNull()
  })
})
