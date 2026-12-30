import { createHash } from 'node:crypto'
import path from 'node:path'
import type { IpcHandlerContext } from '../ipc/handlers/context'
import { relaySiteEndpointIdForBaseUrl } from '../relay-sites'
import { readSafeUtf8File, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { AgentsSnapshot } from '../ui-bridge/core/agents-contract'
import {
  parseXingmangAiSkillConfig, resolveXingmangAiSkillDirectories, XINGMANG_AI_CONFIG_FILE,
  XINGMANG_AI_LEGACY_SKILL_DIRECTORY, XINGMANG_AI_USER_SKILL_ROOTS, type XingmangAiSkillSyncResult,
} from '../xingmang-ai-skill'

const label = '画图技能账号'
const choiceFile = 'image-skill-account.txt'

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
async function readCopies(home: string) {
  const directories = new Set(resolveXingmangAiSkillDirectories(home))
  for (const root of [...XINGMANG_AI_USER_SKILL_ROOTS, ['.codex', 'skills'], ['.gemini', 'skills']]) {
    directories.add(path.join(home, ...root, XINGMANG_AI_LEGACY_SKILL_DIRECTORY))
  }
  const copies = []
  for (const directory of directories) {
    const raw = await readSafeUtf8File(path.join(directory, XINGMANG_AI_CONFIG_FILE), '画图技能配置', 64 * 1024)
    if (raw === null) continue
    try {
      const config = parseXingmangAiSkillConfig(JSON.parse(raw))
      if (config.apiKey || config.codexApiKey) copies.push(config)
    } catch {
      // JSON.parse may include a fragment of the file in its error.
      throw new Error('无法读取画图技能的账号设置。')
    }
  }
  return copies
}

/** 换人或退出时依旧清掉明文。单独记住上次选择的站和账号，清空后的配置不等于允许下一个账号接管。 */
export function createImageSkillAccount(
  ctx: IpcHandlerContext, directory: string, write: () => Promise<XingmangAiSkillSyncResult | undefined>,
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

  async function matches(account: ReturnType<typeof capture>, copies: Awaited<ReturnType<typeof readCopies>>) {
    const store = options.managedCliKeys
    if (!store || store.getSiteId?.() !== account.site) return false
    const keys = await store.readSkillKeys?.(account.userId)
    return copies.every(copy => (
      relaySiteEndpointIdForBaseUrl(account.site, 'claude', copy.baseUrl) !== null
      && (!copy.apiKey || (keys?.image?.key === copy.apiKey && keys.image.id === copy.keyId && keys.image.group === copy.group))
      && (!copy.codexApiKey || (account.site === 'solov' && keys?.codex?.key === copy.codexApiKey
        && keys.codex.id === copy.codexKeyId && keys.codex.group === copy.codexGroup))
    ))
  }

  async function check(account: ReturnType<typeof capture>) {
    const stored = await readSafeUtf8File(file, label, 128)
    if (stored !== null && !/^[a-f0-9]{64}$/.test(stored)) throw new Error('无法确认画图技能原来使用的账号。')
    const copies = await readCopies(account.home)
    account.assertCurrent()
    if (stored !== null && stored !== account.owner) return copies.length ? 'another' : 'paused'
    // 升级时还没有选择记录。只要有一份现存配置核不准，就不能自动重签或覆盖。
    if (copies.length && !await matches(account, copies)) return 'unverified'
  }

  async function inspect(): Promise<AgentsSnapshot['imageSkillAccount']> {
    try {
      return await check(capture())
    } catch {
      return 'unreadable'
    }
  }

  async function synchronize(confirmed: boolean) {
    if (writing) return
    writing = true
    try {
      const account = capture()
      const pending = await check(account)
      account.assertCurrent()
      if (confirmed !== Boolean(pending)) return
      const result = await write()
      account.assertCurrent()
      if (!result?.ready) return result
      if (confirmed) {
        const copies = await readCopies(account.home)
        if (!copies.length || copies.length !== result.configured || !await matches(account, copies)) return
      }
      account.assertCurrent()
      if (await readSafeUtf8File(file, label, 128) !== account.owner) {
        await writeAtomicSafeUtf8File(file, account.owner, label, { beforeReplace: account.assertCurrent })
      }
      account.assertCurrent()
      return result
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
