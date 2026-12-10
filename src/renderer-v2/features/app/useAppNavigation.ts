import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { AuthMode } from '../auth'
import { chatParametersSection, createLibrarySection } from '../shell/command-search'
import type { FeedbackRequest } from '../../pages-maintenance'
import { accountTabs, resolveAccountLanding, resolveFeedbackLanding, settingsGroups, settingsItems, type SettingsGroupId } from '../../registry/business'
import { createPageAlias, extensionPageAlias, pages, retiredPageAlias, settingsPageAlias, type PageId } from '../../registry/pages'
import { requestExtensionsView } from './extension-tool-intent'
import { hasPendingSettingsGroup, requestSettingsGroup } from './settings-group-intent'
import { requestRowFocus } from './row-focus'
import type { AppApi, AppToast, Perform } from './runtime-context'

export type AccountTab = typeof accountTabs[number]['value']

const maxNavigationHistory = 20

/** 根据进入个人中心前的来源页生成左上角返回按钮文案；从首页进来照旧写「回首页」。 */
export function backLabelForPage(origin: PageId): string {
  if (origin === 'home' || origin === 'account') return '回首页'
  const label = pages.find((entry) => entry.id === origin)?.label
  return label ? `返回${label}` : '回首页'
}

/** 切页时把上一页压进返回栈：原地刷新不重复入栈，栈深上限保留最近记录。 */
export function pushNavigationHistory(history: readonly PageId[], from: PageId, to: PageId, max = maxNavigationHistory): PageId[] {
  if (from === to) return [...history]
  const next = [...history, from]
  return next.length > max ? next.slice(next.length - max) : next
}

/** 从返回栈弹出最近一个允许进入的目标页，跳过当前已退出登录或不可访问的旧记录。 */
export function resolveBackTarget(history: readonly PageId[], canEnter: (page: PageId) => boolean): { target: PageId | null; rest: PageId[] } {
  const rest = [...history]
  while (rest.length > 0) {
    const candidate = rest.pop()!
    if (canEnter(candidate)) return { target: candidate, rest }
  }
  return { target: null, rest: [] }
}

/** 全局后退快捷键：Windows / Linux 用 Alt+←，macOS 用 ⌘[。 */
export function isBackShortcut(
  event: { key: string; code?: string; altKey: boolean; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean },
  isMac: boolean,
): boolean {
  if (isMac) {
    return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      && (event.key === '[' || event.key === '【' || event.code === 'BracketLeft')
  }
  return event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowLeft'
}

interface AppNavigationOptions {
  app: AppApi
  perform: Perform
  toast: AppToast
  accelerationAvailable: boolean
  restoring: boolean
  restoreRetrying: boolean
  authenticated: boolean
  scope: string
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setGuide: Dispatch<SetStateAction<boolean>>
}

/**
 * 现在摆着哪一页、各页要落到哪一格。侧栏、顶部搜索、托盘、系统通知、教程和错误框都走 navigate：
 * 老页面名在这里换成新位置，要登录的页没登录就先开登录框。
 */
export function useAppNavigation({ app, perform, toast, accelerationAvailable, restoring, restoreRetrying, authenticated, scope, setAuth, setGuide }: AppNavigationOptions) {
  const [page, setPageState] = useState<PageId>('home')
  const pageRef = useRef<PageId>('home')
  const [history, setHistoryState] = useState<PageId[]>([])
  const historyRef = useRef<PageId[]>([])
  const [accountOrigin, setAccountOriginState] = useState<PageId>('home')
  const accountOriginRef = useRef<PageId>('home')
  const [tutorialReturn, setTutorialReturn] = useState(false)
  const setPage: Dispatch<SetStateAction<PageId>> = useCallback((next) => {
    setPageState((previous) => {
      const resolved = typeof next === 'function' ? next(previous) : next
      pageRef.current = resolved
      return resolved
    })
  }, [])
  const setHistory = useCallback((next: PageId[]) => {
    historyRef.current = next
    setHistoryState(next)
  }, [])
  const setAccountOrigin = useCallback((origin: PageId) => {
    accountOriginRef.current = origin
    setAccountOriginState(origin)
  }, [])
  const [chatScope, setChatScope] = useState<string | null>(null)
  const [chatParametersPending, setChatParametersPending] = useState(false)
  // 教程、引导里的「打开视频剪辑」：落到「创作」，由它接着最近那一条视频（没有就新开一条），接住以后放下。
  const [createVideoPending, setCreateVideoPending] = useState(false)
  // 顶部搜索的「作品库」：落到「创作」，右边换成作品库，接住以后放下。
  const [createLibraryPending, setCreateLibraryPending] = useState(false)
  const [visitedPages, setVisitedPages] = useState<Partial<Record<PageId, string>>>({})
  // 设置页现在摆出来的是哪一组（搜索时为空）：人在「版本更新」那组时，更新气泡不再重复说卡上那件事。
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroupId | null>(null)
  // 带序号：已经停在「我的订单」时再点「充值」，值还是上次那个 'wallet'，
  // 光比值 React 不会重新切过去（全面检测 Q29），同 tutorialTopic。
  // rechargeAmount：从活动卡片点某一档进充值页时带上，充值页直接选好这一档。
  const [accountTab, setAccountTab] = useState<{ sequence: number; value: AccountTab; rechargeAmount?: number }>({ sequence: 0, value: 'overview' })
  // 教程页停在哪一章。页面挂上之后只是 hidden 不会重新挂载，所以每次跳转都换一个
  // sequence，教程页才接得住第二次、第三次跳过来。
  const [tutorialTopic, setTutorialTopic] = useState<{ sequence: number; id: string; query?: string; extra?: string } | null>(null)
  // 设置页只在挂载时取一次要落的分组（settings-group-intent），已经打开过再点名
  // 某一组就换个 key 让它重新挂一次，否则会停在上次看的那组（全面检测 Q48）。
  const [settingsRequest, setSettingsRequest] = useState(0)
  // 搜索里的「开始检查」：人已经在检查页上时换个 key 重挂一次，挂上就重查；不在检查页时跳过去本来就会重查。
  const [healthRequest, setHealthRequest] = useState(0)
  // 反馈与客服要落的页签（「查看日志」落「运行日志」）。页面挂上以后只藏不卸，带序号才接得住第二次，同 accountTab。
  const [feedbackRequest, setFeedbackRequest] = useState<FeedbackRequest | undefined>(undefined)
  // 个人中心实际摆着的分页（没权限的分页会被它自己换掉），顶栏的「个人中心 / 页签」和侧栏亮哪一行都看它。
  const [shownAccountTab, setShownAccountTab] = useState<AccountTab | undefined>(undefined)
  const navigateWithOptions = useCallback((requested: PageId, requestedSection?: string, rechargeAmount?: number, options?: { fromTutorial?: boolean }) => {
    if (requested === 'canvas') { void perform('打开画布', app.openCanvas); return }
    if (requested === 'acceleration' && !accelerationAvailable) return
    // 加速、备份、更新并进了设置（v4 批09）：托盘、系统通知、教程、错误框还叫老页面名，这里换成设置里那张卡。
    // 「安装卸载」页拆掉了（第 10 批）：还叫它的跳转落到首页，工具卡片上装、卸、重装。
    // 精选、外接工具、技能、插件合成了一页「插件」（0.2.25）：还叫老页面名的落到新页对应那一栏。
    const alias = settingsPageAlias(requested)
    const extensionsView = extensionPageAlias(requested)
    if (extensionsView) requestExtensionsView(extensionsView)
    // 视频剪辑并进了「创作」（融合第 1 步）：还叫它的跳转落到「创作」里。画布在上面已经直接开窗口了。
    const target: PageId = alias ? 'settings' : extensionsView ? 'extensions' : retiredPageAlias(requested) ?? createPageAlias(requested) ?? requested
    const section = alias ?? requestedSection
    // 「创作」花的是账号额度，没登录先登录。
    const needsAccount = target === 'account' || target === 'chat'
    if (needsAccount && restoring) {
      toast.show(restoreRetrying ? '暂时无法连接服务，登录状态已保留，连接恢复后将自动恢复，无需重新登录。' : '正在恢复上次登录，请稍后重试。')
      return
    }
    if (needsAccount && !authenticated) { setAuth('login'); return }
    const previous = pageRef.current
    if (previous !== target) {
      setHistory(pushNavigationHistory(historyRef.current, previous, target))
      if (target === 'account' && previous !== 'account') setAccountOrigin(previous)
    }
    if (target === 'tutorial') setTutorialReturn(false)
    else if (options?.fromTutorial) setTutorialReturn(true)
    // 个人中心的页签，或页签里的某一节（顶部搜索的「切换账号」「我的订单」、系统通知的「异步任务」…）：
    // 切到那一节所在的页签，再翻到那一节。
    if (target === 'account') {
      const landing = resolveAccountLanding(section)
      if (landing.anchor) requestRowFocus('account', landing.anchor)
      setAccountTab((current) => ({ sequence: current.sequence + 1, value: landing.tab, rechargeAmount }))
    }
    // 教程的 section 可以带「#某条补充说明的标题」：打开那一篇、展开那一条（原先给技能页「看怎么放」用，那颗按钮 10-24 去掉了，眼下没有地方这样跳）。
    if (target === 'tutorial' && section) {
      const mark = section.indexOf('#')
      const id = mark < 0 ? section : section.slice(0, mark)
      const extra = mark < 0 ? '' : section.slice(mark + 1)
      setTutorialTopic((current) => ({ sequence: (current?.sequence ?? 0) + 1, id, ...(extra ? { extra } : {}) }))
    }
    if (target === 'settings') {
      // section 可以是一组，也可以是某一行（顶部搜索搜到的「自动更新」）：是一行就打开它那一组再翻过去。
      const item = settingsItems.find((entry) => entry.id === section)
      const group = settingsGroups.find((entry) => entry.value === section)?.value ?? item?.group
      if (group) requestSettingsGroup(group)
      if (item) requestRowFocus('settings', item.id)
      if (hasPendingSettingsGroup()) setSettingsRequest((current) => current + 1)
    }
    if (target === 'health' && section) requestRowFocus('health', section)
    if (target === 'feedback') {
      const landing = resolveFeedbackLanding(section)
      if (landing) setFeedbackRequest((current) => ({ sequence: (current?.sequence ?? 0) + 1, ...landing }))
    }
    if (target === 'chat') setChatScope(scope)
    // 只有从顶部搜索点「聊天参数设置」进来才打开参数对话框；去别处就放下，免得下次进聊天页突然弹出来。
    setChatParametersPending(target === 'chat' && section === chatParametersSection)
    setCreateVideoPending(requested === 'video')
    setCreateLibraryPending(target === 'chat' && section === createLibrarySection)
    if (target !== 'home' && target !== 'chat') setVisitedPages((current) => ({ ...current, [target]: scope }))
    setGuide(false); setPage(target)
  }, [accelerationAvailable, app, perform, restoring, restoreRetrying, authenticated, scope, toast, setAuth, setGuide, setHistory, setAccountOrigin, setPage])
  const navigate = useCallback((requested: PageId, requestedSection?: string, rechargeAmount?: number) => {
    navigateWithOptions(requested, requestedSection, rechargeAmount)
  }, [navigateWithOptions])
  const navigateFromTutorial = useCallback((requested: PageId, requestedSection?: string) => {
    navigateWithOptions(requested, requestedSection, undefined, { fromTutorial: true })
  }, [navigateWithOptions])
  const canEnterPage = useCallback((candidate: PageId) => {
    if (candidate === 'acceleration' && !accelerationAvailable) return false
    if ((candidate === 'account' || candidate === 'chat') && (!authenticated || restoring)) return false
    return true
  }, [accelerationAvailable, authenticated, restoring])
  const goBack = useCallback(() => {
    const { target, rest } = resolveBackTarget(historyRef.current, (candidate) => candidate !== pageRef.current && canEnterPage(candidate))
    setHistory(rest)
    if (!target) return
    if (target === 'chat') setChatScope(scope)
    if (target === 'tutorial') setTutorialReturn(false)
    if (target !== 'home' && target !== 'chat') setVisitedPages((current) => ({ ...current, [target]: scope }))
    setGuide(false); setPage(target)
  }, [canEnterPage, scope, setGuide, setHistory, setPage])
  const goBackFromAccount = useCallback(() => {
    const origin = accountOriginRef.current
    const target: PageId = origin !== 'account' && canEnterPage(origin) ? origin : 'home'
    const currentHistory = historyRef.current
    if (currentHistory.length > 0 && currentHistory[currentHistory.length - 1] === target) {
      setHistory(currentHistory.slice(0, -1))
    }
    setAccountOrigin('home')
    if (target === 'chat') setChatScope(scope)
    if (target === 'tutorial') setTutorialReturn(false)
    if (target !== 'home' && target !== 'chat') setVisitedPages((current) => ({ ...current, [target]: scope }))
    setGuide(false); setPage(target)
  }, [canEnterPage, scope, setAccountOrigin, setGuide, setHistory, setPage])
  const dismissTutorialReturn = useCallback(() => setTutorialReturn(false), [])
  const returnToTutorial = useCallback(() => {
    setTutorialReturn(false)
    navigate('tutorial')
  }, [navigate])
  const resetNavigationHistory = useCallback(() => {
    setHistory([])
    setAccountOrigin('home')
    setTutorialReturn(false)
  }, [setAccountOrigin, setHistory])
  // 顶部搜索没搜到时的「去教程里搜」：带着输入的字打开教程页。
  const searchTutorial = useCallback((query: string) => {
    setTutorialTopic((current) => ({ sequence: (current?.sequence ?? 0) + 1, id: 'start', query }))
    navigate('tutorial')
  }, [navigate])
  // 顶部搜索的「开始检查」和帮助弹窗的「运行检查」：人已经在检查页上时换个 key 重挂一次，挂上就重查。
  const startCheck = () => { if (page === 'health') setHealthRequest((current) => current + 1); navigate('health') }
  return {
    page, setPage, chatScope, setChatScope, chatParametersPending, setChatParametersPending, createVideoPending, setCreateVideoPending, createLibraryPending, setCreateLibraryPending, visitedPages,
    settingsGroup, setSettingsGroup, accountTab, shownAccountTab, setShownAccountTab, tutorialTopic, settingsRequest, healthRequest, feedbackRequest,
    navigate, navigateFromTutorial, goBack, canGoBack: history.length > 0, accountOrigin, accountBackLabel: backLabelForPage(accountOrigin), goBackFromAccount,
    tutorialReturn, dismissTutorialReturn, returnToTutorial, resetNavigationHistory, searchTutorial, startCheck,
  }
}
