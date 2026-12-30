import { createHash } from 'node:crypto'
import path from 'node:path'
import type { IpcHandlerContext } from '../ipc/handlers/context'
import type { ManagedSkillKeys } from '../managed-cli-key-store'
import { relaySiteEndpointIdForBaseUrl } from '../relay-sites'
import { assertSafeDataFile, readSafeUtf8File, readSafeUtf8FileSync, removeSafeDataFileSync, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { AgentsSnapshot } from '../ui-bridge/core/agents-contract'
import {
  parseXingmangAiSkillConfig, resolveXingmangAiSkillDirectories, XINGMANG_AI_CONFIG_FILE,
  XINGMANG_AI_LEGACY_SKILL_DIRECTORY, XINGMANG_AI_SKILL_DIRECTORY, XINGMANG_AI_USER_SKILL_ROOTS,
  type XingmangAiSkillConfig, type XingmangAiSkillKeyStore, type XingmangAiSkillSyncResult,
} from '../xingmang-ai-skill'

const label = '画图技能账号'
const choiceFile = 'image-skill-account.txt'
const configLabel = '画图技能配置'
const configLimit = 64 * 1024

function ownerOf(identity: string): string {
  return createHash('sha256').update(identity).digest('hex')
}

// 第一次升级后还没跑完同步就换号，不能把清掉凭据后的空配置当作首次安装。
// A → B → C，中间 B 没点切换，记录必须仍然属于 A。
export async function rememberClearedImageSkillOwner(directory: string, previous: string) {
  const file = path.join(directory, choiceFile)
  if (await readSafeUtf8File(file, label, 128) !== null) return
  await writeAtomicSafeUtf8File(file, ownerOf(previous), label, {
    beforeReplace() {
      if (readSafeUtf8FileSync(file, label, 128) !== null) throw new Error('画图技能的账号已变化。')
    },
  })
}

// 与同步范围一致：当前目录由技能模块选（避开客户自己的 images），另查旧名和早期两份。
function copyDirectories(home: string) {
  const directories = new Set(resolveXingmangAiSkillDirectories(home))
  for (const root of [...XINGMANG_AI_USER_SKILL_ROOTS, ['.codex', 'skills'], ['.gemini', 'skills']]) {
    directories.add(path.join(home, ...root, XINGMANG_AI_LEGACY_SKILL_DIRECTORY))
  }
  return directories
}

interface SkillCopy {
  raw: string | null
  active?: XingmangAiSkillConfig
}

// null 表示读不出来，切换前须停下，切换后仍要能退回其余几份。
type Copies = Map<string, SkillCopy | null>

// 清过登录信息的仍然是要换的那一份。只数写成的份数，不能发现其中一份没写成。
async function readCopies(home: string) {
  const copies: Copies = new Map()
  for (const directory of copyDirectories(home)) {
    try {
      const raw = await readSafeUtf8File(path.join(directory, XINGMANG_AI_CONFIG_FILE), configLabel, configLimit)
      if (raw === null) {
        if (assertSafeDataFile(path.join(directory, 'SKILL.md'), configLabel)) copies.set(directory, { raw })
        continue
      }
      const config = parseXingmangAiSkillConfig(JSON.parse(raw))
      copies.set(directory, { raw, active: config.apiKey || config.codexApiKey ? config : undefined })
    } catch {
      // JSON.parse may include a fragment of the file in its error.
      copies.set(directory, null)
    }
  }
  return copies
}

function matches(site: string, copy: XingmangAiSkillConfig, keys: ManagedSkillKeys | undefined) {
  return relaySiteEndpointIdForBaseUrl(site, 'claude', copy.baseUrl) !== null
    && (!copy.apiKey || (keys?.image?.key === copy.apiKey && keys.image.id === copy.keyId && keys.image.group === copy.group))
    && (!copy.codexApiKey || (site === 'solov' && keys?.codex?.key === copy.codexApiKey
      && keys.codex.id === copy.codexKeyId && keys.codex.group === copy.codexGroup))
}

function assertCopyUnchanged(file: string, raw: string | null) {
  if (readSafeUtf8FileSync(file, configLabel, configLimit) !== raw) throw new Error('画图技能配置已变化。')
}

// Only undo this account's writes. A later edit, logout or another switch
// must win even when it lands during an atomic replacement retry.
async function restoreCopies(
  account: { site: string; assertCurrent(): void },
  before: Copies, after: Copies, intended: ManagedSkillKeys,
) {
  for (const [directory, copy] of after) {
    if (!copy?.active || !matches(account.site, copy.active, intended)) continue
    const { raw } = copy
    const file = path.join(directory, XINGMANG_AI_CONFIG_FILE)
    const legacy = path.join(path.dirname(directory), XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
    const moved = path.basename(directory) === XINGMANG_AI_SKILL_DIRECTORY && !after.has(legacy)
    const prior = before.get(directory) ?? (moved ? before.get(legacy) : undefined)
    if (prior?.raw === raw) continue
    function beforeReplace() {
      account.assertCurrent()
      assertCopyUnchanged(file, raw)
    }
    try {
      if (prior?.raw != null) await writeAtomicSafeUtf8File(file, prior.raw, configLabel, { beforeReplace })
      else {
        beforeReplace()
        removeSafeDataFileSync(file, configLabel)
      }
    } catch {
      // 一份被占着也要继续恢复其余几份。调用方仍报失败并重新检查。
    }
  }
}

/** 换人或退出时依旧清掉明文。单独记住上次选择的站和账号，清空后的配置不等于允许下一个账号接管。 */
export function createImageSkillAccount(
  ctx: IpcHandlerContext, directory: string, write: (keys?: XingmangAiSkillKeyStore) => Promise<XingmangAiSkillSyncResult | undefined>,
) {
  const file = path.join(directory, choiceFile)
  const { options, accountService } = ctx
  let writing = false

  function capture() {
    const scope = ctx.currentBackupAccountId()
    const userId = accountService.getSessionState().account?.userId
    const site = accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    const home = options.xingmangAiSkill?.userHome
    if (!scope || !userId || !home) throw new Error('请先登录账号。')
    const owner = ownerOf(`${site}:${userId}`)
    function assertCurrent() {
      options.realmAccounts?.assertReady()
      if (scope !== ctx.currentBackupAccountId()) throw new Error('账号已变化，请重试。')
    }
    return { userId, site, home, owner, assertCurrent }
  }

  async function readKeys(account: ReturnType<typeof capture>) {
    const store = options.managedCliKeys
    if (store?.getSiteId?.() !== account.site) return
    return store.readSkillKeys?.(account.userId)
  }

  async function check(account: ReturnType<typeof capture>) {
    const stored = await readSafeUtf8File(file, label, 128)
    if (stored !== null && !/^[a-f0-9]{64}$/.test(stored)) throw new Error('无法确认画图技能原来使用的账号。')
    const copies = await readCopies(account.home)
    account.assertCurrent()
    const entries = [...copies.values()]
    if (entries.includes(null)) throw new Error('无法读取画图技能的账号设置。')
    const active = entries.flatMap(copy => copy?.active ? [copy.active] : [])
    let pending: AgentsSnapshot['imageSkillAccount']
    if (stored !== null && stored !== account.owner) pending = active.length ? 'another' : 'paused'
    else if (active.length) {
      // 升级时还没有选择记录。只要有一份现存配置核不准，就不能自动重签或覆盖。
      const keys = await readKeys(account)
      if (!active.every(copy => matches(account.site, copy, keys))) pending = 'unverified'
    }
    return { stored, copies, pending }
  }

  async function inspect(): Promise<AgentsSnapshot['imageSkillAccount']> {
    try {
      return (await check(capture())).pending
    } catch {
      return 'unreadable'
    }
  }

  async function synchronize(confirmed: boolean) {
    if (writing) return
    writing = true
    try {
      const account = capture()
      const { pending, stored, copies } = await check(account)
      account.assertCurrent()
      if (confirmed !== Boolean(pending)) return
      const store = options.managedCliKeys
      if (confirmed && (!store?.readSkillKeys || store.getSiteId?.() !== account.site)) return
      // 同步器允许缓存写入失败。这里记住本轮写入的来源只用于回退，成功必须用重新读出的记录证明。
      let intended: ManagedSkillKeys | undefined
      const keys: XingmangAiSkillKeyStore | undefined = store && {
        getSiteId: () => store.getSiteId?.() ?? '',
        read: id => store.read(id),
        async readSkillKeys(id) {
          intended = await store.readSkillKeys?.(id)
          return intended
        },
        async saveSkillKeys(id, next) {
          account.assertCurrent()
          intended = next
          await store.saveSkillKeys?.(id, next, { allowStandalone: true })
        },
      }
      let after: Copies | undefined
      let committed = false
      try {
        const result = await write(keys)
        account.assertCurrent()
        if (!result?.ready) return result
        if (confirmed) {
          after = await readCopies(account.home)
          const saved = await readKeys(account)
          intended ??= saved
          if (!after.size || after.size !== result.configured
            || ![...after.values()].every(copy => copy?.active && matches(account.site, copy.active, saved))) return
        }
        function verifyChoice() {
          account.assertCurrent()
          if (readSafeUtf8FileSync(file, label, 128) !== stored) throw new Error('画图技能的账号已变化。')
          if (after) {
            for (const [folder, copy] of after) {
              if (copy) assertCopyUnchanged(path.join(folder, XINGMANG_AI_CONFIG_FILE), copy.raw)
            }
          }
        }
        if (stored === account.owner) verifyChoice()
        else await writeAtomicSafeUtf8File(file, account.owner, label, { beforeReplace: verifyChoice })
        account.assertCurrent()
        committed = true
        return result
      } finally {
        if (confirmed && !committed && intended) {
          await restoreCopies(account, copies, after ?? await readCopies(account.home), intended)
        }
      }
    } finally {
      writing = false
    }
  }

  return {
    inspect,
    sync: () => synchronize(false),
    async switchToCurrent() {
      try {
        const result = await synchronize(true)
        return result?.ready === true
      } catch {
        return false
      }
    },
  }
}
