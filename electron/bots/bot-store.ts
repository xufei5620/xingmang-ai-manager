import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { readDirectoryEntries } from '../bounded-directory'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, readSafeUtf8FileSync, removeSafeDataFile, renameWithTransientRetry, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'
import { BotRequestError } from './bot-errors'
import { botLimits, isBotId, parseStoredBot, serializeStoredBot, type StoredBot } from './bot-schema'
import { COMPANION_LIMITS } from './contract'

export interface BotStore {
  readRequest(owner: RealmAccountOwner): Promise<string | null>
  writeRequest(owner: RealmAccountOwner, text: string, expected?: string): Promise<void>
  load(owner: RealmAccountOwner): Promise<{ readonly bots: readonly StoredBot[]; readonly unreadable: number; readonly newerVersion: number }>
  /** isCurrent 在换掉旧文件的前一刻再问一次：账号换了，就不写。 */
  save(owner: RealmAccountOwner, bot: StoredBot, isCurrent: () => boolean): Promise<void>
  remove(owner: RealmAccountOwner, botId: string): Promise<void>
}

/** 同一份内容重写也不会通过存档检查。与写盘失败分开，让本次运行正常收尾。 */
export class BotRecordError extends BotRequestError {
  constructor(message: string) {
    super('OPERATION_FAILED', message)
  }
}

const label = 'Bot 数据'
const maximumBots = 200
const maximumRequestBytes = 16 * 1024

function isRequestFileBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'EAGAIN'
}

/** 跟原子替换一样，只重试文件短时占用。每次都要重新核对路径和文件。 */
async function retryRequestFile<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      if (attempt >= 4 || !isRequestFileBusy(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt))
    }
  }
}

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

  // 只有读全了、却解不开或内容损坏的旧稿可以挪开。占用、权限、路径和未知版本都原样保留。
  function decodeRequest(encrypted: string): string | null {
    let data: unknown
    try {
      data = JSON.parse(storage.decryptString(Buffer.from(encrypted, 'base64')))
    } catch {
      assertUsable()
      return null
    }
    if (!data || typeof data !== 'object') return null
    if ('version' in data && data.version !== 1) {
      throw new BotRequestError('OPERATION_FAILED', '这份任务描述的版本暂不支持，请更新星芒后重试。')
    }
    return 'version' in data && 'text' in data && isRequestText(data.text) ? data.text : null
  }

  function damagedRequest(): BotRequestError {
    return new BotRequestError('OPERATION_FAILED', '本机的任务描述可能已损坏，原件已保留。可以重试或重新输入。')
  }

  function changedRequest(): BotRequestError {
    return new BotRequestError('OPERATION_FAILED', '任务描述已变化，请重新打开后再试。')
  }

  function readEncrypted(file: string): Promise<string | null> {
    return retryRequestFile(() => readSafeUtf8File(file, label, maximumRequestBytes))
  }

  async function readRequest(owner: RealmAccountOwner): Promise<string | null> {
    assertUsable()
    const encrypted = await readEncrypted(requestFile(owner))
    if (encrypted === null) return null
    const text = decodeRequest(encrypted)
    if (text === null) throw damagedRequest()
    return text || null
  }

  async function writeRequest(owner: RealmAccountOwner, text: string, expected?: string): Promise<void> {
    assertUsable()
    if (!isRequestText(text)) throw new Error('任务描述格式不对')
    const file = requestFile(owner)
    let original = await readEncrypted(file)
    const previous = original === null ? '' : decodeRequest(original)
    if (expected !== undefined && previous !== expected) throw changedRequest()
    if (previous === text) return
    if (previous === null && !text.trim()) throw damagedRequest()
    function checkOriginal() {
      if (readSafeUtf8FileSync(file, label, maximumRequestBytes) !== original) throw changedRequest()
    }
    if (text === '') {
      try {
        await retryRequestFile(() => {
          checkOriginal()
          return removeSafeDataFile(file, label)
        })
        return
      } catch (error) {
        // 删除仍被占用时，尝试原子换成加密的空稿。重启不再读出已经用过的那句话。
        if (!isRequestFileBusy(error)) throw error
      }
    }
    const encrypted = storage.encryptString(JSON.stringify({ version: 1, text })).toString('base64')
    if (encrypted.length > maximumRequestBytes) throw new Error('任务描述太长')
    ensureSafeDataDirectory(path.dirname(file), label)
    if (previous === null) {
      const damaged = `${file}.damaged-${randomUUID()}`
      await renameWithTransientRetry(file, damaged, () => {
        checkOriginal()
        if (assertSafeDataFile(damaged, label)) throw damagedRequest()
      })
      original = null
    }
    await writeAtomicSafeUtf8File(file, encrypted, label, { beforeReplace: checkOriginal })
  }

  return {
    readRequest,
    writeRequest,

    async load(owner) {
      assertUsable()
      const directory = ownerDirectory(owner)
      let entries: fs.Dirent[]
      try {
        entries = await readDirectoryEntries(directory, maximumBots, label)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bots: [], unreadable: 0, newerVersion: 0 }
        throw error
      }
      const loaded = await Promise.all(entries.filter(({ name }) => isBotId(name)).map(async ({ name }) => {
        try {
          const content = await readSafeUtf8File(botFile(owner, name), label, botLimits.fileBytes)
          // 刚建好文件夹就断电，里面还没有内容，不算坏。
          if (content === null) return null
          const stored = parseStoredBot(storage.decryptString(Buffer.from(content, 'base64')))
          if (stored === 'newerVersion') return stored
          return stored?.botId === name ? stored : 'unreadable' as const
        } catch {
          return 'unreadable' as const
        }
      }))
      return {
        bots: loaded.filter((bot): bot is StoredBot => bot !== null && typeof bot === 'object'),
        unreadable: loaded.filter((bot) => bot === 'unreadable').length,
        newerVersion: loaded.filter((bot) => bot === 'newerVersion').length,
      }
    },

    async save(owner, bot, isCurrent) {
      assertUsable()
      const file = botFile(owner, bot.botId)
      const content = serializeStoredBot(bot)
      // 存进去的一定要读得回来，不然下次打开这个 Bot 就没了。
      const restored = parseStoredBot(content)
      if (!restored || restored === 'newerVersion' || restored.stopReason !== bot.stopReason) throw new BotRecordError('Bot 数据格式不对，没有保存')
      const encrypted = storage.encryptString(content).toString('base64')
      if (encrypted.length > botLimits.fileBytes) throw new BotRecordError('Bot 数据太大，没有保存')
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
