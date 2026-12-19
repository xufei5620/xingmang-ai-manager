// 记录页（#1070 第 11 步，从 pages-management.tsx 原样搬来）：各工具的会话列表、按工具筛、搜索、详情和对话开头、
// 接着聊、归档与恢复、导出。pages-management.tsx 照旧转出这里的导出名；工具选单在 features/tools/provider-options.ts。
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  FolderOpen,
  MoreHorizontal,
  Play,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import {
  BrandIcon,
  Button,
  Card,
  Chips,
  Confirm,
  Dialog,
  Menu,
  Notice,
  PageHead,
  Pill,
  SearchInput,
  useToast,
  type MenuItem,
} from '../../ui'
import {
  RelativeTime,
  ListState,
  Pagination,
  ResultNotice,
  useOperation,
  useReloadWhenShown,
  useResource,
} from '../../business-common'
import { calendarDaysBefore } from '../../calendar-time'
import { isMissingWorkspace, recordResumable, recordResumeChoice, withoutRetiredSessions } from '../tools/recent-workspaces'
import { launchDeclined, resumeSessionNotice } from '../tools/launch-notice'
import type { V2Bridge } from '../../types'
import { isActiveProviderId, type ActiveProviderId } from '../../../../electron/catalog'
import { isProvider, providerName, providerOptions } from '../tools/provider-options'
import { turnActivityFiles, turnActivityHasNames, turnActivitySummary, type TurnActivity } from './turn-activity'
import './sessions.css'

// 已下线的 CLI（Gemini，yoyo 2026-10-14）不在这里：管理页不再列它的扩展、会话和备份。
type Provider = ActiveProviderId
type Session = Awaited<
  ReturnType<V2Bridge['listProviderSessions']>
>['items'][number]
type SessionCapabilities = Awaited<ReturnType<V2Bridge['listProviderSessions']>>['capabilities']
// 记录页显示着、窗口回到前面时，离上次读不到这么久就不再读（同 useNetworkLocation 的 focusRefreshIntervalMs）。
const recordsForegroundReloadMs = 30_000
// 搜索框停手这么久才拿去搜（R-3，同密钥页、订单页）。
const searchSettleMs = 300
// 详情里「对话开头」先给几条；多出来的点「查看全部」再展开，整段对话照旧都在。
const transcriptPreviewCount = 2
type SessionToolFilter = Provider | 'all'
/**
 * 工具按钮上的数。列表那一份已经按工具筛过、按搜索词滤过，数不出别的工具有几条，
 * 所以用不带筛选的那份统计。已下线的工具不算进「全部」。
 * 还没读到（或读不到）时返回 null，按钮上就不写数，免得像是真的一条没有。
 */
export function sessionToolCounts(
  byProvider: Partial<Record<string, number>> | undefined,
): Record<SessionToolFilter, number> | null {
  if (!byProvider) return null
  const counts: Record<SessionToolFilter, number> = { all: 0, claude: 0, codex: 0, grok: 0 }
  for (const option of providerOptions) {
    if (!isProvider(option.value)) continue
    const count = byProvider[option.value] ?? 0
    counts[option.value] = count
    counts.all += count
  }
  return counts
}
/**
 * 工具按钮摆哪几颗：没装、也一条记录都没有的工具不挂一颗写着 0 的按钮，像是那家出了问题。装着的照旧摆，
 * 0 条也摆；装的名单还没检测完时全摆（旧行为）；统计还没读到时先按装没装定，读到了有记录的再补上；
 * 正选着的那颗不收。
 */
export function visibleSessionToolOptions<T extends { value: string }>(
  options: readonly T[],
  installedProviders: readonly string[] | undefined,
  counts: Record<SessionToolFilter, number> | null,
  selected: string,
): T[] {
  if (installedProviders === undefined) return [...options]
  return options.filter((option) => option.value === selected
    || installedProviders.includes(option.value)
    || (isProvider(option.value) && (counts?.[option.value] ?? 0) > 0))
}
/** 表格标题下面那行小字：模型、几条消息；归档过的记录在后面标一句。条数不知道就不写，不写「未知 条」。 */
export function sessionRowMeta(session: Pick<Session, 'model' | 'messageCount' | 'archived'>): string {
  return [
    session.model || '未记录模型',
    session.messageCount === null ? '' : `${session.messageCount} 条消息`,
    session.archived ? '已归档' : '',
  ].filter(Boolean).join(' · ')
}
/**
 * 这一页列的工具里有没有记录没读出来（#2375 B22）。一时读不了的主进程已经自己再读过，到这里的是安全软件、
 * 权限挡着，超过上限没列全，或者 Codex 的记录格式认不出来。已下线的工具不算，跟列表一样。
 */
export function sessionsReadFailed(capabilities: SessionCapabilities | undefined): boolean {
  return Object.values(capabilities ?? {}).some((capability) => capability.readFailed === true && isActiveProviderId(capability.provider))
}

/** 一时读不了的原文，点进详情再试一次；确认只有摘要的才跳过。 */
export function shouldLoadSessionDetail(session: Pick<Session, 'detailAvailable' | 'detailReadFailed'>): boolean {
  return session.detailAvailable || session.detailReadFailed === true
}

/** 列表已加载完成且确认本机一条记录也没有（未在搜索、未按工具筛选）时，收起无意义的筛选栏，避免空态显得空旷。 */
export function shouldShowSessionsFilterBar(state: {
  loading: boolean
  error: string
  readFailed?: boolean
  hasData: boolean
  itemCount: number
  totalCount: number | null
  provider: string
  query: string
  keyword: string
}): boolean {
  const emptyUnfiltered =
    !state.loading
    && !state.error
    && !state.readFailed
    && state.hasData
    && state.itemCount === 0
    && (state.totalCount === null || state.totalCount === 0)
    && state.provider === 'all'
    && !state.query.trim()
    && !state.keyword
  return !emptyUnfiltered
}

function sessionTitle(session: Pick<Session, 'title'>) {
  return session.title || '未命名对话'
}

export type SessionDayBucket = 'today' | 'yesterday' | 'week' | 'older'

export const sessionDayLabels: Readonly<Record<SessionDayBucket, string>> = {
  today: '今天',
  yesterday: '昨天',
  week: '近 7 天',
  older: '更早',
}

/** 将会话的最后活动时间归入自然时间分段（今天 / 昨天 / 近 7 天 / 更早）。 */
export function sessionDayBucket(updatedAt: string | number | null | undefined, now = Date.now()): SessionDayBucket {
  const time = typeof updatedAt === 'number' ? updatedAt : updatedAt ? Date.parse(updatedAt) : Number.NaN
  const days = Number.isFinite(time) ? calendarDaysBefore(time, now) : null
  if (days === null) return 'older'
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days <= 7) return 'week'
  return 'older'
}

/** 保持后端返回的原序不变，按连续日期分段生成时间线分组。 */
export function groupSessionsByDay<T extends { updatedAt?: string | number | null }>(
  items: readonly T[],
  now = Date.now(),
): Array<{ bucket: SessionDayBucket; label: string; items: T[] }> {
  const groups: Array<{ bucket: SessionDayBucket; label: string; items: T[] }> = []
  for (const item of items) {
    const bucket = sessionDayBucket(item.updatedAt, now)
    const last = groups[groups.length - 1]
    if (last && last.bucket === bucket) last.items.push(item)
    else groups.push({ bucket, label: sessionDayLabels[bucket], items: [item] })
  }
  return groups
}

/** 会话详情气泡里的角色标签文案。 */
export function sessionRoleLabel(role: string): string {
  if (role === 'user') return '您'
  if (role === 'assistant') return 'AI'
  return role
}

const interactiveRowSelector = 'button, a, input, select, textarea, [role="menu"], [role="menuitem"], .xm-menu'

interface ClosestCapable {
  closest: (selector: string) => unknown
}

function asClosestCapable(value: unknown): ClosestCapable | null {
  return typeof value === 'object' && value !== null && 'closest' in value && typeof value.closest === 'function'
    ? (value as ClosestCapable)
    : null
}

/** 判断行内点击是否落在了按钮、SVG 图标或菜单等交互子控件上，避免误弹详情窗。 */
export function isRowInteractiveTarget(target: EventTarget | null, row: EventTarget): boolean {
  if (!target || target === row) return false
  const direct = asClosestCapable(target)
  if (direct) return Boolean(direct.closest(interactiveRowSelector))
  const parent = typeof target === 'object' && 'parentElement' in target ? asClosestCapable(target.parentElement) : null
  return Boolean(parent?.closest(interactiveRowSelector))
}
/**
 * 一轮最后那条 AI 回复下面的灰字：这一轮跑了什么命令、改了哪些文件。点开只列程序名和文件名，
 * 命令全文和文件内容主进程就没交过来（里面可能有密钥）。
 */
export function SessionTurnActivity({ activity }: { activity: TurnActivity }) {
  const summary = turnActivitySummary(activity)
  if (!turnActivityHasNames(activity))
    return <p className="v2-transcript-activity" data-testid="session-detail-turn-activity">{summary}</p>
  return (
    <details className="v2-transcript-activity" data-testid="session-detail-turn-activity">
      <summary>
        {summary}
        <ChevronDown size={12} aria-hidden="true" />
      </summary>
      <dl>
        {activity.files.length > 0 && (
          <div>
            <dt>修改过的文件</dt>
            <dd>{turnActivityFiles(activity)}</dd>
          </div>
        )}
        {activity.commandNames.length > 0 && (
          <div>
            <dt>执行过的命令（仅显示名称）</dt>
            <dd>{activity.commandNames.join('、')}</dd>
          </div>
        )}
      </dl>
    </details>
  )
}
export function SessionsPage({
  api,
  onSessionsChanged,
  onOpenTools,
  beforeResume,
  installedProviders,
  active,
}: {
  api: V2Bridge
  /**
   * 接着聊成功、归档或恢复之后通知外层：首页那份「最近」缓存要作废并重读。
   * 省略 = 不通知（旧行为）。
   */
  onSessionsChanged?: () => void
  /** 一条记录都没有时「去打开工具」：回首页「你的工具」。省略 = 不放这颗按钮。 */
  onOpenTools?: () => void
  /**
   * 「继续对话」真打开之前，先过首页「打开」那几道关：核对默认模型、没连好账号先去连、
   * Codex 老配置先修。过不了的原因照常抛出来，挂在页顶；返回 false = 不往下走（问话框里
   * 关掉了，或者中途换了账号）。省略 = 不检查（旧行为）。
   */
  beforeResume?: (provider: Provider) => Promise<boolean>
  /**
   * 装好的命令行工具：没装的那家「继续对话」按不动，说一句要先装好。
   * 缺省 = 还没检测完，不因此置灰（旧行为）。
   */
  installedProviders?: readonly string[]
  /**
   * 外壳说的「现在显示的是这一页」（同 BusinessActions.active）：再显示时、显示着窗口又回到前面时重读；
   * 缺省 = 只在第一次进来时读（旧行为）。
   */
  active?: boolean
}) {
  const toast = useToast()
  const [provider, setProvider] = useState<SessionToolFilter>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  // 框里的字和拿去搜的词分开（R-3）：停手 300 毫秒才搜，打一个词不再每个字都让主进程把各工具的
  // 会话文件夹翻一遍；清空马上搜。跟密钥页、订单页的搜索一个做法，换了词从第一页看起。
  const [keyword, setKeyword] = useState('')
  // 「同时搜索对话内容」（总单 Q4 C3）用的也是停手后的这个词：勾上以后每次搜要去翻最近一批对话，更不能每敲一个字翻一遍。
  const [searchContent, setSearchContent] = useState(false)
  useEffect(() => {
    const next = query.trim()
    if (next === keyword) return
    const timer = window.setTimeout(() => {
      setKeyword(next)
      setPage(1)
    }, next ? searchSettleMs : 0)
    return () => window.clearTimeout(timer)
  }, [query, keyword])
  // 换搜索词、换工具、翻页只是把同一批记录重新筛一遍：主进程几秒内扫过的那份直接用（R-3）。
  // 进页、再显示、点重新加载、归档删除之后走 reloadList，照旧现扫。
  const listScanned = useRef(false)
  const load = useCallback(() => {
    const reuseRecentScan = listScanned.current
    listScanned.current = true
    return api.listProviderSessions({
      provider,
      search: keyword,
      ...(searchContent ? { searchContent: true } : {}),
      page,
      pageSize: 20,
      ...(reuseRecentScan ? { reuseRecentScan } : {}),
    }).then((result) => ({ ...withoutRetiredSessions(result), requestedPage: page }))
  }, [api, provider, keyword, searchContent, page])
  const resource = useResource(load)
  // 删掉末页唯一一条以后，主进程按剩下的页数把页码退回上一页（provider-sessions.ts 的 Math.min）。
  // 这里跟着改成那一页，翻页器才不会停在「3 / 2」；只改这一次读的那个页码，读回来前客户又翻了页就不动。
  useEffect(() => {
    const result = resource.data
    if (result && result.page < result.requestedPage) {
      setPage((current) => current === result.requestedPage ? result.page : current)
    }
  }, [resource.data])
  function reloadList() {
    listScanned.current = false
    return resource.reload()
  }
  // 上面那排工具按钮的数量按全部记录算，不跟着当前的筛选和翻页走，所以另取一份不带过滤的。
  // 数量在分页之前算好。只取最小的一页，省下另外 99 条的原文和工作目录检查。
  const latestLoad = useCallback(
    () => api.listProviderSessions({ provider: 'all', page: 1, pageSize: 1 }).then(withoutRetiredSessions),
    [api],
  )
  const latestResource = useResource(latestLoad)
  // 没读全时不能报总数，但已找到的记录仍能证明某个卸载了的工具需要保留筛选入口。
  const knownCounts = sessionToolCounts(latestResource.error ? undefined : latestResource.data?.stats.byProvider)
  const counts = sessionsReadFailed(latestResource.data?.capabilities) ? null : knownCounts
  const readFailed = sessionsReadFailed(resource.data?.capabilities)
  const showReadWarningOnly = readFailed && !resource.error && resource.data?.items.length === 0
  const operation = useOperation()
  // 导出存不进去时按「换个位置再存」说，不说安装目录（D16）。
  const exportTarget = operation.failed === 'export' ? 'export' : undefined
  const [opened, setOpened] = useState<Session | null>(null)
  const [showAllMessages, setShowAllMessages] = useState(false)
  const detailId = opened && shouldLoadSessionDetail(opened) ? opened.id : null
  const detailLoad = useCallback(
    () => detailId ? api.getProviderSessionDetail(detailId) : Promise.resolve(null),
    [api, detailId],
  )
  const detailResource = useResource(detailLoad)
  const detail = detailResource.data?.session.id === detailId ? detailResource.data : null
  const selected = opened?.detailReadFailed && detail
    ? { ...detail.session, cwdExists: opened.cwd === detail.session.cwd ? opened.cwdExists : detail.session.cwdExists }
    : opened
  // 去过的页面只藏不卸：在终端里聊完回来，这一页还是第一次进来时那份，刚聊的那条不在，「继续对话」还挂在
  // 同一文件夹更早那条上；Claude Code、Grok CLI 按文件夹接最近一条（#292），点下去接上的是刚聊的
  // 那条。所以再显示时、显示着窗口又回到前面时，两份列表连同开着的详情一起重读，先摆着旧的、读回来再换。
  // 窗口那一下离上次读不到 30 秒就不读；本页「继续对话」打开了终端就清零，回来头一次切回窗口一定重读。
  const lastRead = useRef(Number.NEGATIVE_INFINITY)
  const reloadRecords = () => {
    lastRead.current = performance.now()
    void Promise.all([reloadList(), latestResource.reload(), ...(selected ? [detailResource.reload()] : [])])
  }
  useReloadWhenShown(active, reloadRecords)
  const latestReloadRecords = useRef(reloadRecords)
  useEffect(() => { latestReloadRecords.current = reloadRecords })
  useEffect(() => {
    if (!active) return
    // 进页、再显示的这一下本来就在读，从这里起算。
    lastRead.current = performance.now()
    function foreground() {
      if (document.visibilityState === 'hidden' || performance.now() - lastRead.current < recordsForegroundReloadMs) return
      latestReloadRecords.current()
    }
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [active])
  const view = (session: Session) => {
    setShowAllMessages(false)
    setOpened(session)
  }
  const capabilityOf = (session: Session) => resource.data?.capabilities[session.provider]
  const capability = selected ? capabilityOf(selected) : undefined
  // 装好的名单还没检测完时不算「没装」：宁可让它照旧去打开，也不把按钮错按灰。
  const notInstalled = (session: Session) =>
    installedProviders !== undefined && !installedProviders.includes(session.provider)
  /**
   * 归档、恢复只有 Codex 有（看 capability）。行上的「…」、归档行的「恢复」和详情里的按钮都走这里，
   * 所以动的是点到的那一条，不是详情里开着的那条。
   */
  const archive = (session: Session) => {
    if (!capabilityOf(session)?.operations[session.archived ? 'restore' : 'archive']) return
    const title = sessionTitle(session)
    void operation.execute(
      'archive',
      async () => {
        if (session.archived) await api.restoreSession(session.nativeId)
        else await api.archiveSession(session.nativeId)
        setOpened(null)
        // 归档会把记录移出 CLI 自己的目录,那个文件夹的「最近一条」也就变了,
        // 所以按钮的判断依据要跟着一起重读。首页「最近」缓存着同一份列表，
        // 不通知它的话一分钟内回首页还看得到刚归档的那条（#544）。
        onSessionsChanged?.()
        await Promise.all([reloadList(), latestResource.reload()])
      },
      session.archived ? `已恢复「${title}」` : `已归档「${title}」`,
    )
  }
  const [deleting, setDeleting] = useState<Session | null>(null)
  /**
   * 彻底删除只传会话 id,要删哪些文件由主进程重新找出来并校验。删掉之后和归档
   * 一样,那个文件夹的「最近一条」变了,首页「最近」也要作废(#544)。
   */
  const remove = () => {
    const target = deleting
    if (!target || !capabilityOf(target)?.operations.delete) return
    void operation.execute(
      'delete-session',
      async () => {
        try {
          await api.deleteProviderSession(target.id)
        } finally {
          setDeleting(null)
        }
        setOpened(null)
        onSessionsChanged?.()
        await Promise.all([reloadList(), latestResource.reload()])
      },
      `已删除「${sessionTitle(target)}」`,
    )
  }
  const canExport = (session: Session) =>
    Boolean(capabilityOf(session)?.operations.exportMarkdown) && session.detailAvailable
  const exportSession = (session: Session) => {
    if (!canExport(session)) return
    void operation.execute(
      'export',
      () => api.exportProviderSession(session.id),
      (result) =>
        result
          ? {
              text: `已导出 ${result.messages} 条消息：${result.outputPath}${result.truncated ? '；源记录不完整，已在文件中标记' : ''}`,
              revealPath: result.outputPath,
            }
          : null,
    )
  }
  /**
   * 三家命令行都能按对话编号接(0.2.25 S1):带上这条记录的 id,主进程从记录里读出编号、
   * 核对过文件夹再接,点哪条接哪条,所以每条没归档、记了文件夹的记录都有按钮
   * (recordResumable),也不用像以前那样先读一份最新的对一次。归档过的记录已经被移出
   * CLI 自己的目录,它找不到,所以归档记录不给按钮。
   */
  const resume = (session: Session) => {
    const provider = session.provider
    // 列表里本来就不收已下线工具的记录；万一漏进来一条，也不替它打开。
    if (!recordResumable(session) || session.cwdExists === false || !isProvider(provider))
      return
    // 「…」里的「继续对话」不置灰，点了说清楚为什么接不上；行上和详情里的按钮是灰的，悬停有同一句。
    if (notInstalled(session)) {
      toast.show(`需先安装 ${providerName(provider)} 才能继续对话`, 'warn')
      return
    }
    void operation.execute(
      'resume',
      async () => {
        // 首页「继续对话」打开前要过的那几道关，这里以前一道都没过（第四十批 B）。不往下走就和
        // 问话框里点了关掉一样：什么都不打开，不报错，也不说「已打开」。
        if (beforeResume && !(await beforeResume(provider))) return null
        try {
          const choice = recordResumeChoice(session)
          const result = await (typeof choice === 'object'
            ? api.launchCli(provider, session.cwd, 'resumeLast', choice.resumeSessionId)
            : api.launchCli(provider, session.cwd, 'resumeLast'))
          // 选了「暂不打开」就什么都没开，首页那份「最近」也没变。
          if (!launchDeclined(result)) {
            onSessionsChanged?.()
            // 终端里这就要多出新的对话，从终端回来头一次切回窗口不管隔了多久都重读。
            lastRead.current = Number.NEGATIVE_INFINITY
          }
          return result
        } catch (cause) {
          // 列表出来之后目录才被删掉的那一瞬间:按钮还亮着,但已经接不上了。
          // 主进程那句「项目文件夹不存在，请重新选择」是给目录选择器写的,这里
          // 没有选择器可退(换个目录就接不上这条对话),所以换一句实话,并把
          // 列表重读一遍让这一行跟着置灰。
          if (!isMissingWorkspace(cause)) throw cause
          void Promise.all([reloadList(), latestResource.reload()])
          throw new Error('该记录的文件夹已不存在，无法继续上次的对话。')
        }
      },
      // 项目文件夹中的设置会盖过当前账号时，那句提醒跟在成功提示后面，不另弹一条。
      (result) =>
        result === null
          ? null
          : resumeSessionNotice(result, providerName(session.provider), session.cwd),
    )
  }
  /** 行上和详情里「继续对话」那颗按钮的悬停说明：按不动时说为什么。 */
  const resumeTitle = (session: Session) =>
    session.cwdExists === false
      ? '该记录的文件夹已不存在，无法继续上次的对话'
      : notInstalled(session)
        ? `需先安装 ${providerName(session.provider)}`
        : '继续这次对话'
  /**
   * 只传会话 id,不传路径:工作目录由主进程从记录里取并校验(必须是真实存在的
   * 文件夹),界面没有办法让资源管理器去打开别的位置。目录已经不在的那一行按钮
   * 是灰的,这里再挡一道,免得列表出来之后目录才被删掉。
   */
  const openDirectory = (session: Session) => {
    if (!session.cwd || session.cwdExists === false) return
    void operation.execute(
      'open-directory',
      async () => {
        try {
          return await api.openProviderSessionDirectory(session.id)
        } catch (cause) {
          // 目录刚被删掉的那一瞬间:按钮还亮着,主进程已经打不开了。顺手把列表
          // 重读一遍,让这一行跟着置灰。
          void Promise.all([reloadList(), latestResource.reload()])
          throw cause
        }
      },
      `已打开 ${session.cwd}`,
    )
  }
  const copySessionId = (session: Session) => {
    void navigator.clipboard.writeText(session.nativeId).then(
      () => toast.show('对话编号已复制', 'ok'),
      () => toast.show('复制失败，请手动选中此行文字复制。', 'warn'),
    )
  }
  const busy = Boolean(operation.busy)
  /** 行上「…」里的几项：去掉与行内按钮重复的「继续对话」，补清晰「查看详情」入口；其余按这一家的能力给。 */
  const rowMenu = (session: Session): Array<MenuItem | 'divider'> => {
    const missingWorkspace = session.cwdExists === false
    const operations = capabilityOf(session)?.operations
    const items: Array<MenuItem | 'divider'> = [
      { label: '查看详情', icon: FileText, onSelect: () => view(session), testId: `sessions-menu-detail-${session.id}` },
    ]
    if (session.cwd)
      items.push({ label: '打开文件夹', icon: FolderOpen, disabled: busy || missingWorkspace, onSelect: () => openDirectory(session), testId: `sessions-open-directory-${session.id}` })
    items.push({ label: '导出对话', icon: Download, disabled: busy || !canExport(session), onSelect: () => exportSession(session), testId: `sessions-menu-export-${session.id}` })
    if (operations?.[session.archived ? 'restore' : 'archive'])
      items.push({ label: session.archived ? '取消归档' : '归档', icon: Archive, disabled: busy, onSelect: () => archive(session), testId: `sessions-menu-archive-${session.id}` })
    if (operations?.delete)
      items.push('divider', { label: '彻底删除', icon: Trash2, danger: true, disabled: busy, onSelect: () => setDeleting(session), testId: `sessions-menu-delete-${session.id}` })
    return items
  }
  const showFilterBar = shouldShowSessionsFilterBar({
    loading: resource.loading,
    error: resource.error,
    readFailed,
    hasData: resource.data !== null,
    itemCount: resource.data?.items.length ?? 0,
    totalCount: counts ? counts.all : null,
    provider,
    query,
    keyword,
  })
  const messages = detail?.messages ?? []
  const shownMessages = showAllMessages ? messages : messages.slice(0, transcriptPreviewCount)
  const hiddenMessages = messages.length - shownMessages.length
  const selectedCount = selected?.messageCount ?? detail?.messageStats.total ?? null
  const dayGroups = groupSessionsByDay(resource.data?.items ?? [])
  return (
    <section
      className="v2-page"
      data-page-id="sessions"
      data-testid="page-sessions"
    >
      <PageHead
        title="记录"
        lead="本机各命令行工具的对话均在此处，可查看并继续对话。"
        actions={
          <Button
            variant="ghost"
            icon={RefreshCw}
            loading={resource.loading}
            aria-label="重新加载"
            title="重新加载"
            onClick={() => void Promise.all([reloadList(), latestResource.reload()])}
            testId="sessions-reload"
          />
        }
      />
      {showFilterBar && (
        <div className="v2-filter-bar" data-testid="sessions-filter-bar">
          <Chips
            label="按工具筛选"
            value={provider}
            options={[
              { value: 'all', label: '全部', count: counts?.all, testId: 'sessions-tool-all' },
              ...visibleSessionToolOptions(providerOptions, installedProviders, knownCounts, provider).map((option) => ({
                value: option.value,
                label: option.label,
                count: counts && isProvider(option.value) ? counts[option.value] : undefined,
                leading: <BrandIcon tool={option.value} size={16} />,
                testId: `sessions-tool-${option.value}`,
              })),
            ]}
            onChange={(value) => {
              if (!isProvider(value) && value !== 'all') return
              setProvider(value)
              setPage(1)
              // 上一个工具的红条不跟到下一个工具上。
              operation.clear()
            }}
          />
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索标题、文件夹或模型"
            testId="sessions-search"
          />
          <label className="v2-sessions-search-content">
            <input
              type="checkbox"
              className="xm-checkbox"
              checked={searchContent}
              onChange={(event) => {
                setSearchContent(event.target.checked)
                // 刚勾上时手里的词立刻去翻，不再等停手那一下。
                setKeyword(query.trim())
                setPage(1)
              }}
              data-testid="sessions-search-content"
            />
            <span>同时搜索对话内容</span>
          </label>
        </div>
      )}
      {searchContent && query.trim() !== '' && (resource.loading || query.trim() !== keyword) && (
        <p className="v2-sessions-searching" role="status" data-testid="sessions-search-content-status">
          正在搜索对话内容…
        </p>
      )}
      <ResultNotice
        {...operation}
        onReveal={(path) => api.revealExportedFile(path)}
        target={exportTarget}
      />
      {readFailed && (
        <Notice
          tone="warn"
          title="部分记录未能读取"
          body={null}
          testId="sessions-read-failed"
          actions={
            <Button
              size="sm"
              variant="secondary"
              loading={resource.loading}
              onClick={() => void Promise.all([reloadList(), latestResource.reload()])}
              testId="sessions-read-failed-retry"
            >
              重新读取
            </Button>
          }
        />
      )}
      {!showReadWarningOnly && <Card padding="none">
        <ListState
          page="sessions"
          noun="记录"
          {...resource}
          error={resource.error}
          count={resource.data?.items.length ?? 0}
          // 空状态说的是现在这份结果搜的那个词，不是框里还没停手的字。
          query={keyword}
          filtered={Boolean(keyword)}
          retry={() => void reloadList()}
          clear={() => setQuery('')}
          emptyDescription="通过首页打开工具后，对话记录将显示在此处。"
          searchTitle={searchContent ? `最近的对话中未找到「${keyword}」` : '未找到相关记录'}
          searchDescription="请更换关键词，或切换到「全部」查看。"
          action={
            onOpenTools && (
              <Button size="sm" onClick={onOpenTools} testId="sessions-empty-open-tools">
                去打开工具
              </Button>
            )
          }
        >
          <div className="xm-table-wrap">
          <table className="v2-sessions-table">
            <thead>
              <tr>
                <th scope="col">标题</th>
                <th scope="col">工具</th>
                <th scope="col">项目文件夹</th>
                <th scope="col">最后活动</th>
                <th scope="col"><span className="xm-visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {dayGroups.map((group, groupIndex) => (
                <Fragment key={`${group.bucket}-${groupIndex}`}>
                  <tr className="v2-sessions-day-row" data-day-bucket={group.bucket} data-testid={`sessions-day-${group.bucket}`}>
                    <td colSpan={5}>
                      <div className="v2-sessions-day-head">
                        <span className="v2-sessions-day-dot" aria-hidden="true" />
                        <span className="v2-sessions-day-label">{group.label}</span>
                        <span className="v2-sessions-day-count">{group.items.length} 条</span>
                        <span className="v2-sessions-day-line" aria-hidden="true" />
                      </div>
                    </td>
                  </tr>
                  {group.items.map((session) => {
                    // 文件夹被删掉或搬走之后,CLI 按目录找回对话这条路就断了。按钮留在
                    // 原位但按不动,悬停说一句为什么——把它藏起来的话,用户只会觉得
                    // 「昨天还有的按钮今天没了」。
                    const missingWorkspace = session.cwdExists === false
                    const canResume = recordResumable(session)
                    const title = sessionTitle(session)
                    const operations = capabilityOf(session)?.operations
                    return (
                      <tr
                        key={session.id}
                        className="v2-sessions-item-row"
                        onClick={(event) => {
                          if (!isRowInteractiveTarget(event.target, event.currentTarget)) view(session)
                        }}
                        data-testid={`sessions-row-${session.id}`}
                      >
                        <td>
                          <button type="button" className="v2-sessions-open" onClick={() => view(session)} data-testid={`sessions-view-${session.id}`}>
                            <span className="v2-sessions-open-head">
                              <strong>{title}</strong>
                              <ChevronRight size={13} className="v2-sessions-open-chevron" aria-hidden="true" />
                            </span>
                            <small>{sessionRowMeta(session)}</small>
                          </button>
                        </td>
                        <td>
                          <span className="v2-sessions-tool"><BrandIcon tool={session.provider} size={18} />{providerName(session.provider)}</span>
                        </td>
                        <td className="v2-sessions-dir">
                          {missingWorkspace ? (
                            <span className="v2-sessions-dir-gone" title="该文件夹已不存在" data-testid={`sessions-missing-${session.id}`}>
                              <TriangleAlert size={13} aria-hidden="true" />
                              <span className="xm-visually-hidden">该文件夹已不存在：</span>
                              <span>{session.cwd || '未记录文件夹'}</span>
                            </span>
                          ) : (
                            <span title={session.cwd || undefined}>{session.cwd || '未记录文件夹'}</span>
                          )}
                        </td>
                        <td className="v2-sessions-when"><RelativeTime value={session.updatedAt} /></td>
                        <td className="v2-sessions-actions">
                          {session.archived && operations?.restore ? (
                            <Button size="xs" disabled={busy} onClick={() => archive(session)} testId={`sessions-restore-${session.id}`}>
                              恢复
                            </Button>
                          ) : canResume ? (
                            <Button
                              size="xs"
                              icon={Play}
                              disabled={busy || missingWorkspace || notInstalled(session)}
                              onClick={() => resume(session)}
                              title={resumeTitle(session)}
                              testId={`sessions-resume-${session.id}`}
                            >
                              继续对话
                            </Button>
                          ) : null}
                          <Menu
                            label={`「${title}」更多操作`}
                            testId={`sessions-menu-${session.id}`}
                            anchor={<Button size="sm" variant="ghost" icon={MoreHorizontal} aria-label={`「${title}」更多操作`} />}
                            items={rowMenu(session)}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
          </div>
        </ListState>
      </Card>}
      <Pagination
        page={resource.data?.page ?? page}
        total={resource.data?.total ?? 0}
        failed={Boolean(resource.error)}
        onChange={setPage}
      />
      <Dialog
        open={Boolean(selected)}
        title={selected?.title || '记录详情'}
        width={640}
        onClose={() => {
          setOpened(null)
        }}
        testId="session-detail-drawer"
        footer={
          selected && (
            <>
              {capability?.operations.delete && (
                <span className="v2-dialog-footer-start">
                  <Button
                    variant="danger"
                    icon={Trash2}
                    disabled={busy}
                    onClick={() => setDeleting(selected)}
                    testId="session-detail-delete"
                  >
                    彻底删除
                  </Button>
                </span>
              )}
              <Button
                variant="ghost"
                icon={Download}
                title="导出对话"
                disabled={!canExport(selected) || busy}
                onClick={() => exportSession(selected)}
                testId="session-detail-export"
              >
                导出对话
              </Button>
              {!selected.archived && capability?.operations.archive && (
                <Button variant="ghost" icon={Archive} disabled={busy} onClick={() => archive(selected)}>
                  归档
                </Button>
              )}
              <Button onClick={() => setOpened(null)}>关闭</Button>
              {selected.archived
                ? capability?.operations.restore && (
                    <Button variant="primary" disabled={busy} onClick={() => archive(selected)} testId="session-detail-restore">
                      取消归档
                    </Button>
                  )
                : recordResumable(selected) && (
                    <Button
                      variant="primary"
                      icon={Play}
                      disabled={busy || selected.cwdExists === false || notInstalled(selected)}
                      onClick={() => resume(selected)}
                      title={resumeTitle(selected)}
                      testId="session-detail-resume"
                    >
                      继续对话
                    </Button>
                  )}
            </>
          )
        }
      >
        {selected && (
          <>
            <div className="v2-session-detail-head">
              <span className="v2-sessions-tool"><BrandIcon tool={selected.provider} size={18} />{providerName(selected.provider)}</span>
              <Pill>{selected.model || '未记录模型'}</Pill>
              {selected.archived && <Pill>已归档</Pill>}
            </div>
            {selected.cwdExists === false && (
              <p className="v2-session-detail-gone" role="note">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>项目文件夹 {selected.cwd} 已不存在，无法继续上次的对话。</span>
              </p>
            )}
            <ResultNotice
              {...operation}
              onReveal={(path) => api.revealExportedFile(path)}
              target={exportTarget}
            />
            <dl className="v2-session-detail-kv">
              <div>
                <dt>项目文件夹</dt>
                <dd>
                  <span className="xm-mono">{selected.cwd || '未记录文件夹'}</span>
                  {Boolean(selected.cwd) && selected.cwdExists !== false && (
                    <button type="button" className="v2-link-button" disabled={busy} onClick={() => openDirectory(selected)} data-testid="session-detail-open-directory">
                      打开
                    </button>
                  )}
                </dd>
              </div>
              <div>
                <dt>消息</dt>
                <dd>{selectedCount === null ? '未知' : `${selectedCount} 条`}</dd>
              </div>
              <div>
                <dt>开始于</dt>
                <dd><RelativeTime value={selected.createdAt} /></dd>
              </div>
              <div>
                <dt>最后活动</dt>
                <dd><RelativeTime value={selected.updatedAt} /></dd>
              </div>
              <div>
                <dt>对话编号</dt>
                <dd>
                  <span className="xm-mono">{selected.nativeId}</span>
                  <Button size="xs" variant="ghost" icon={Copy} aria-label="复制对话编号" title="复制对话编号" onClick={() => copySessionId(selected)} testId="session-detail-copy-id" />
                </dd>
              </div>
            </dl>
          </>
        )}
        {selected && !shouldLoadSessionDetail(selected) && (
          <p className="v2-transcript-missing" data-testid="session-detail-summary-only">
            该记录仅有摘要，对话原文已不在本机
          </p>
        )}
        <ResultNotice
          error={detailResource.error}
          detail={detailResource.detail}
          retry={detailResource.error ? { label: '重试读取', onClick: () => void detailResource.reload() } : undefined}
        />
        {/* 回到窗口时连详情一起重读：正读着的对话先摆着、读回来再换，不闪成「正在读取」，展开的「查看全部」也不收回去。 */}
        {detailResource.loading && !detail ? (
          <p role="status">正在读取对话…</p>
        ) : shownMessages.length > 0 ? (
          <section className="v2-session-transcript">
            <h3>对话开头</h3>
            <div className="v2-transcript" data-testid="session-detail-transcript">
              {shownMessages.map((message, i) => {
                const isUser = message.role === 'user'
                const roleName = sessionRoleLabel(message.role)
                return (
                  <Fragment key={i}>
                    <article
                      className={isUser ? 'v2-transcript-me v2-transcript-card' : 'v2-transcript-ai v2-transcript-card'}
                      data-role={message.role}
                    >
                      <header className="v2-transcript-card-head">
                        {!isUser && (
                          <span className="v2-transcript-avatar" aria-hidden="true">
                            <BrandIcon tool={selected?.provider} size={14} />
                          </span>
                        )}
                        <span className={isUser ? 'v2-transcript-role is-user' : 'v2-transcript-role is-ai'}>
                          {roleName}
                        </span>
                      </header>
                      <p className="v2-transcript-card-body">{message.text}</p>
                    </article>
                    {!isUser && message.activity && <SessionTurnActivity activity={message.activity} />}
                  </Fragment>
                )
              })}
              {hiddenMessages > 0 && (
                <p className="v2-transcript-more">
                  后面还有 {hiddenMessages} 条消息
                  <Button size="xs" variant="ghost" onClick={() => setShowAllMessages(true)} testId="session-detail-show-all">
                    查看全部
                  </Button>
                </p>
              )}
            </div>
          </section>
        ) : selected?.detailAvailable && detail && !detailResource.error ? (
          <p className="v2-transcript-missing" data-testid="session-detail-empty-messages">
            该记录暂无可展示的对话消息。
          </p>
        ) : null}
        {detail?.messagesTruncated && (
          <Notice
            tone="warn"
            title="仅显示部分对话"
            body="如需查看完整对话，请点击「导出对话」。"
          />
        )}
      </Dialog>
      <Confirm
        open={Boolean(deleting)}
        title={`彻底删除「${deleting ? sessionTitle(deleting) : ''}」？`}
        body={
          <>
            <p>
              将从本机删除该对话，其中粘贴过的代码、密码和聊天内容将一并删除，且无法恢复。
            </p>
            <p>仅删除此条，不影响其他记录及项目文件。如需保留，请先点击「导出对话」。</p>
          </>
        }
        okLabel="彻底删除"
        cancelLabel="暂不删除"
        danger
        loading={operation.busy === 'delete-session'}
        onClose={() => setDeleting(null)}
        onOk={remove}
        testId="session-delete-confirm"
      />
    </section>
  )
}
