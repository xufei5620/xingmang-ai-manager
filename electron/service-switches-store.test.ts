import { generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as safeData from './safe-local-data'
import { buildServiceSwitchesPayload, createServiceStatusMonitor, parseServiceStatusDocument, parseServiceSwitches, readServiceStatus, resolveFeaturesOffFor, resolveHiddenPaymentMethodsFor, resolveKnownIssuesFor, type ServiceSwitches } from './service-status'
import { applyStoredServiceSwitches, createServiceSwitchesStore, parseStoredServiceSwitches } from './service-switches-store'

const directories: string[] = []

function temporaryFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-service-switches-'))
  directories.push(directory)
  return path.join(directory, 'service-switches.json')
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

// 键和字段的先后照状态文件解析出来的那样（service-status.ts 的 readKnownIssues 这几个）。
const switches: ServiceSwitches = {
  knownIssues: [{ page: 'recharge', message: '支付宝暂时打不开，请先用微信付款。', action: 'support', versions: ['0.2.23'], platforms: ['windows'] }],
  paymentMethodsOff: [{ method: 'alipay' }],
  featuresOff: [{ feature: 'video-studio' }, { feature: 'install:codex', platforms: ['mac'] }],
}

const testKey = generateKeyPairSync('ed25519')
const publicKeys = [testKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]
const now = () => new Date('2026-11-10T01:00:00.000Z')
const options = { site: 'xm' as const, publicKeys, now }

function signed(value: ServiceSwitches, revision = 1, site: 'xm' | 'api' = 'xm') {
  const data = {
    knownIssues: [], paymentMethodsOff: [], featuresOff: [], ...value,
    switchesUpdatedAt: new Date(now().getTime() - 1000 + revision).toISOString(),
  }
  const payload = buildServiceSwitchesPayload(data, site)
  return { ...data, serviceSwitchesSignature: sign(null, Buffer.from(payload), testKey.privateKey).toString('base64') }
}

function storeAt(filePath: string) {
  return createServiceSwitchesStore({ ...options, filePath })
}

describe('service switches store', () => {
  it.each(['xm', 'api'] as const)('retries a failed startup read before comparing the %s revision', async (site) => {
    const filePath = temporaryFile()
    const open = () => createServiceSwitchesStore({ ...options, filePath, site })
    const recent = signed(switches, 2, site)
    await open().write(recent)
    const restarted = open()
    vi.spyOn(safeData, 'readSafeUtf8FileSync').mockImplementationOnce(() => { throw new Error('busy') })
    expect(restarted.read()).toBeNull()
    const failure = vi.fn()
    const status = await applyStoredServiceSwitches({ maintenance: null, ...signed({}, 1, site) }, restarted, failure)
    expect(status).toEqual({ maintenance: null, ...recent })
    expect(open().read()).toEqual(recent)
    expect(failure).not.toHaveBeenCalled()
  })

  it('leaves the record untouched until it can be read and keeps the release guard independent', async () => {
    const filePath = temporaryFile()
    const recent = signed(switches, 2)
    await storeAt(filePath).write(recent)
    const original = fs.readFileSync(filePath, 'utf8')
    const store = storeAt(filePath)
    const failure = vi.fn()
    const guard = { maintenance: null, badVersions: ['0.2.27'] }
    const read = vi.spyOn(safeData, 'readSafeUtf8FileSync').mockImplementation(() => { throw new Error('busy') })
    for (const revision of [1, 3]) {
      expect(await applyStoredServiceSwitches({ ...guard, ...signed({}, revision) }, store, failure)).toEqual(guard)
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original)
    }
    expect(failure).toHaveBeenCalledTimes(2)
    read.mockRestore()
    expect(store.read()).toEqual(recent)
    await store.write(signed({}, 1))
    expect(storeAt(filePath).read()).toEqual(recent)
    await store.write(signed({}, 3))
    expect(storeAt(filePath).read()).toEqual(signed({}, 3))
  })

  it('restores the verified revision across a clock change and accepts only a newer current snapshot', async () => {
    const filePath = temporaryFile()
    const recent = signed(switches, 2)
    await storeAt(filePath).write(recent)
    const twoDays = 2 * 24 * 60 * 60 * 1000
    let clock = new Date(now().getTime() - twoDays)
    const store = createServiceSwitchesStore({ ...options, filePath, now: () => clock })
    expect(store.read()).toEqual(recent)
    await store.write(signed({}, 1 - twoDays))
    expect(storeAt(filePath).read()).toEqual(recent)
    clock = now()
    await store.write(signed({}, 1001))
    expect(storeAt(filePath).read()).toEqual(recent)
    await store.write(signed({}, 1000))
    expect(storeAt(filePath).read()).toEqual(signed({}, 1000))
  })

  it('does not let an older response that arrives last reopen a feature after a restart', async () => {
    const filePath = temporaryFile()
    const store = storeAt(filePath)
    const recent = signed(switches, 2)
    await Promise.all([store.write(recent), store.write(signed({}))])
    expect(storeAt(filePath).read()).toEqual(recent)
  })

  it('checks the package site, scopes and the saved clock before publishing either feed to consumers', async () => {
    const filePath = temporaryFile()
    const disabled: ServiceSwitches = {
      ...switches,
      featuresOff: (['orca-workbench', 'canvas-runtime', 'computer-use', 'speech-local', 'remote-control'] as const).map(
        (feature) => ({ feature, platforms: ['windows'] }),
      ),
    }
    const conflicting = vi.fn()
    const failure = vi.fn()
    const createReader = () => {
      const store = createServiceSwitchesStore({ ...options, filePath, site: 'api', onConflict: conflicting })
      const changes = vi.fn()
      let response: unknown
      let direct = false
      const monitor = createServiceStatusMonitor({
        read: async () => applyStoredServiceSwitches(await readServiceStatus({
          url: direct ? 'https://direct.example.test/service-status.json' : 'https://cdn.example.test/service-status.json',
          packageSite: 'api', publicKeys, now,
          fetch: async () => new Response(JSON.stringify(response)),
        }), store, failure),
        onChange: changes,
      })
      return {
        monitor, changes, store,
        async refresh(value: unknown) {
          response = value
          direct = !direct
          return monitor.refresh()
        },
      }
    }
    const first = createReader()
    const recent = signed(disabled, 2, 'api')
    await first.refresh(recent)
    expect(first.store.read()).toEqual(recent)
    await first.refresh(signed(disabled, 2, 'api'))
    expect(first.changes).toHaveBeenCalledTimes(1)
    first.monitor.dispose()
    const restarted = createReader()
    expect(restarted.store.read()).toEqual(recent)
    expect(storeAt(filePath).read()).toBeNull()
    const original = fs.readFileSync(filePath, 'utf8')
    for (const invalid of [
      signed({}, 1, 'api'), signed({}, 2, 'api'), signed({}, 3, 'xm'),
      { ...signed({}, 3, 'api'), featuresOff: undefined },
      { ...signed({}, 3, 'api'), serviceSwitchesSignature: 'invalid' },
      { updatedAt: now().toISOString(), featuresOff: [], paymentMethodsOff: [], knownIssues: [] },
    ]) {
      const status = await restarted.refresh(invalid)
      expect(resolveFeaturesOffFor(status, '1.0.0', ['windows'])).toEqual(disabled.featuresOff?.map(({ feature }) => feature))
      expect(resolveFeaturesOffFor(status, '1.0.0', ['mac'])).toEqual([])
      expect(resolveHiddenPaymentMethodsFor(restarted.monitor.lastKnown(), '1.0.0', ['windows'])).toEqual(['alipay'])
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original)
    }
    expect(conflicting).toHaveBeenCalledOnce()
    const partial = signed({ ...disabled, featuresOff: disabled.featuresOff?.slice(1) }, 3, 'api')
    expect(await restarted.refresh(partial)).toMatchObject(partial)
    expect(restarted.store.read()).toEqual(partial)
    const released = signed({}, 4, 'api')
    expect(await restarted.refresh(released)).toMatchObject(released)
    expect(await restarted.refresh(recent)).toMatchObject(released)
    expect(createReader().store.read()).toEqual(released)
    expect(failure).not.toHaveBeenCalled()
    restarted.monitor.dispose()
  })

  it('does not publish a release before the write lands or lose a valid guard on a write failure', async () => {
    const filePath = temporaryFile()
    const store = storeAt(filePath)
    const old = signed(switches)
    await store.write(old)
    const onFailure = vi.fn()
    const released = signed({}, 2)
    const next = { maintenance: null, ...released, badVersions: ['0.2.27'] }
    const pending = applyStoredServiceSwitches(next, store, onFailure)
    expect(store.read()).toEqual(old)
    expect(await pending).toMatchObject(next)
    expect(storeAt(filePath).read()).toEqual(released)
    expect(onFailure).not.toHaveBeenCalled()

    const offAgain = signed(switches, 3)
    await store.write(offAgain)
    const blocked = { ...store, write: vi.fn().mockRejectedValueOnce(new Error('disk full')) }
    const last = { ...next, ...signed({}, 4) }
    const retained = await applyStoredServiceSwitches(last, blocked, onFailure)
    expect(onFailure).toHaveBeenCalledOnce()
    expect(retained).toEqual({ ...last, ...offAgain })
    expect(storeAt(filePath).read()).toEqual(offAgain)
    expect(await applyStoredServiceSwitches(last, store, onFailure)).toEqual(last)
    expect(storeAt(filePath).read()).toEqual(signed({}, 4))
  })

  it('reads nothing on a machine that never remembered a status file', () => {
    expect(storeAt(temporaryFile()).read()).toBeNull()
  })

  it('reads the remembered switches back from a fresh store, scopes and all', async () => {
    const filePath = temporaryFile()
    await storeAt(filePath).write(signed(switches))
    expect(storeAt(filePath).read()).toEqual(signed(switches))
  })

  it('remembers that the status file stopped switching anything off', async () => {
    const filePath = temporaryFile()
    const store = storeAt(filePath)
    await store.write(signed(switches))
    await store.write(signed({}, 2))
    expect(storeAt(filePath).read()).toEqual(signed({}, 2))
  })

  it('keeps exactly the three switches out of a status file that was read', async () => {
    const status = parseServiceStatusDocument(JSON.stringify({
      maintenance: { message: '升级中' },
      badVersions: ['0.2.21'],
      minimumVersion: '0.2.22',
      updatedAt: '2026-11-09T00:00:00Z',
      ...signed(switches),
    }), now(), { publicKeys })
    if (!status) throw new Error('status file did not parse')
    const filePath = temporaryFile()
    const store = storeAt(filePath)
    expect(await applyStoredServiceSwitches(status, store, vi.fn())).toMatchObject(signed(switches))
    expect(await applyStoredServiceSwitches({ maintenance: null }, store, vi.fn())).toMatchObject(signed(switches))
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 2, site: 'xm', ...signed(switches) })
  })

  it('keeps the later of two writes issued back to back', async () => {
    const filePath = temporaryFile()
    const store = storeAt(filePath)
    await Promise.all([
      store.write(signed(switches)),
      store.write(signed({ featuresOff: [{ feature: 'codex-remote' }] }, 2)),
    ])
    expect(storeAt(filePath).read()).toEqual(signed({ featuresOff: [{ feature: 'codex-remote' }] }, 2))
  })

  it('leaves the disk alone when the switches have not changed since they were read or written', async () => {
    const filePath = temporaryFile()
    await storeAt(filePath).write(signed(switches))
    const store = storeAt(filePath)
    expect(store.read()).toEqual(signed(switches))
    fs.rmSync(filePath)
    await store.write(structuredClone(signed(switches)))
    expect(fs.existsSync(filePath)).toBe(false)
    await store.write(signed({ paymentMethodsOff: [{ method: 'wxpay' }] }, 2))
    await store.write(signed({ paymentMethodsOff: [{ method: 'wxpay' }] }, 2))
    expect(storeAt(filePath).read()).toEqual(signed({ paymentMethodsOff: [{ method: 'wxpay' }] }, 2))
  })

  it('writes the same switches again after a write that did not land', async () => {
    const parent = path.dirname(temporaryFile())
    const filePath = path.join(parent, 'blocked', 'service-switches.json')
    fs.writeFileSync(path.dirname(filePath), 'not a directory')
    const store = storeAt(filePath)
    await expect(store.write(signed(switches))).rejects.toThrow()
    fs.rmSync(path.dirname(filePath))
    await store.write(signed(switches))
    expect(storeAt(filePath).read()).toEqual(signed(switches))
  })

  it('rewrites a damaged record on the next successful read', async () => {
    const filePath = temporaryFile()
    fs.writeFileSync(filePath, 'not json')
    const store = storeAt(filePath)
    expect(store.read()).toBeNull()
    await store.write(signed({}, 2))
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 2, site: 'xm', ...signed({}, 2) })
  })

  it('treats a damaged or foreign record as never remembered', () => {
    expect(parseStoredServiceSwitches('not json', options)).toBeNull()
    expect(parseStoredServiceSwitches('[]', options)).toBeNull()
    expect(parseStoredServiceSwitches(JSON.stringify(switches), options)).toBeNull()
    const stored = { version: 2, site: 'xm', ...signed(switches) }
    for (const patch of [
      { version: 1 }, { site: 'api' }, { featuresOff: [] }, { knownIssues: undefined },
      { serviceSwitchesSignature: undefined }, signed(switches, 2, 'api'),
    ]) {
      expect(parseStoredServiceSwitches(JSON.stringify({ ...stored, ...patch }), options)).toBeNull()
    }
  })

  it('revalidates every entry the way the status file is read', () => {
    // 带网址的提示、认不出的功能、不合格的付款方式名、读不懂的范围都整条丢掉，写对的照用。
    expect(parseServiceSwitches({
      knownIssues: [
        { page: 'home', message: '请到 https://example.com 充值' },
        { page: 'nowhere', message: '以后的版本才有这一页' },
        { page: 'chat', message: '聊天先换个型号用。', action: 'open-anything' },
      ],
      paymentMethodsOff: [{ method: 'ali pay' }, { method: 'WXPAY' }],
      featuresOff: [{ feature: 'everything' }, { feature: 'launch:grok', versions: 'all' }, { feature: 'acceleration' }],
    })).toEqual({
      knownIssues: [{ page: 'chat', message: '聊天先换个型号用。' }],
      paymentMethodsOff: [{ method: 'wxpay' }],
      featuresOff: [{ feature: 'acceleration' }],
    })
  })

  it('narrows the remembered switches to the running version and package only when they are used', async () => {
    // 记的是没筛过的原样：升到 0.2.24 的电脑不再认只给 0.2.23 的那条，没写版本的照样认。
    const filePath = temporaryFile()
    await storeAt(filePath).write(signed(switches))
    const remembered = storeAt(filePath).read()
    expect(resolveKnownIssuesFor(remembered, '0.2.23', ['windows', 'windows-x64'])).toEqual([
      { page: 'recharge', message: '支付宝暂时打不开，请先用微信付款。', action: 'support' },
    ])
    expect(resolveKnownIssuesFor(remembered, '0.2.24', ['windows', 'windows-x64'])).toEqual([])
    expect(resolveFeaturesOffFor(remembered, '0.2.24', ['windows', 'windows-x64'])).toEqual(['video-studio'])
    expect(resolveFeaturesOffFor(remembered, '0.2.24', ['mac', 'mac-arm64'])).toEqual(['video-studio', 'install:codex'])
    expect(resolveHiddenPaymentMethodsFor(remembered, '0.2.24', ['mac', 'mac-arm64'])).toEqual(['alipay'])
  })

  it('reads an oversized record as never remembered', () => {
    const filePath = temporaryFile()
    fs.writeFileSync(filePath, JSON.stringify({ version: 2, site: 'xm', ...signed(switches), padding: 'x'.repeat(64 * 1024) }))
    expect(storeAt(filePath).read()).toBeNull()
  })

  it('refuses a relative path', () => {
    expect(() => storeAt('service-switches.json')).toThrow('绝对路径')
  })
})
