import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveArtifactCloudApiUrl, allowsArtifactCloudAuthOverride } from './artifacts/artifact-cloud-config'
import { resolveConnectorOrigin } from './connector-cloud/connector-origin'
import {
  allowsPlaintextOrcaCloudSession,
  getOrcaCloudAuthConfig,
  isOrcaCloudDevAuthEnabled
} from './orca-profiles/cloud-auth/profile-cloud-auth-config'
import { resolvePushGatewayOrigin } from './runtime/push/push-gateway-origin'
import {
  installXmDecloudNetworkGuard,
  isBlockedOrcaCloudUrl,
  sanitizeOrcaChildEnv
} from './xm-decloud-guard'
import {
  mount,
  XM_WORKBENCH_CONTRACT_VERSION,
  XM_WORKBENCH_HELPER_REGISTRY,
  type XmUtilityChildProcess,
  type XmWorkbenchMountContext
} from './xm-workbench'

class FakeUtilityChild extends EventEmitter implements XmUtilityChildProcess {
  public readonly pid: number
  public readonly postedMessages: unknown[] = []
  public killCount = 0

  constructor(pid = 9100) {
    super()
    this.pid = pid
  }

  postMessage(message: unknown): void {
    this.postedMessages.push(message)
  }

  kill(): boolean {
    this.killCount += 1
    this.emit('exit', 1)
    return true
  }
}

const tempDirs: string[] = []

function makeTempEntry(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-orca-wb-test-'))
  tempDirs.push(dir)
  const entryPath = path.join(dir, 'xm-backend-entry.js')
  fs.writeFileSync(entryPath, '// test entry stub\n', 'utf8')
  return entryPath
}

afterEach(() => {
  delete process.env.XINGMANG_ORCA_DECLOUD
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('xm-decloud-guard & opt-in hooks', () => {
  it('blocks Orca Cloud config/endpoints when XINGMANG_ORCA_DECLOUD=1 without altering default behavior', () => {
    delete process.env.XINGMANG_ORCA_DECLOUD
    expect(resolveConnectorOrigin({}, false)).toBe('https://connector.orca.dev')
    expect(resolvePushGatewayOrigin({}, false)).toBe('https://push.onorca.dev')
    expect(resolveArtifactCloudApiUrl(undefined, {}, false)).toBe('https://share.onorca.dev')

    process.env.XINGMANG_ORCA_DECLOUD = '1'
    expect(getOrcaCloudAuthConfig(process.env, true, true)).toEqual({
      configured: false,
      setupMessage: 'Orca Cloud auth is disabled in Xingmang desktop build.'
    })
    expect(allowsPlaintextOrcaCloudSession({ ...process.env, ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION: '1' }, false)).toBe(false)
    expect(isOrcaCloudDevAuthEnabled({ ...process.env, ORCA_CLOUD_DEV_AUTH: '1' }, false)).toBe(false)
    expect(() => resolveConnectorOrigin(process.env, false)).toThrow(/disabled/)
    expect(() => resolvePushGatewayOrigin(process.env, false)).toThrow(/disabled/)
    expect(() => resolveArtifactCloudApiUrl(undefined, process.env, false)).toThrow(/disabled/)
    expect(allowsArtifactCloudAuthOverride(process.env, false)).toBe(false)
  })

  it('sanitizes child environment variables and preserves safe basics', () => {
    const clean = sanitizeOrcaChildEnv({
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      ORCA_CLOUD_API_URL: 'https://api.orca.dev',
      ORCA_CONNECTOR_URL: 'https://connector.orca.dev',
      ORCA_PUSH_GATEWAY_URL: 'https://push.onorca.dev',
      ORCA_ARTIFACTS_API_URL: 'https://share.onorca.dev',
      POSTHOG_API_KEY: 'phc_secret',
      CLERK_SECRET_KEY: 'sk_test_clerk'
    })
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.XINGMANG_ORCA_DECLOUD).toBe('1')
    expect(clean.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(clean.NODE_OPTIONS).toBeUndefined()
    expect(clean.ORCA_CLOUD_API_URL).toBeUndefined()
    expect(clean.ORCA_CONNECTOR_URL).toBeUndefined()
    expect(clean.ORCA_PUSH_GATEWAY_URL).toBeUndefined()
    expect(clean.ORCA_ARTIFACTS_API_URL).toBeUndefined()
    expect(clean.POSTHOG_API_KEY).toBeUndefined()
    expect(clean.CLERK_SECRET_KEY).toBeUndefined()
  })

  it('blocks outbound fetch and http/https requests to Orca Cloud domains', async () => {
    const guard = installXmDecloudNetworkGuard()
    try {
      expect(isBlockedOrcaCloudUrl('https://api.orca.dev/v1/auth')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://push.onorca.dev/register')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://app.clerk.accounts.dev/v1/client')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://us.posthog.com/capture')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://xm.solov.cc/api/status')).toBe(false)

      await expect(fetch('https://api.orca.dev/v1/session')).rejects.toThrow(/Blocked Orca cloud/)
      expect(() => https.get('https://connector.orca.dev/ws')).toThrow(/Blocked Orca cloud/)
      expect(() => http.request({ hostname: 'push.onorca.dev', path: '/health' })).toThrow(/Blocked Orca cloud/)
      expect(guard.getBlockedAttempts().length).toBe(3)
    } finally {
      guard.uninstall()
    }
  })
})

describe('xm-workbench entry contract and lifecycle', () => {
  it('registers helper processes explicitly with startedBeforeLogin=false and does not import upstream index.ts', () => {
    expect(XM_WORKBENCH_CONTRACT_VERSION).toBe(1)
    expect(XM_WORKBENCH_HELPER_REGISTRY).toHaveLength(1)
    expect(XM_WORKBENCH_HELPER_REGISTRY[0]).toMatchObject({
      id: 'orca-backend',
      entryFile: 'xm-backend-entry.js',
      runtime: 'utility-process',
      owner: 'orca-workbench-host',
      startedBeforeLogin: false,
      shutdownPolicy: 'graceful-then-kill',
      decloudEnforced: true
    })

    const workbenchSource = fs.readFileSync(path.join(__dirname, 'xm-workbench.ts'), 'utf8')
    expect(workbenchSource).not.toMatch(/from\s+['"]\.\/index['"]/)
    expect(workbenchSource).not.toMatch(/require\(['"]\.\/index['"]\)/)
  })

  it('mounts via injected helper fork, handles ping and idempotent shutdown, and forces kill on timeout', async () => {
    const entryPath = makeTempEntry()
    const child = new FakeUtilityChild(4321)
    let capturedEnv: NodeJS.ProcessEnv = {}

    const baseContext: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 77, sessionRevision: 3 },
      appVersion: '1.0.0-test',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    const mountPromise = mount(baseContext, {
      entryPath,
      forkProcess: (_path, env) => {
        capturedEnv = env
        queueMicrotask(() => {
          child.emit('message', { type: 'ready', pid: 4321 })
        })
        return child
      }
    })

    const handle = await mountPromise
    expect(handle.lease).toEqual({ siteId: 'xm', userId: 77, sessionRevision: 3 })
    expect(capturedEnv.XINGMANG_ORCA_DECLOUD).toBe('1')
    expect(capturedEnv.XM_ORCA_SITE_ID).toBe('xm')
    expect(capturedEnv.XM_ORCA_USER_ID).toBe('77')
    expect(capturedEnv.XM_ORCA_SESSION_REVISION).toBe('3')

    const pingPromise = handle.ping()
    const sentPing = child.postedMessages[0] as { type: string; requestId: string }
    expect(sentPing.type).toBe('ping')
    child.emit('message', {
      type: 'pong',
      requestId: sentPing.requestId,
      pid: 4321,
      uptimeMs: 120,
      decloudActive: true,
      blockedCloudAttempts: 0,
      dbOpen: true
    })
    await expect(pingPromise).resolves.toMatchObject({
      ok: true,
      pid: 4321,
      decloudActive: true,
      dbOpen: true
    })

    child.on('exit', () => {})
    const firstDispose = handle.dispose()
    const shutdownMsg = child.postedMessages[1] as { type: string }
    expect(shutdownMsg.type).toBe('shutdown')
    child.emit('exit', 0)
    await expect(Promise.all([firstDispose, handle.dispose()])).resolves.toEqual([undefined, undefined])
    expect(handle.getDiagnostics().alive).toBe(false)
  })

  it('rejects disabled feature flag and kills hung helper process on dispose timeout', async () => {
    const entryPath = makeTempEntry()
    await expect(
      mount({
        contractVersion: 1,
        lease: { siteId: 'xm', userId: 1, sessionRevision: 1 },
        appVersion: '1.0.0',
        userDataPath: path.dirname(entryPath),
        isFeatureEnabled: vi.fn(() => false)
      }, { entryPath })
    ).rejects.toThrow(/orca-workbench/)

    const slowChild = new FakeUtilityChild(8888)
    const handle = await mount(
      {
        contractVersion: 1,
        lease: { siteId: 'api', userId: 9, sessionRevision: 2 },
        appVersion: '1.0.0',
        userDataPath: path.dirname(entryPath),
        isFeatureEnabled: () => true
      },
      {
        entryPath,
        gracefulShutdownMs: 25,
        killWaitMs: 100,
        forkProcess: () => {
          queueMicrotask(() => slowChild.emit('message', { type: 'ready', pid: 8888 }))
          return slowChild
        }
      }
    )

    await handle.dispose()
    expect(slowChild.killCount).toBe(1)
  })
})
