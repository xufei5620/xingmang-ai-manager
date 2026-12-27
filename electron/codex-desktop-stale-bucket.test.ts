import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { setPageNamesUi } from './ui-page-names'
import { addCodexDesktopPackage } from './codex-desktop-appx'
import { createCodexDesktopService } from './codex-desktop-service'
import { desktopBucketIndexUrl, desktopPackageBucketOrigin } from './desktop-package-bucket'
import { InstallationQueue } from './installation-queue'

// Keep the real install queue, downloads, checks and post-install probe. No Windows
// command runs, including on a Windows host. Only the last step can mark a package installed.
vi.mock('./codex-desktop-appx', () => ({ addCodexDesktopPackage: vi.fn() }))
vi.mock('./windows-elevation', async original => ({
  ...await original<typeof import('./windows-elevation')>(),
  resolveWindowsPowerShellExecutable: () => 'mock-probe',
}))
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (command: string, argv: string[], _options: unknown, callback: (error: null, value: { stdout: string }) => void) => {
    if (command !== 'mock-probe') throw new Error('unexpected process')
    callback(null, { stdout: JSON.stringify(probe(argv.at(-1) ?? '')) })
  },
}))

const probe = vi.fn<(script: string) => unknown>()
const roots: string[] = []
const architecture = process.arch === 'arm64' ? 'arm64' : 'x64'
const version = '26.1215.2850.0'
const latest = '26.1218.6710.0'
const etag = '"old-msix"'
const official = `https://persistent.oaistatic.com/codex-app-prod/ChatGPT-${architecture}.msix`
const key = `chatgpt/windows-${architecture}/${version}/ChatGPT-${architecture}.msix`
const bytes = Buffer.alloc(10 * 1024 * 1024, 0x43)
const digest = createHash('sha256').update(bytes).digest('hex')

afterEach(() => {
  vi.clearAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

function firstInstall(head: () => Promise<Response>, officialVersion = version, processes: unknown[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stale-'))
  roots.push(root)
  const steps: string[] = []
  let downloaded = ''
  let installed = ''
  const absent = { packages: [], source: null, confirmedAbsent: true, error: null }
  probe.mockImplementation(script => {
    if (script.includes('Get-StartApps')) {
      return { startApps: [], startAppsError: null, processes, processesError: null, package: absent, packageError: null }
    }
    if (script.includes('AppxSignature.p7x')) {
      steps.push('verify ' + downloaded)
      return { name: 'OpenAI.Codex', version: downloaded, architecture, publisher: 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B', hasSignature: true }
    }
    if (!script.includes('Get-AppxPackage')) throw new Error('unexpected probe')
    if (!installed) return absent
    const fullName = `OpenAI.Codex_${installed}_${architecture}__abc`
    return { source: 'current-user', packages: [{
      Name: 'OpenAI.Codex', Version: installed, PackageFullName: fullName,
      PackageFamilyName: 'OpenAI.Codex_abc', InstallLocation: `C:\\WindowsApps\\${fullName}`,
    }] }
  })
  vi.mocked(addCodexDesktopPackage).mockImplementation(async () => {
    installed = downloaded
    steps.push('install ' + installed)
  })
  const windows = { schemaVersion: 1, packageIdentity: 'OpenAI.Codex', storeProductId: '9PLM9XGG6VKS' }
  const unused = () => { throw new Error('unexpected dependency') }
  const service = createCodexDesktopService({
    platform: 'win32', installationQueue: new InstallationQueue(), bucketDownloads: {},
    createInstallTemporaryDirectory: async () => fs.mkdtempSync(path.join(root, 'msix-')),
    inspectStoreAvailability: async () => true, resolveStoreInstaller: async () => ({ executable: 'C:\\mock\\winget.exe', reason: null }),
    executeCommand: async () => { steps.push('Store failed'); throw new Error('Store offline') },
    store: new AppSettingsStore(path.join(root, 'settings.json'), root),
    detectMacosCodexApp: unused, inspectNativeProviderConfig: unused, spawnDetached: unused, codexEnv: {},
    downloadFetch: async (input, init) => {
      const url = String(input)
      if (url === desktopBucketIndexUrl(`codex-windows-${architecture}`)) {
        return Response.json({
          schemaVersion: 1, product: 'chatgpt', windows: { ...windows, buildVersion: version },
          platforms: { [`windows-${architecture}`]: {
            platform: 'windows', architecture, format: 'msix', packageVersion: version, checkedAt: '2026-12-18T08:00:00Z',
            source: { url: official, etag, bytes: bytes.length },
            artifact: { key, url: `${desktopPackageBucketOrigin}/${key}`, bytes: bytes.length, sha256: digest,
              contentType: 'application/vnd.ms-appx', verification: 'windows-authenticode', cosEtag: '"different"' },
          } },
        }, { headers: { Date: 'Wed, 23 Dec 2026 08:00:00 GMT' } })
      }
      if (url === 'https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json') {
        return Response.json({ ...windows, buildVersion: latest })
      }
      if (url === official && init?.method === 'HEAD') {
        steps.push('HEAD official')
        return head()
      }
      if (url !== official && url !== `${desktopPackageBucketOrigin}/${key}`) throw new Error('unexpected request')
      downloaded = url === official ? officialVersion : version
      steps.push(url === official ? 'GET official' : 'GET bucket')
      return new Response(bytes, { headers: { 'Content-Length': String(bytes.length), 'Content-Type': 'application/vnd.ms-appx' } })
    },
  })
  const messages: string[] = []
  const target = {
    isDestroyed: () => false,
    send(_channel: string, event: unknown) {
      if (event && typeof event === 'object' && 'message' in event) messages.push(String(event.message))
    },
  }
  return { steps, messages, install: () => service.installCodexDesktop(target) }
}

describe('Windows Codex install when the bucket index has expired', () => {
  it('names the workbench retry button when the installed version is unreadable', async () => {
    setPageNamesUi('1.0')
    try {
      const head = vi.fn<() => Promise<Response>>()
      const f = firstInstall(head, version, [{
        ProcessId: 4242, ParentProcessId: 1, Name: 'ChatGPT.exe',
        ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.721.4979.0_x64__abc123\\ChatGPT.exe',
        OwnerSid: 'S-1-5-21-1234', CurrentOwnerSid: 'S-1-5-21-1234', SessionId: 2, CurrentSessionId: 2,
        PackageFamilyName: 'OpenAI.Codex_abc123',
      }])
      await expect(f.install()).rejects.toThrow(/无法读取已安装的版本，请点击「重试」/)
      expect(f.steps).toEqual([])
      expect(head).not.toHaveBeenCalled()
    } finally { setPageNamesUi('classic') }
  })

  it('skips the official transfer for the same old MSIX and installs the independently verified bucket copy after Store failure', async () => {
    const f = firstInstall(async () => new Response(null, { headers: { ETag: etag, 'Content-Length': String(bytes.length) } }))
    await expect(f.install()).resolves.toEqual({ action: 'installed', installedVersion: version, previousVersion: null })
    expect(f.steps).toEqual(['Store failed', 'HEAD official', 'GET bucket', 'verify ' + version, 'install ' + version])
    expect(f.messages).toContainEqual(expect.stringContaining('正在核对 OpenAI 官网的离线安装包'))
    expect(f.messages.join(' ')).not.toContain('正在从 OpenAI 官网下载')
    expect(addCodexDesktopPackage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      contentLength: bytes.length, sha256Base64: Buffer.from(digest, 'hex').toString('base64'),
    }))
  })

  it('installs the changed official package even when its length has stayed the same', async () => {
    const f = firstInstall(async () => new Response(null, { headers: { ETag: '"new-msix"', 'Content-Length': String(bytes.length) } }), latest)
    await expect(f.install()).resolves.toMatchObject({ installedVersion: latest })
    expect(f.steps).toEqual(['Store failed', 'HEAD official', 'GET official', 'verify ' + latest, 'install ' + latest])
    expect(f.messages).toContainEqual(expect.stringContaining(`正在从 OpenAI 官网下载 Codex 桌面端 ${latest}`))
  })

  it('still tries the official package and rejects a build below its manifest if the probe fails', async () => {
    const f = firstInstall(async () => { throw new Error('HEAD unavailable') })
    await expect(f.install()).resolves.toMatchObject({ installedVersion: version })
    expect(f.steps).toEqual(['Store failed', 'HEAD official', 'GET official', 'verify ' + version, 'GET bucket', 'verify ' + version, 'install ' + version])
  })
})
