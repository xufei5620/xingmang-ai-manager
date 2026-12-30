import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  clearXingmangAiSkillSecrets, resolveXingmangAiBundledSkillRoot, resolveXingmangAiSkillDirectories,
  XINGMANG_AI_LEGACY_SKILL_DIRECTORY, XINGMANG_AI_SKILL_KEY_NAME,
} from '../xingmang-ai-skill'
import { ManagedCliKeyStore, type ManagedSkillKeys } from '../managed-cli-key-store'
import { syncCurrentImageSkill } from '../ipc/handlers/account-keys'
import type { IpcHandlerContext } from '../ipc/handlers/context'
import { createImageSkillAccount, rememberClearedImageSkillOwner } from './image-skill-account'

function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-skill-account-')))
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }))
  const directory = path.join(home, 'manager')
  fs.mkdirSync(directory)
  const file = path.join(home, '.agents', 'skills', 'images', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(path.join(path.dirname(file), '.xingmang-managed.json'), '{}')
  const account = { site: 'solov', id: 7, revision: 1 }
  const key = (id: number) => ({ id, name: 'test', group: 'image', key: `sk-simulated-image-${id}` })
  function config(id: number) {
    return JSON.stringify({
      baseUrl: account.site === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc',
      keyId: id, apiKey: key(id).key, group: 'image',
    })
  }
  const context = {
    options: {
      xingmangAiSkill: { userHome: home },
      managedCliKeys: { getSiteId: () => account.site, readSkillKeys: async (id: number) => ({ image: key(id) }) },
    },
    accountService: {
      getSessionState: () => ({ authenticated: true, account: { userId: account.id } }),
      getActiveSiteId: () => account.site,
    },
    currentBackupAccountId: () => JSON.stringify(account),
  } as unknown as IpcHandlerContext
  const write = vi.fn(async () => {
    fs.writeFileSync(file, config(account.id))
    return { ready: true, installed: 1, configured: 1 }
  })
  const start = () => createImageSkillAccount(context, directory, write)
  return { home, account, file, write, config, start, directory, context }
}

describe('shared image skill on the agents page', () => {
  it.each(['solov', 'solov-api'] as const)('confirms four copies for a standalone image account on %s and remembers the decision after restart', async site => {
    const f = fixture()
    const home = path.join(f.home, 'new-user')
    for (const root of ['.claude', '.grok']) fs.mkdirSync(path.join(home, root), { recursive: true })
    const old = path.join(home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(path.join(old, 'SKILL.md'), 'test')
    const storePath = path.join(f.directory, 'cache.dat')
    let writable = true
    const createStore = () => new ManagedCliKeyStore(storePath, {
      isEncryptionAvailable: () => writable,
      encryptString: text => Buffer.from(text),
      decryptString: data => data.toString(),
    }, site)
    const session = {
      getSessionState: () => ({ authenticated: true, account: { userId: f.account.id } }),
      getActiveSiteId: () => site, getSessionRevision: () => f.account.revision,
      listUsableGroups: async () => [{ name: site === 'solov' ? '生图分组' : 'GPT-image2' }],
      provisionCliKey: vi.fn(async ({ name }: { name: string }) => {
        if (name !== XINGMANG_AI_SKILL_KEY_NAME) throw new Error('没有此分组')
        return { name, id: f.account.id, key: 'sk-simulated-image-' + f.account.id }
      }),
    }
    function start() {
      const context = {
        options: {
          xingmangAiSkill: { userHome: home, bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '../..')) },
          managedCliKeys: createStore(),
        },
        service: {
          getConfig: () => ({ providers: { codex: { baseUrl: site === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc' } } }),
          readStoredConfig: () => ({}), fetchAvailableModels: async () => ['gpt-image-2'],
        },
        automaticProvisioning: session, accountService: session, currentBackupAccountId: () => JSON.stringify(f.account),
      } as unknown as IpcHandlerContext
      return createImageSkillAccount(context, f.directory, keys => syncCurrentImageSkill(context, keys))
    }
    const guard = start()
    expect(await guard.sync()).toMatchObject({ ready: true, configured: 4 })
    const files = [...resolveXingmangAiSkillDirectories(home), old].map(folder => path.join(folder, 'config.json'))
    const read = () => files.map(file => JSON.parse(fs.readFileSync(file, 'utf8')).keyId ?? null)
    expect(read()).toEqual([7, 7, 7, 7])
    f.account.id++
    f.account.revision++
    expect(await guard.inspect()).toBe('another')
    await clearXingmangAiSkillSecrets(home)
    session.provisionCliKey.mockClear()
    await guard.sync()
    expect(session.provisionCliKey).not.toHaveBeenCalled()
    expect(await guard.inspect()).toBe('paused')
    expect(await guard.switchToCurrent()).toBe(true)
    expect(read()).toEqual([8, 8, 8, 8])
    expect(await createStore().read(8)).toEqual([])
    expect(await guard.inspect()).toBeUndefined()
    expect(await start().inspect()).toBeUndefined()
    expect(await start().switchToCurrent()).toBe(false)
    f.account.id++
    f.account.revision++
    await clearXingmangAiSkillSecrets(home)
    writable = false
    expect(await guard.switchToCurrent()).toBe(false)
    expect(read()).toEqual([null, null, null, null])
    expect(await guard.inspect()).toBe('paused')
  })

  it('restores the previous files on failed image verification', async () => {
    const f = fixture()
    const original = f.config(7)
    fs.writeFileSync(f.file, original)
    const guard = f.start()
    await guard.sync()
    f.account.id++
    f.write.mockImplementationOnce(async () => {
      fs.writeFileSync(f.file, f.config(8))
      return { ready: true, installed: 2, configured: 2 }
    })
    expect(await guard.switchToCurrent()).toBe(false)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
    expect(await guard.inspect()).toBe('another')
  })

  it('does not switch an image skill when the store is for another site', async () => {
    const f = fixture()
    await f.start().sync()
    f.account.id++
    f.context.options.managedCliKeys!.getSiteId = () => 'solov-api'
    expect(await f.start().switchToCurrent()).toBe(false)
    expect(f.write).toHaveBeenCalledOnce()
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.config(7))
  })

  it.each(['edited', 'unreadable'])('restores the other copies when a secondary image configuration is %s', async reason => {
    const f = fixture()
    const guard = f.start()
    await guard.sync()
    f.account.id++
    const other = path.join(f.home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'config.json')
    fs.mkdirSync(path.dirname(other), { recursive: true })
    fs.copyFileSync(f.file, other)
    const changed = reason === 'edited' ? f.config(9) : '{'
    f.write.mockImplementationOnce(async () => {
      fs.writeFileSync(f.file, f.config(8))
      fs.writeFileSync(other, changed)
      return { ready: true, installed: 2, configured: 2 }
    })
    expect(await guard.switchToCurrent()).toBe(false)
    expect(fs.readFileSync(other, 'utf8')).toBe(changed)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.config(7))
  })

  it('preserves a later edit made between reading the written copies and checking ownership', async () => {
    const f = fixture()
    const guard = f.start()
    await guard.sync()
    f.account.id++
    const read = f.context.options.managedCliKeys!.readSkillKeys!
    f.context.options.managedCliKeys!.readSkillKeys = async id => {
      fs.writeFileSync(f.file, f.config(9))
      return read(id)
    }
    expect(await guard.switchToCurrent()).toBe(false)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.config(9))
  })

  it('rejects a partial image switch when one of the paused copies was skipped', async () => {
    const f = fixture()
    const guard = f.start()
    await guard.sync()
    const old = path.join(f.home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'config.json')
    fs.mkdirSync(path.dirname(old), { recursive: true })
    fs.copyFileSync(f.file, old)
    f.account.id++
    expect(await clearXingmangAiSkillSecrets(f.home)).toBe(2)
    const before = fs.readFileSync(f.file, 'utf8')
    expect(await guard.inspect()).toBe('paused')
    expect(await guard.switchToCurrent()).toBe(false)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(before)
    expect(fs.readFileSync(old, 'utf8')).toBe(before)
    expect(await guard.inspect()).toBe('paused')
  })

  it.each(['solov', 'solov-api'])('switches real managed and legacy files together only on confirmation on %s', async site => {
    const f = fixture()
    const home = path.join(f.home, 'profile')
    for (const root of ['.claude', '.grok']) fs.mkdirSync(path.join(home, root), { recursive: true })
    const early = path.join(home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
    fs.mkdirSync(early, { recursive: true })
    fs.writeFileSync(path.join(early, 'SKILL.md'), 'test')
    const remembered = new Map<number, ManagedSkillKeys>()
    const provisionCliKey = vi.fn(async ({ name }: { name: string }) => {
      const id = f.account.id * 10 + (name === XINGMANG_AI_SKILL_KEY_NAME ? 1 : 2)
      return { name, id, key: 'sk-simulated-skill-' + id }
    })
    const account = {
      getSessionState: () => ({ authenticated: true, account: { userId: f.account.id } }),
      getActiveSiteId: () => site, getSessionRevision: () => f.account.revision,
      listUsableGroups: async () => [{ name: site === 'solov' ? '生图分组' : 'GPT-image2' }],
      provisionCliKey,
    }
    const context = {
      options: {
        xingmangAiSkill: { userHome: home, bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '../..')) },
        managedCliKeys: {
          getSiteId: () => site, read: async () => [],
          readSkillKeys: async (id: number) => remembered.get(id),
          saveSkillKeys: async (id: number, keys: ManagedSkillKeys) => { remembered.set(id, keys) },
        },
      },
      service: {
        getConfig: () => ({ providers: { codex: { baseUrl: site === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc' } } }),
        readStoredConfig: () => ({}),
        fetchAvailableModels: async () => ['gpt-image-2'],
      },
      automaticProvisioning: account, accountService: account, currentBackupAccountId: () => JSON.stringify(f.account),
    } as unknown as IpcHandlerContext
    const guard = createImageSkillAccount(context, f.directory, () => syncCurrentImageSkill(context))
    expect(await guard.sync()).toMatchObject({ ready: true, configured: 4 })
    const files = [...resolveXingmangAiSkillDirectories(home), early].map(folder => path.join(folder, 'config.json'))
    const read = () => files.map(file => JSON.parse(fs.readFileSync(file, 'utf8')).keyId)
    expect(read()).toEqual([71, 71, 71, 71])
    f.account.id++
    f.account.revision++
    provisionCliKey.mockClear()
    await guard.sync()
    expect(read()).toEqual([71, 71, 71, 71])
    expect(await clearXingmangAiSkillSecrets(home)).toBe(4)
    await guard.sync()
    expect(provisionCliKey).not.toHaveBeenCalled()
    expect(await guard.switchToCurrent()).toBe(true)
    expect(read()).toEqual([81, 81, 81, 81])
    expect(await guard.inspect()).toBeUndefined()
  })

  it('retains the original choice through two switches before the first sync finishes', async () => {
    const f = fixture()
    await rememberClearedImageSkillOwner(f.directory, 'solov:7')
    await rememberClearedImageSkillOwner(f.directory, 'solov:8')
    f.account.id = 9
    await f.start().sync()
    expect(f.write).not.toHaveBeenCalled()
    f.account.id = 7
    await f.start().sync()
    expect(f.write).toHaveBeenCalledOnce()
  })

  it('keeps the account choice after logout cleanup and restart until the customer switches explicitly', async () => {
    const f = fixture()
    const first = f.start()
    expect(await first.sync()).toMatchObject({ ready: true })
    expect(await clearXingmangAiSkillSecrets(f.home)).toBe(1)
    expect(fs.readFileSync(f.file, 'utf8')).not.toContain('simulated')
    f.account.id++
    f.account.revision++
    const switched = f.start()
    await switched.sync()
    await switched.sync()
    expect(f.write).toHaveBeenCalledOnce()
    expect(await switched.inspect()).toBe('paused')
    expect(await switched.switchToCurrent()).toBe(true)
    expect(f.write).toHaveBeenCalledTimes(2)
    expect(await switched.inspect()).toBeUndefined()
    expect(await switched.switchToCurrent()).toBe(false)
    f.account.revision++
    await f.start().sync()
    expect(f.write).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.config(8))
    for (const name of fs.readdirSync(f.directory)) {
      const stored = fs.readFileSync(path.join(f.directory, name), 'utf8')
      expect(stored).not.toMatch(/simulated|solov|apiKey|userId/)
    }
  })

  it('checks every legacy copy even when a current copy matches, and never writes on an unreadable copy', async () => {
    const f = fixture()
    fs.writeFileSync(f.file, f.config(7))
    const old = path.join(f.home, '.codex', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'config.json')
    fs.mkdirSync(path.dirname(old), { recursive: true })
    fs.writeFileSync(old, f.config(9))
    const guard = f.start()
    await guard.sync()
    expect(await guard.inspect()).toBe('unverified')
    fs.writeFileSync(old, '{')
    expect(await guard.inspect()).toBe('unreadable')
    expect(await guard.switchToCurrent()).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
    fs.writeFileSync(old, f.config(7))
    await guard.sync()
    expect(f.write).toHaveBeenCalledOnce()
  })

  it('does not reuse an approval for the same numeric user on a different site or a failed switch', async () => {
    const f = fixture()
    const guard = f.start()
    await guard.sync()
    f.account.site = 'solov-api'
    await guard.sync()
    expect(f.write).toHaveBeenCalledOnce()
    expect(await guard.inspect()).toBe('another')
    f.write.mockResolvedValueOnce({ ready: false, installed: 1, configured: 0 })
    expect(await guard.switchToCurrent()).toBe(false)
    await guard.sync()
    expect(f.write).toHaveBeenCalledTimes(2)
    expect(await guard.inspect()).toBe('another')
  })

  it('does not start a write once the account changes mid-check', async () => {
    const f = fixture()
    const pending = f.start().sync()
    f.account.revision++
    await expect(pending).rejects.toThrow()
    expect(f.write).not.toHaveBeenCalled()
  })
})
