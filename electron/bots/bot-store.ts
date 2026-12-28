import fs from 'node:fs'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { readDirectoryEntries } from '../bounded-directory'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import { ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'
import { BotRequestError } from './bot-errors'
import { botLimits, isBotId, parseStoredBot, type StoredBot } from './bot-schema'
import { COMPANION_LIMITS } from './contract'

export interface BotStore {
  readRequest(owner: RealmAccountOwner): Promise<string | null>
  writeRequest(owner: RealmAccountOwner, text: string): Promise<void>
  load(owner: RealmAccountOwner): Promise<{ readonly bots: readonly StoredBot[]; readonly unreadable: number }>
  /** isCurrent 在换掉旧文件的前一刻再问一次：账号换了，就不写。 */
  save(owner: RealmAccountOwner, bot: StoredBot, isCurrent: () => boolean): Promise<void>
  remove(owner: RealmAccountOwner, botId: string): Promise<void>
}

const label = 'Bot 数据'
const maximumBots = 200
const maximumRequestBytes = 16 * 1024

export function isRequestText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= COMPANION_LIMITS.maxRequestLength && !/[\r\n\u0000]/.test(value)
}

export function createBotStore({ userDataPath, storage }: { userDataPath: string; storage: SafeStorageLike }): BotStore {
  function ownerDirectory(input: RealmAccountOwner): string {
    const directory = path.join(resolveRelocatedPath(userDataPath), 'companions', 'v1', requireAccountRealm(input.realmId), `user-${requireRealmUserId(input.userId)}`)
    if (findReparseComponent(directory)) throw new Error('Bot 数据的位置不安全')
    return directory
  }

  function botFile(owner: RealmAccountOwner, botId: string): string {
    if (!isBotId(botId)) throw new Error('编号无效')
    const file = path.join(ownerDirectory(owner), botId, 'bot.dat')
    if (findReparseComponent(file)) throw new Error('Bot 数据的位置不安全')
    return file
  }

  function assertUsable(): void {
    if (!isSafeStorageUsable(storage)) throw new BotRequestError('SECURE_STORAGE_UNAVAILABLE', '系统安全存储不可用，暂时不能使用 Bot')
  }

  // 输入框里的字跟生成的配置分开，重启时清理未启用的 Bot 不会动到它。
  function requestFile(owner: RealmAccountOwner): string {
    return path.join(ownerDirectory(owner), 'request.dat')
  }

  async function readRequest(owner: RealmAccountOwner): Promise<string | null> {
    assertUsable()
    const encrypted = await readSafeUtf8File(requestFile(owner), label, maximumRequestBytes)
    if (encrypted === null) return null
    const data: unknown = JSON.parse(storage.decryptString(Buffer.from(encrypted, 'base64')))
    if (!data || typeof data !== 'object' || !('version' in data) || data.version !== 1 || !('text' in data) || !isRequestText(data.text)) {
      throw new Error('无法读取 Bot 的任务描述')
    }
    return data.text
  }

  return {
    readRequest,
    async writeRequest(owner, text) {
      assertUsable()
      if (!isRequestText(text)) throw new Error('任务描述格式不对')
      const file = requestFile(owner)
      if (text === '') return removeSafeDataFile(file, label)
      const encrypted = storage.encryptString(JSON.stringify({ version: 1, text })).toString('base64')
      if (encrypted.length > maximumRequestBytes) throw new Error('任务描述太长')
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, encrypted, label)
    },

    async load(owner) {
      assertUsable()
      const directory = ownerDirectory(owner)
      let entries: fs.Dirent[]
      try {
        entries = await readDirectoryEntries(directory, maximumBots, label)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bots: [], unreadable: 0 }
        throw error
      }
      const loaded = await Promise.all(entries.filter(({ name }) => isBotId(name)).map(async ({ name }) => {
        try {
          const content = await readSafeUtf8File(botFile(owner, name), label, botLimits.fileBytes)
          // 刚建好文件夹就断电，里面还没有内容，不算坏。
          if (content === null) return null
          const stored = parseStoredBot(storage.decryptString(Buffer.from(content, 'base64')))
          return stored?.botId === name ? stored : 'unreadable' as const
        } catch {
          return 'unreadable' as const
        }
      }))
      return {
        bots: loaded.filter((bot): bot is StoredBot => bot !== null && bot !== 'unreadable'),
        unreadable: loaded.filter((bot) => bot === 'unreadable').length,
      }
    },

    async save(owner, bot, isCurrent) {
      assertUsable()
      const file = botFile(owner, bot.botId)
      const content = JSON.stringify(bot)
      // 存进去的一定要读得回来，不然下次打开这个 Bot 就没了。
      if (!parseStoredBot(content)) throw new Error('Bot 数据格式不对，没有保存')
      const encrypted = storage.encryptString(content).toString('base64')
      if (encrypted.length > botLimits.fileBytes) throw new Error('Bot 数据太大，没有保存')
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, encrypted, label, {
        beforeReplace() {
          if (!isCurrent()) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
          if (findReparseComponent(file)) throw new Error('Bot 数据的位置不安全')
        },
      })
    },

    async remove(owner, botId) {
      const file = botFile(owner, botId)
      await removeSafeDataFile(file, label)
      await fs.promises.rmdir(path.dirname(file)).catch(() => undefined)
    },
  }
}
