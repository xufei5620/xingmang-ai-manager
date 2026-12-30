import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createImageSkillAccount } from '../../agents/image-skill-account'
import { syncCurrentImageSkill } from '../../ipc/handlers/account-keys'
import type { IpcHandlerContext } from '../../ipc/handlers/context'
import { ManagedCliKeyStore } from '../../managed-cli-key-store'
import type { NewApiAccountKey } from '../../new-api-client'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import {
  resolveXingmangAiBundledSkillRoot, resolveXingmangAiSkillDirectories, XINGMANG_AI_LEGACY_SKILL_DIRECTORY, XINGMANG_AI_SKILL_KEY_NAME,
} from '../../xingmang-ai-skill'
import { createAccessRuntime } from './access'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ clipboard: {} }))

const refusedWhileUsed = { ok: false, error: { code: 'REFUSED', customerMessage: '画图技能 正在使用该 API Key，无法删除' } }
const refusedUnverified = { ok: false, error: { code: 'REFUSED', customerMessage: expect.stringContaining('暂未删除') } }

/** 同步、列表、删除都走真实代码和磁盘文件，只有账号站是假的。这个账号没配过任何命令行工具。 */
function createFixture(site: 'solov' | 'solov-api') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-access-skill-')))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const data = path.join(root, 'data')
  for (const folder of [home, data]) fs.mkdirSync(folder)
  const group = site === 'solov' ? '生图分组' : 'GPT-image2'
  function row(id: number, name: string): NewApiAccountKey {
    return {
      id, name, maskedKey: `sk-test****${id}`, group, status: 1, remainQuota: 0, unlimitedQuota: true,
      usedQuota: 0, createdAt: '2026-12-01T00:00:00.000Z', expiredAt: null, accessedAt: null,
    }
  }
  const rows = [row(20, '编辑器')]
  const account = { userId: 7, username: 'demo' }
  const client = {
    getSessionState: () => ({ authenticated: true, account }), getActiveSiteId: () => site, getSessionRevision: () => 3,
    listUsableGroups: async () => [{ name: group, description: '', ratio: 1 }],
    listKeys: async () => ({ page: 1, pageSize: 100, total: rows.length, keys: rows }),
    getBalance: async () => ({ quotaPerUnit: 500_000 }),
    provisionCliKey: vi.fn(async ({ name }: { name: string }) => {
      if (name !== XINGMANG_AI_SKILL_KEY_NAME) throw new Error('没有此分组')
      if (!rows.some(({ id }) => id === 11)) rows.unshift(row(11, name))
      return { name, id: 11, key: 'sk-simulated-image-11' }
    }),
    revokeKey: vi.fn(async (_id: number) => undefined),
    revealKey: vi.fn(async () => 'sk-simulated-image-11'),
  }
  const cache = path.join(data, 'cache.dat')
  let encryption = true
  const store = new ManagedCliKeyStore(cache, {
    isEncryptionAvailable: () => encryption, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString(),
  }, site)
  const skill = { userHome: home, bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '../../..')) }
  const context = {
    options: { xingmangAiSkill: skill, managedCliKeys: store },
    service: {
      getConfig: () => ({ providers: { codex: { baseUrl: site === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc' } } }),
      readStoredConfig: () => ({}), fetchAvailableModels: async () => ['gpt-image-2'],
    },
    automaticProvisioning: client, accountService: client, currentBackupAccountId: () => JSON.stringify([site, account.userId]),
  } as unknown as IpcHandlerContext
  const lease: UiAccountLease = { siteId: site === 'solov' ? 'xm' : 'api', userId: 7, sessionRevision: 3 }
  const { service } = createAccessRuntime({
    captureAccount: () => ({ lease, isCurrent: () => true }),
    currentBusiness: () => ({ managedCliKeyStore: store }),
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    systemService: { readStoredConfig: () => ({}) },
    hostOptions: { accountService: client, managedCliKeys: store, previewOnboarding: false, xingmangAiSkill: skill },
  } as unknown as UiDomainEnvironment)!
  return {
    client, cache, home, rows, row, service, store,
    configs: () => resolveXingmangAiSkillDirectories(home).map((directory) => path.join(directory, 'config.json')),
    sync: () => createImageSkillAccount(context, data, (keys) => syncCurrentImageSkill(context, keys)).sync(),
    loseEncryption() { encryption = false },
  }
}

async function consumersOf(f: ReturnType<typeof createFixture>, id: string) {
  const list = await f.service.list()
  return list.ok ? list.data.entries.find((entry) => entry.entryId === id)?.usage?.consumers : list
}

describe('removing the key a standalone drawing skill uses', () => {
  describe.each(['solov', 'solov-api'] as const)('on %s', (site) => {
    it.each(['created', 'reused'])('keeps a %s key from sync through the list to the confirmed removal', async (origin) => {
      const f = createFixture(site)
      if (origin === 'reused') f.rows.unshift(f.row(11, XINGMANG_AI_SKILL_KEY_NAME))
      expect(await f.sync()).toMatchObject({ ready: true })
      expect(await f.store.read(7)).toEqual([])
      expect(await consumersOf(f, '11')).toEqual(['画图技能'])
      const remembered = fs.readFileSync(f.cache)
      expect(await f.service.remove({ entryId: '11' })).toMatchObject(refusedWhileUsed)
      expect(f.client.revokeKey).not.toHaveBeenCalled()
      expect(fs.readFileSync(f.cache)).toEqual(remembered)
      expect(await f.service.remove({ entryId: '20' })).toMatchObject({ ok: true })
      expect(f.client.revokeKey).toHaveBeenCalledExactlyOnceWith(20)
    })

    it.each(['never saved', 'missing', 'damaged'])('still protects it when the local record is %s', async (reason) => {
      const f = createFixture(site)
      if (reason === 'never saved') f.loseEncryption()
      expect(await f.sync()).toMatchObject({ ready: true })
      if (reason === 'missing') fs.rmSync(f.cache)
      if (reason === 'damaged') fs.writeFileSync(f.cache, 'damaged')
      expect(await consumersOf(f, '11')).toEqual(['画图技能'])
      expect(await f.service.remove({ entryId: '11' })).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
      expect(f.client.revokeKey).not.toHaveBeenCalled()
      expect(f.client.revealKey).not.toHaveBeenCalled()
    })

    it('says nothing was removed while a skill copy cannot be read', async () => {
      const f = createFixture(site)
      await f.sync()
      const [file] = f.configs()
      const original = fs.readFileSync(file, 'utf8')
      for (const broken of ['{', '[]', JSON.stringify({ ...JSON.parse(original), keyId: undefined })]) {
        fs.writeFileSync(file, broken)
        const result = await f.service.remove({ entryId: '20' })
        expect(result).toMatchObject(refusedUnverified)
        expect(JSON.stringify(result)).not.toContain('sk-simulated')
        expect(fs.readFileSync(file, 'utf8')).toBe(broken)
      }
      expect(f.client.revokeKey).not.toHaveBeenCalled()
      fs.writeFileSync(file, original)
      expect(await f.service.remove({ entryId: '20' })).toMatchObject({ ok: true })
    })

    it('protects a copy left in an older folder and allows the removal once no copy uses the key', async () => {
      const f = createFixture(site)
      const legacy = path.join(f.home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
      fs.mkdirSync(legacy, { recursive: true })
      fs.writeFileSync(path.join(legacy, 'SKILL.md'), 'older version')
      await f.sync()
      for (const file of f.configs()) fs.rmSync(path.dirname(file), { recursive: true, force: true })
      expect(await f.service.remove({ entryId: '11' })).toMatchObject(refusedWhileUsed)
      const file = path.join(legacy, 'config.json')
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), keyId: 31, apiKey: 'sk-simulated-other' }))
      expect(await f.service.remove({ entryId: '11' })).toMatchObject({ ok: true })
      expect(f.client.revokeKey).toHaveBeenCalledExactlyOnceWith(11)
    })

    it('allows the removal when the skill was never installed or only its settings are left', async () => {
      const f = createFixture(site)
      expect(await f.service.remove({ entryId: '20' })).toMatchObject({ ok: true })
      await f.sync()
      for (const file of f.configs()) if (fs.existsSync(path.dirname(file))) fs.rmSync(path.join(path.dirname(file), 'SKILL.md'))
      expect(await f.service.remove({ entryId: '11' })).toMatchObject({ ok: true })
      expect(f.client.revokeKey.mock.calls).toEqual([[20], [11]])
    })
  })

  it('does not mistake the same number on the other site for this account', async () => {
    const f = createFixture('solov')
    await f.sync()
    for (const file of f.configs()) {
      if (fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), baseUrl: 'https://api.solov.cc' }))
    }
    expect(await f.service.remove({ entryId: '11' })).toMatchObject({ ok: true })
  })
})
