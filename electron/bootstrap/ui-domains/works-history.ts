import { randomBytes } from 'node:crypto'
import { createHistoryVault } from '../../history-vault'
import { accountRealms } from '../../realm-account'
import type { RecoverySession } from '../../recovery-account'
import type { WorkHistoryItem, WorkHistoryPage, WorkHistoryQuery, WorkHistorySection } from '../../ui-bridge/core/works-contract'
import { readVaultAsset } from '../../vault-assets'
import type { VaultContext, VaultEntry } from '../../vault-context'
import { createVaultContext } from '../../vault-files'
import { inspectRecoveredWorks, type RecoveredWork } from '../../vault-recovered'
import { inspectSavedText, type SavedText } from '../../vault-saved-text'
import { readVaultText } from '../../vault-text'
import type { MediaWorkContent } from '../../work-view'
import type { UiDomainEnvironment } from './types'
import { saveHistoryMedia } from './works-history-save'

const sections: readonly WorkHistorySection[] = ['conversation', 'media', 'canvas', 'studio']
const pageSize = 24

export interface HistorySources {
  legacyOutputRoot(): string
  readonly legacyHome?: string
  captureRecovery?(): RecoverySession
}

interface HistoryIndex {
  readonly context: VaultContext
  readonly items: Record<WorkHistorySection, WorkHistoryItem[]>
  readonly originals: Map<string, VaultEntry | RecoveredWork | SavedText>
}

const sectionOf: Record<WorkHistoryItem['kind'], WorkHistorySection> = {
  conversation: 'conversation', phrases: 'conversation', image: 'media', video: 'media', canvas: 'canvas', prompts: 'canvas', studio: 'studio',
}

async function inspect(context: VaultContext, sources: HistorySources): Promise<HistoryIndex> {
  const items: HistoryIndex['items'] = { conversation: [], media: [], canvas: [], studio: [] }
  const originals: HistoryIndex['originals'] = new Map()
  const entries = await createHistoryVault(context).inspect({ includeTasks: false })
  context.assertCurrent()
  const recovered = sources.captureRecovery ? await inspectRecoveredWorks(context, sources.captureRecovery) : []
  context.assertCurrent()
  const saved = await inspectSavedText(context)
  context.assertCurrent()
  // 从找回提醒进来先看到这批结果，两个来源各自按日期倒排。存下的短文字各只有一条，放在最前面。
  const classic = [...entries].sort((a, b) => (b.recordedAt ?? 0) - (a.recordedAt ?? 0))
  for (const entry of [...saved, ...recovered, ...classic]) {
    const { kind, title, preview, state } = entry
    if (kind === 'task') continue
    // 文件编号、目录和实际归属不交给界面。同号的不同种类也不会指到对方。
    const id = 'history-' + randomBytes(16).toString('hex')
    items[sectionOf[kind]].push({ id, kind, title, preview, state })
    if (state === 'ready') originals.set(id, entry)
  }
  return { context, items, originals }
}

function pageOf({ items }: HistoryIndex, input: WorkHistoryQuery): WorkHistoryPage {
  const section = input.section ?? sections.find((key) => items[key].length > 0) ?? 'conversation'
  const counts = {
    conversation: items.conversation.length, media: items.media.length,
    canvas: items.canvas.length, studio: items.studio.length,
  }
  const query = input.query.toLowerCase()
  const matches = query ? items[section].filter((item) => item.title.toLowerCase().includes(query)) : items[section]
  const offset = Math.min(input.offset, Math.max(0, Math.ceil(matches.length / pageSize) - 1) * pageSize)
  return { section, counts, items: matches.slice(offset, offset + pageSize), total: matches.length, offset, limit: pageSize }
}

export interface HistoryMedia {
  readonly content: MediaWorkContent
  save(): Promise<boolean>
}

export function createWorksHistory(environment: UiDomainEnvironment, sources: HistorySources) {
  let current: Promise<HistoryIndex> | undefined

  function reset() {
    current = undefined
  }

  function start(): Promise<HistoryIndex> {
    const ticket = environment.captureAccount()
    if (!ticket) throw new Error('请先登录')
    const { siteId, userId, sessionRevision } = ticket.lease
    const realmId = siteId === 'xm' ? 'xm-account' : 'api-account'
    const realm = accountRealms[realmId]
    const context = createVaultContext({
      userData: environment.userDataDirectory, legacyOutputRoot: sources.legacyOutputRoot,
      installation: sources.legacyHome ? { home: sources.legacyHome } : undefined,
      windowsExecutionMode: environment.windowsExecution.mode,
    }, {
      siteId: realm.siteId, realmId, accountOrigin: realm.origin, userId: String(userId), sessionRevision,
    }, () => {
      if (!ticket.isCurrent() || ticket.lease.sessionRevision !== sessionRevision) throw new Error('账号已经切换')
    })
    const pending = inspect(context, sources)
    current = pending
    void pending.catch(() => { if (current === pending) reset() })
    return pending
  }

  async function list(input: WorkHistoryQuery): Promise<WorkHistoryPage> {
    // 进页才读旧库。同一页内切分类、搜索和翻页都用同一份名单，不能每敲一个字都把磁盘重读一遍。
    const pending = !current || !input.section ? start() : current
    const index = await pending
    index.context.assertCurrent()
    if (pending !== current) throw new Error('请重新读取以前的内容')
    return pageOf(index, input)
  }

  async function select(id: string) {
    const pending = current
    const index = await pending
    const entry = index?.originals.get(id)
    if (!index || !entry || pending !== current) throw new Error('请重新选择以前的内容')
    index.context.assertCurrent()
    return { context: index.context, entry }
  }

  async function read(id: string): Promise<string> {
    const { context, entry } = await select(id)
    const text = 'readSaved' in entry ? await entry.readSaved() : await readVaultText(context, entry)
    context.assertCurrent()
    return text
  }

  async function open(id: string, active: () => boolean): Promise<HistoryMedia> {
    const { context, entry } = await select(id)
    const { kind, title } = entry
    if ('readSaved' in entry || (kind !== 'image' && kind !== 'video')) throw new Error('请选择图片或视频')
    const guard = {
      ...context,
      assertCurrent() {
        context.assertCurrent()
        if (!active()) throw new Error('预览已关闭')
      },
    }
    const asset = 'readRecovered' in entry ? await entry.readRecovered(guard) : await readVaultAsset(guard, kind, entry.id)
    guard.assertCurrent()
    const mimeType = kind === 'video' ? 'video/mp4' : asset.extension === 'jpg' ? 'image/jpeg' : 'image/' + asset.extension
    // 隔离视图分段读取和另存为都使用这一次核过的原件，绝不重新解析界面传来的位置。
    const totalBytes = asset.bytes.length
    return {
      content: {
        kind, title,
        async read(selectRange) {
          guard.assertCurrent()
          const range = selectRange(totalBytes)
          const bytes = range ? asset.bytes.subarray(range.start, range.end + 1) : Buffer.alloc(0)
          return { bytes, totalBytes, mimeType }
        },
      },
      save: () => saveHistoryMedia(guard, asset, environment.mainWindow()),
    }
  }

  return { list, read, open, reset }
}
