import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { AccountCredentialStore } from './account-credential-store'
import { ManagedCliKeyStore, type StoredManagedCliKey } from './managed-cli-key-store'
import { createFileRealmAccountVault, type RealmVaultCipher } from './realm-account-vault-file'
import { resolveRealmDataRoots } from './realm-data-roots'

const cipher: RealmVaultCipher = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text).reverse(),
  decryptString: bytes => Buffer.from(bytes).reverse().toString('utf8'),
}

// 夹具按老版本的目录、文件名和字段直接落盘。不能拿待测的路径解析器和当前编码器造起点。
async function writeOldFile(directory: string, name: string, data: unknown) {
  await mkdir(directory, { recursive: true })
  const encoded = cipher.encryptString(JSON.stringify(data)).toString('base64')
  await writeFile(path.join(directory, name), encoded, { flag: 'wx' })
}

function xmSession(revision: string) {
  return { kind: 'new-api', cookies: [`session=fixture-${revision}`] } as const
}

export async function seedAccounts(root: string, version: '0.2.9' | '0.2.19' | '0.2.27') {
  const api = {
    version: 2, realmId: 'api-account', userId: '17', origin: 'https://api.solov.cc', username: 'api-user',
    credential: { kind: 'sub2api', accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: null },
  } as const
  const xm = {
    version: 2, realmId: 'xm-account', userId: '17', origin: 'https://xm.solov.cc', username: 'xm-user',
    credential: xmSession(version),
  } as const
  const accounts = [api, xm]
  const loginHints = accounts.map(({ username, realmId, userId }) => ({ identifier: `${username}@example.test`, realmId, userId }))
  await writeOldFile(root, 'realm-accounts-v2.dat', {
    version: 2, legacyMigrated: true, activeId: '["xm-account","17"]', accounts, loginHints,
  })

  // 73bfeffdb 没有 siteId，星芒用旧分组；679fdcb56 已分站；8c0e8e8f9 还能记画图技能的密钥。
  const fixtures = loginHints.map(({ realmId, identifier }) => {
    const primary = realmId === 'xm-account'
    const siteId = primary ? 'solov' : 'solov-api'
    const directory = primary ? root : path.join(root, 'realms', 'api-account')
    const login = { version: 1, identifier, password: `fixture-${siteId}-${version}` }
    const codex = { id: 31, name: 'xingmang-desktop-codex', group: primary ? 'GPT' : 'Codex_pro', key: `sk-fixture-${siteId}-codex` }
    const skillKeys = version !== '0.2.27' ? undefined : primary
      ? { codex }
      : { image: { id: 33, name: 'xingmang-ai', group: 'GPT-image2', key: 'sk-fixture-api-image' } }
    return { realmId, siteId, directory, login, codex, skillKeys } as const
  })
  for (const { siteId, directory, login, codex, skillKeys } of fixtures) {
    const group = version === '0.2.9' && siteId === 'solov' ? 'GPT-中转/订阅' : codex.group
    await writeOldFile(directory, 'account-credentials.dat', login)
    await writeOldFile(directory, 'managed-cli-keys.dat', {
      version: 2, revision: 1, ...(version === '0.2.9' ? {} : { siteId }),
      accounts: [{ userId: 17, updatedAt: '2026-09-01T00:00:00.000Z', keys: [{ ...codex, provider: 'codex', group }], skillKeys }],
    })
  }

  // 同站回退。每次只更新当前星芒账号，历史站同号的凭据、登录偏好和缓存必须原样读回来。
  // a850198ed 和 2f8250ff8 的三个存储器实现一致，每次重新实例化，不能靠进程内缓存过关。
  const extraKeys: StoredManagedCliKey[] = [
    { id: 41, provider: 'claude', name: 'xingmang-desktop-claude', group: 'Claude-MAX', key: 'sk-fixture-upgrade-claude' },
    { id: 42, provider: 'grok', name: 'xingmang-desktop-grok', group: 'Grok', key: 'sk-fixture-classic-grok' },
  ]
  return async (phase: 'upgrade' | 'classic' | 'reopen') => {
    const previous = phase === 'upgrade' ? version : phase === 'classic' ? 'upgrade' : 'classic'
    const added = phase === 'upgrade' ? 0 : phase === 'classic' ? 1 : 2
    const vault = createFileRealmAccountVault(root, cipher)
    expect(await vault.hasMigratedLegacy()).toBe(true)
    expect(await vault.list()).toHaveLength(2)
    expect(await vault.active()).toEqual({ ...xm, credential: xmSession(previous) })
    expect(await vault.get(api)).toEqual(api)
    expect(await vault.latestLoginHint()).toEqual({ realmId: xm.realmId, identifier: 'xm-user@example.test' })

    for (const { realmId, siteId, login, codex, skillKeys } of fixtures) {
      const roots = resolveRealmDataRoots(root, realmId)
      const credentials = new AccountCredentialStore(path.join(roots.rootDirectory, 'account-credentials.dat'), cipher)
      const keys = new ManagedCliKeyStore(roots.managedCliKeysFile, cipher, siteId)
      const primary = realmId === 'xm-account'
      expect(await vault.loginHintOwner(login.identifier)).toEqual({ realmId, userId: '17' })
      expect(await vault.preferredLoginSite(login.identifier)).toBe(siteId)
      expect(await credentials.read()).toEqual(primary ? { ...login, password: `fixture-solov-${previous}` } : login)
      const cached = await keys.read(17)
      expect(cached).toEqual([{ ...codex, provider: 'codex' }, ...extraKeys.slice(0, primary ? added : 0)])
      expect(await keys.readSkillKeys(17)).toEqual(skillKeys)

      if (primary && phase !== 'reopen') {
        await vault.activate({ ...xm, credential: xmSession(phase) }, login.identifier)
        await credentials.save(login.identifier, `fixture-solov-${phase}`)
        expect(await keys.save(17, [...cached, extraKeys[added]])).toBe(true)
      }
    }
  }
}
