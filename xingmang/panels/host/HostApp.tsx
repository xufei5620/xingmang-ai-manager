import { Activity, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AccountMenu } from '../app/AccountMenu'
import { useAccountLeave } from '../app/account-leave'
import { AppShell, narrowWindowQuery } from '../app/AppShell'
import { isWorkPage, type SidebarAppId, type SidebarPageId } from '../app/features'
import { pageSearchEntries, sidebarApps, sidebarEntries } from '../app/navigation'
import { PageBoundary } from '../app/PageBoundary'
import { describePage, enterPage, leavePage, pageBehind, switchPage, type PageTrail } from '../app/page-trail'
import { firstVisit, goToPage, markPageFailed, type PageVisit } from '../app/page-visit'
import { SearchDialog } from '../app/SearchDialog'
import { SignedOutShell } from '../app/SignedOutShell'
import { settingsSections, type SettingsSectionId } from '../app/settings'
import type { SidebarEntry, SidebarNotice, SidebarProps, ThemeChoice } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import type { AccountSessionSnapshot, ChatProjectSummary } from '../../core/index'
import type { PendingSupportDraft } from '../../core/close-window-contract'
import { LeaveUnsavedDialog } from '../pages/account/LeaveUnsavedDialog'
import { SignOutDialog } from '../pages/account/SignOutDialog'
import { InstallMark } from '../pages/first-run/InstallMark'
import { QuestionDraftScope, reconcileConversationQuestions } from '../pages/shared/question-drafts'
import { joinLeaveGuards, UnsavedTextProvider, useUnsavedTextGuard } from '../pages/shared/unsaved-text'
import { UpgradeNotice } from '../pages/upgrade/UpgradeNotice'
import { teamworkCard } from '../pages/app-center/app-presentation'
import { FeatureUnavailable, unavailableAdvice } from '../pages/error/FeatureUnavailable'
import { PageError } from '../pages/error/PageError'
import type { ConversationHeader } from '../pages/conversation/ConversationFrame'
import type { ComposerProvider, HeroPreferences } from '../pages/home/types'
import { RestartNoteDialog } from '../pages/settings/UpdateDialogs'
import type { SettingsActionResult } from '../pages/settings/use-settings-action'
import { Popover } from '../ui/Popover'
import { useToast, type ToastMessage } from '../ui/Toast'
import { AnnouncementPopup } from './announcements/AnnouncementPopup'
import { BarAnnouncement } from './announcements/BarAnnouncement'
import { AnnouncementsPaused } from './announcements/use-announcement-reader'
import { HostAccountSwitcher, type SignInRequest } from './account/HostAccountSwitcher'
import { cancelLoginCode, HostLogin, type LeftRelogin } from './account/HostLogin'
import { HostRelogin } from './account/HostRelogin'
import { readLocalAccountWork } from './account/leave-drafts'
import { pendingBotSave } from './bot-request-draft'
import { readXingmangUiBridge, type UiRequestedPage, type UiWindowLinkTarget, type XingmangUiBridgeApi } from './bridge'
import { createChatSession, emptyChatState } from './chat/chat-session'
import { HostConversation } from './chat/HostConversation'
import { HostHistory } from './chat/HostHistory'
import { HostHome } from './chat/HostHome'
import { describeMissingProvider } from './chat/provider-options'
import { useUnfinishedConversation } from './chat/unfinished-conversation'
import { watchCodeActivity, type CodingApi } from './code/code-session'
import { fitToDraft } from './composer-draft'
import { HostPendingMessage } from './first-run/HostPendingMessage'
import { hasWaitingMessage } from './first-run/pending-control'
import { restartComputer, useFirstRunHome } from './first-run/use-first-run'
import { useInstallAccount } from './first-run/use-install-account'
import { createInitialHostState, defaultHostHeroPreferences, mountHostSession, ownerOf, type HostSession, type HostUiState, type MountHostSessionOptions } from './host-state'
import { countWaiting } from './messages/count-waiting'
import { createLatestRequest, useLatestRequest } from './latest-request'
import { MessagesPopover } from './messages/MessagesPopover'
import { openMessageTarget, useMessages, useRequestedMessages } from './messages/use-messages'
import { diagnosisRequest, resolveMenuRequest, settingsRequest } from './page-request'
import { useOpenActions } from './open-actions'
import { createObservable } from './observable'
import { teamworkStartDraftOf, trackPendingDraft, watchPageDrafts } from './page-drafts'
import { canvasOf } from './pages/canvas/kept-canvas'
import { createTeamworkStarter } from './pages/teamwork/start-teamwork'
import { teamworkEntryPrefix, toTeamworkHistoryEntry } from './pages/teamwork/to-teamwork'
import { useTeamworkList } from './pages/teamwork/teamwork-list'
import { failedHostPages, readyHostPages, sortHostPages, type HostPage } from './pages/define'
import { resolveOpenFeatures } from './pages/open-features'
import * as shippedPages from './pages/registry'
import { useAutomationCount } from './pages/use-automation-count'
import { RequiredUpdate, useRequiredUpdate } from './RequiredUpdate'
import { KnownPricesContext, useAccountPrices } from './settings/billing/known-prices'
import { availableSettingsPages, failedSettingsPages, findSettingsPage, firstSettingsPage, readySettingsPages, type HostSettingsPage, type SettingsIntent } from './settings/define'
import { HostSettingsDialog, type OpenSettings } from './settings/HostSettings'
import { CloseWindowPrompt } from './settings/local/CloseWindowPrompt'
import { useAvatar } from './settings/local/use-avatar'
import { useDisplayPreferences } from './settings/local/use-display-preferences'
import { StorageNotice } from './settings/storage/StorageNotice'
import * as shippedSettings from './settings/registry'
import { countRunningConversations, readAccountTasks, taskReadFailure, type AccountTasks } from './settings/running-tasks'
import { HostToolStart } from './tools/HostToolStart'
import { findGroupId, findProject, findRealProject, findSummary, listProjectConversations, nameOfProject, pickConversation } from './tools/to-tool-column'
import { ToolFrame } from './tools/ToolFrame'
import { useTalkStatuses } from './tools/use-talk-status'
import { useProjectFolderStates, useToolColumns } from './tools/use-tool-columns'
import { useAppUpdate } from './updates/use-app-update'
import { useLeftoverClicks } from './use-leftover-clicks'
import { useSwappedClicks } from './use-swapped-clicks'
import { useSignInRetry } from './use-sign-in-retry'
import { hasOpenDialog, runWorkShortcut, useHostShortcuts, watchDialogs, type ShortcutPage } from './shortcuts'
import { pendingChatDraft, saveBeforeLeaving } from './unsaved-work'
import { useSidebarApps } from './use-sidebar-apps'
import { useUnsavedWork } from './use-unsaved-work'
import { WaitingForSignIn } from './WaitingForSignIn'
import { HostWork } from './works/HostWork'
import { recoveredWorksRequest } from './works/use-work-history'
import { findOpenWork, sidebarWorks, useWorks } from './works/use-works'

export interface HostAppProps {
  readonly bridge?: XingmangUiBridgeApi | null
  readonly initialState?: HostUiState
  /** 只给用例换成示例页面、直接打开某一页。 */
  readonly pages?: readonly HostPage[]
  readonly settingsPages?: readonly HostSettingsPage[]
  readonly initialReadyDomains?: readonly string[]
  readonly initialFailedDomains?: readonly string[]
  readonly initialPageId?: SidebarPageId
  readonly initialSettingsSection?: SettingsSectionId
}

type Leaving = { readonly unsavedBoardCount: number; readonly supportDraft?: PendingSupportDraft } & ({ readonly by: 'sign-out'; readonly tasks: AccountTasks } | { readonly by: 'relogin'; readonly to: LeftRelogin; readonly draftWarning?: string })

/** 走到了哪里。换了人整份重来，不留上一个人打开过的页面。 */
interface Place {
  readonly owner: string | null
  /** 交给页面认人用，见 HostPageProps 的 accountScope。 */
  readonly scope: object
  readonly trail: PageTrail
  readonly conversationId: string | null
  readonly visit: PageVisit
}

function startAt(owner: string | null, pageId: string = 'home'): Place {
  return { owner, scope: {}, trail: switchPage(pageId), conversationId: null, visit: firstVisit(pageId) }
}

/** 换了人回首页；断网时先打开的那一页，登录恢复以后留在那里，让它自己读出来。 */
function resolvePlace(saved: Place, owner: string | null, phase: HostUiState['phase']): Place {
  if (saved.owner !== owner) return saved.owner === null ? { ...startAt(owner), trail: saved.trail, visit: saved.visit } : startAt(owner)
  // 登录没恢复成，要重新登的，登进去从首页开始。
  return phase === 'signed-out' && saved.trail.current !== 'home' ? startAt(owner) : saved
}

function visitKeyOf(trail: PageTrail, conversationId: string | null): string {
  return trail.current === 'conversation' || trail.current === 'teamwork' ? `${trail.current}:${conversationId ?? ''}` : trail.current
}

const pendingFeatureText = '该功能正在接入中'
/** 装好之前就点了发送的那一条，还没有对话编号，先占对话页的位置。 */
const pendingMessageId = 'pending-message'
/** 正在某个工具里新建，也占对话页的位置，后面跟着是哪一家。 */
const newConversationPrefix = 'new-conversation:'
const conversationSearchPrefix = 'conversation:'

function noSubscription() {
  return () => undefined
}

/** 搜索可以收起，发票和客服有自己的草稿保护。其他弹窗必须先由客户处理。 */
function pageNoticeBlocked(): boolean {
  return document.querySelector('.xm-overlay-root [role="alertdialog"], .xm-overlay-root [role="dialog"]:not(.xm-settings, .xm-search, .invoice-dialog, .support-dialog)') !== null
}

function readEmptyChat() {
  return emptyChatState
}

function useCodeActivity(service: CodingApi | undefined, owner: string | null) {
  const [known, setKnown] = useState<{ service: CodingApi; owner: string | null; activity: SidebarProps['codingActivity'] }>()
  useEffect(() => {
    if (!service) return
    return watchCodeActivity(service, (activity) => {
      setKnown((last) => last?.service === service && last.owner === owner && last.activity?.label === activity?.label
        ? last : { service, owner, activity })
    })
  }, [service, owner])
  return known && known.service === service && known.owner === owner ? known.activity : undefined
}

function readNarrow(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(narrowWindowQuery).matches
}

export function HostApp(props: HostAppProps) {
  const [hostState, setHostState] = useState<HostUiState>(() => (
    props.initialState ?? createInitialHostState(typeof window === 'undefined' ? '' : window.location.search)
  ))
  const { toast, show, dismiss: dismissToast, clear: clearToasts } = useToast()
  // 窗口和对话订阅贯穿整个运行期，对话自己跟着 signIn 换人。页面拿到的回调只管这一次登录的人。
  const notifyWindow = useCallback((text: string) => show({ text }), [show])
  const [ownerLifetime] = useState(createLatestRequest)
  const [currentOwner, setCurrentOwner] = useState(ownerLifetime.capture)
  const showToast = useCallback((message: ToastMessage) => {
    if (currentOwner()) show(message)
  }, [currentOwner, show])
  // 「已切换到」说的就是换人这件事。结果和登录通知谁先到不一定，不能跟着上一个人的提示一起收走。
  const switchedNotice = useRef('')
  const notify = useCallback((text: string) => showToast({ text }), [showToast])
  const [hero, setHero] = useState<HeroPreferences>(defaultHostHeroPreferences)
  const [readyDomains, setReadyDomains] = useState<readonly string[]>(props.initialReadyDomains ?? [])
  const [failedDomains, setFailedDomains] = useState<readonly string[]>(props.initialFailedDomains ?? [])
  const [switchingAccount, setSwitchingAccount] = useState(false)
  const [panel, setPanel] = useState<'account' | 'switch-account' | 'messages' | 'search' | null>(null)
  /** 每个工具这次最后看的是哪条，切回去时还在那里。 */
  const lastOpened = useRef<Record<string, string>>({})
  const [openSettings, setOpenSettings] = useState<OpenSettings | null>(props.initialSettingsSection ? { section: props.initialSettingsSection, intent: null, key: 0 } : null)
  const [editingSettings, setEditingSettings] = useState(false)
  const settingsKey = useRef(0)
  const [settingsVisit, setSettingsVisit] = useState(0)
  /** 登录着的时候又去登录页：加一个账号，或者存着的那个已经过期。没登成随时能回来。 */
  const [signingInTo, setSigningInTo] = useState<SignInRequest | null>(null)
  /** 登录过期时改去登录页的原因。没有就是那张“登录已过期”的卡片。 */
  const [leftRelogin, setLeftRelogin] = useState<{ to: LeftRelogin; keepDrafts: boolean } | null>(null)
  /** 离开前把没存上的内容和会停下的对话放在同一问里，恢复登录中还要说明得重新输入密码。 */
  const [leaving, setLeaving] = useState<Leaving | null>(null)
  /** 写了一半的字：页面上的和设置里的分开问。 */
  const pageText = useUnsavedTextGuard()
  const settingsText = useUnsavedTextGuard()
  const expiredSettings = useRef('')
  const [pageActivity] = useState(() => createObservable(false))
  /** 设置里的「退出登录」「重启更新」会把底下那一页也带走，两处都问。只关设置、换页面的各问各的。 */
  const [leavingText] = useState(() => joinLeaveGuards(settingsText.tracker, pageText.tracker))
  const accountRef = useRef<HTMLButtonElement>(null)
  const agentsRef = useRef<HTMLButtonElement>(null)
  const messagesRef = useRef<HTMLButtonElement>(null)
  const session = useRef<HostSession | null>(null)
  const requestPage = useRef<NonNullable<MountHostSessionOptions['onPageRequested']>>(() => undefined)
  const [pendingPage, setPendingPage] = useState<{ page: UiRequestedPage; onOpened?: () => void; current: () => boolean } | null>(null)
  const notification = useLatestRequest()
  const afterHelpOpens = useRef<(() => void) | undefined>(undefined)

  const activeBridge = props.bridge === undefined ? readXingmangUiBridge() : props.bridge
  const chat = useMemo(() => activeBridge && createChatSession({
    chat: activeBridge.chat,
    createId: () => crypto.randomUUID(),
    now: () => new Date(),
    notify: notifyWindow,
  }), [activeBridge, notifyWindow])
  const chatState = useSyncExternalStore(chat?.subscribe ?? noSubscription, chat?.getState ?? readEmptyChat, chat?.getState ?? readEmptyChat)
  const runningTaskCount = countRunningConversations(chatState)

  const signInRetry = useSignInRetry(activeBridge?.window ?? null, hostState.phase === 'restoring', notify)

  useSwappedClicks()
  useLeftoverClicks(hostState.phase === 'signed-out' || hostState.phase === 'expired' || signingInTo !== null)

  const owner = ownerOf(hostState)
  const accountPrices = useAccountPrices(owner)
  const [savedPlace, setPlace] = useState<Place>(() => startAt(owner, props.initialPageId))
  const place = resolvePlace(savedPlace, owner, hostState.phase)
  useEffect(() => reconcileConversationQuestions(place.scope, chatState.conversations), [place.scope, chatState.conversations])
  const signOutRequest = useLatestRequest()
  useEffect(() => signOutRequest.invalidate, [signOutRequest, place.scope, hostState.sessionRevision])
  const teamworkDraft = teamworkStartDraftOf(place.scope)
  const starter = useMemo(() => chat && createTeamworkStarter({ chat, draft: teamworkDraft, notify }), [chat, notify, teamworkDraft])
  useLayoutEffect(() => starter?.reset, [starter])
  const openWebsite = useOpenActions(place.scope, hostState.sessionRevision)
  const toolColumns = useToolColumns(activeBridge?.chat, owner, chatState.providers.filter(({ unavailable }) => !unavailable).map(({ id }) => id))
  const toolLists = toolColumns?.lists
  const folderStates = useProjectFolderStates(toolColumns)
  if (place !== savedPlace) {
    setPlace(place)
    setPanel(null)
    // 断网时打开的只有跟账号无关的几页，连上以后接着看，不关掉。
    if (savedPlace.owner !== null || !hostState.authenticated) setOpenSettings(null)
    setSigningInTo(null)
    setLeaving(null)
  }

  const allPages = props.pages ?? Object.values<HostPage>(shippedPages)
  const failedPages = failedHostPages(allPages, readyDomains, failedDomains, ({ id, entry }) => explainUnavailable(entry?.label ?? (id === 'teamwork' ? teamworkCard.name : describePage(id))))
  const readyPages = sortHostPages([...readyHostPages(allPages, readyDomains), ...failedPages])
  // 一个应用都没开放时，应用中心点进去是空的，先不给入口。分工在里面也有一张卡片。
  const pages = readyPages.some(({ id }) => id === 'teamwork' || sidebarApps.some((app) => app.id === id))
    ? readyPages
    : readyPages.filter(({ id }) => id !== 'apps')
  const allSettingsPages = props.settingsPages ?? Object.values<HostSettingsPage>(shippedSettings)
  // 服务启动了不代表已经有账号。登录前的隐私页和设置搜索都只接本机偏好。
  const settingsDomains = hostState.authenticated ? readyDomains : readyDomains.filter((id) => id !== 'deviceData' && id !== 'storage')
  const settingsPages = [
    ...readySettingsPages(allSettingsPages, settingsDomains),
    ...failedSettingsPages(allSettingsPages, settingsDomains, failedDomains, (section) => explainUnavailable(settingsSections[section].label, section)),
  ]
  const canSwitchAccount = hostState.capabilities?.supportsSavedAccountSwitch ?? false
  const openFeatures = resolveOpenFeatures(pages, settingsPages, canSwitchAccount)
  const failedFeatures = new Set(failedPages.map(({ id }) => id))
  /** 真能用的。页面里要接着用那一块的（首页的分工、技能）看这一份，入口看上面那一份。 */
  const workingFeatures = new Set([...openFeatures].filter((id) => !failedFeatures.has(id)))
  const domains = useMemo(
    () => activeBridge?.domains.forSession(hostState.sessionRevision),
    [activeBridge, hostState.sessionRevision],
  )
  const appCenterReady = readyDomains.includes('appCenter')
  const works = useWorks(domains && appCenterReady && hostState.authenticated && readyDomains.includes('works') ? domains.works : null, owner, place.trail.current === 'apps')
  const pinnedApps = useSidebarApps({
    appCenter: appCenterReady && hostState.authenticated ? domains?.appCenter : undefined,
    owner,
    activeId: place.trail.current,
    works: sidebarWorks(works),
  })
  const teamwork = workingFeatures.has('teamwork') ? domains?.teamwork : undefined
  const teamworks = useTeamworkList(hostState.authenticated ? teamwork : undefined)
  useEffect(() => hostState.authenticated && teamwork ? teamworkDraft.connect(teamwork, notify) : undefined, [hostState.authenticated, teamwork, teamworkDraft, notify])

  const { imageUrl: avatarUrl } = useAvatar(domains && hostState.authenticated && readyDomains.includes('avatars') ? domains.avatars : null)
  const automationCount = useAutomationCount(domains && hostState.authenticated && readyDomains.includes('automations') ? domains.automations : null, owner)
  const codingActivity = useCodeActivity(hostState.authenticated && workingFeatures.has('coding') ? domains?.coding : undefined, owner)
  const messages = useMessages(domains && hostState.authenticated && workingFeatures.has('messages') ? domains.messages : null, owner)
  const messagesApi = domains && hostState.authenticated && readyDomains.includes('messages') ? domains.messages : null
  const requestScale = useDisplayPreferences(domains && readyDomains.includes('settings') ? domains.settings : null, notify)
  const appUpdate = useAppUpdate(domains && readyDomains.includes('updates') ? domains.updates : null, { notify, onInstallFailed: () => openSection('updates') })
  const readyUpdate = appUpdate.ready
  const requiredUpdate = useRequiredUpdate(appUpdate.snapshot)
  /** 重启前还有一句要先告诉客户，正写在屏幕上的是哪一版的。 */
  const [restartNoteFor, setRestartNoteFor] = useState<string | null>(null)
  // 那一版撤回了、换成别的了，这一问就过时了，不能等下一版下好又自己冒出来。
  if (restartNoteFor !== null && restartNoteFor !== readyUpdate?.version) setRestartNoteFor(null)
  const unsaved = useUnsavedWork({
    accountScope: place.scope,
    closeWindow: domains && readyDomains.includes('closeWindow') ? domains.closeWindow : null,
    chatDraft: pendingChatDraft(chatState, chat),
    atCanvas: place.trail.current === 'canvas',
    showToast,
    onBackToCanvas: () => openPage('canvas', 'sidebar'),
  })

  const skills = domains && hostState.authenticated && readyDomains.includes('skills') ? domains.skills : null
  useEffect(() => chat?.connectSkills(skills), [chat, skills])

  useEffect(() => {
    if (!activeBridge || !chat) return
    const mounted = mountHostSession(activeBridge, {
      updateState: setHostState,
      chat,
      onExpired: () => { expiredSettings.current = settingsText.tracker.warning() },
      onOwnerChange: (signedIn) => {
        const current = ownerLifetime.begin()
        setCurrentOwner(() => current)
        setHero(defaultHostHeroPreferences)
        clearToasts()
        const switched = switchedNotice.current
        switchedNotice.current = ''
        if (switched && signedIn) notifyWindow(switched)
      },
      pageActivity,
      // 找回密码时，登录可能已经恢复，设置新密码却没成功，表单不会回调 onSignedIn。
      onAuthenticated: () => {
        expiredSettings.current = ''
        setLeftRelogin(null)
        setLeaving((current) => current?.by === 'relogin' ? null : current)
      },
      onPageRequested: (...args) => requestPage.current(...args),
      onScaleRequested: (shortcut) => requestScale.current(shortcut),
      onNotificationAccountMismatch: () => notifyWindow('这是另一个账号的消息'),
    })
    session.current = mounted
    return () => {
      session.current = null
      mounted.dispose()
    }
  }, [activeBridge, chat, clearToasts, notifyWindow, ownerLifetime, pageActivity, requestScale, settingsText.tracker])

  useEffect(() => {
    if (!activeBridge) return undefined
    let current = true
    void activeBridge.domains.list()
      .then((result) => {
        if (!current) return
        if (!result.ok) return notifyWindow(`部分功能暂时打不开，${unavailableAdvice}`)
        setReadyDomains(result.data.ready)
        setFailedDomains(result.data.failed)
      })
      .catch(() => { if (current) notifyWindow(`部分功能暂时打不开，${unavailableAdvice}`) })
    return () => { current = false }
  }, [activeBridge, notifyWindow])

  const onSignedIn = useCallback((snapshot: AccountSessionSnapshot) => {
    session.current?.applySession(snapshot)
    setSigningInTo(null)
  }, [])

  const windowActions: WindowActions = {
    minimize() {
      void activeBridge?.window.minimize().catch(() => undefined)
    },
    toggleMaximize() {
      void activeBridge?.window.toggleMaximize()
        .then((result) => {
          if (result.ok) setHostState((current) => ({ ...current, maximized: result.data.maximized }))
        })
        .catch(() => undefined)
    },
    close() {
      // 先把画布存一次，存不上的主进程会问客户。
      void saveBeforeLeaving(unsaved).then(() => activeBridge?.window.close()).catch(() => undefined)
    },
  }

  /** 登录页也能改登别人。Bot 描述的最后一次写入已由 HostRelogin 等待和确认。 */
  function leaveRelogin(to: LeftRelogin): void {
    const unsavedBoardCount = unsaved.count()
    const supportDraft = unsaved.supportDraft
    const pageWarning = pageText.tracker.warning(pendingBotSave(place.scope)?.label)
    const draftWarning = expiredSettings.current + pageWarning + (readLocalWork(false).draftWarning ?? '')
    if (unsavedBoardCount > 0 || supportDraft || draftWarning) setLeaving({ by: 'relogin', to, unsavedBoardCount, supportDraft, draftWarning })
    else setLeftRelogin({ to, keepDrafts: false })
  }

  function openLink(target: UiWindowLinkTarget): void {
    if (activeBridge) void openWebsite(target, () => activeBridge.window.openLink({ target }), notify, '网页未能打开，请重试')
  }

  function restartApp(): void {
    leavingText.guard(restartNow)
  }

  function restartNow(): void {
    void activeBridge?.window.restartApp()
      .then((result) => { if (!result.ok) notify(result.error.customerMessage) })
      .catch(() => notify('星芒暂时无法重新打开，请完全退出后再打开'))
  }

  function explainUnavailable(name: string, section?: SettingsSectionId) {
    return (
      <FeatureUnavailable
        name={name}
        inSettings={section !== undefined}
        onRestart={restartApp}
        onSupport={() => openLink('support')}
        onOpenWebsite={section === 'recharge' ? () => openLink('account-website') : undefined}
      />
    )
  }

  function chooseTheme(choice: ThemeChoice): void {
    void activeBridge?.window.setThemeChoice({ choice })
      .then((result) => {
        if (result.ok) setHostState((current) => ({ ...current, themeChoice: choice }))
        else notify(result.error.customerMessage)
      })
      .catch(() => notify('外观未能保存，请重试'))
  }

  async function signOutOfAccount(warned?: PendingSupportDraft): Promise<void> {
    const current = signOutRequest.begin()
    const unsavedBoardCount = await saveBeforeLeaving(unsaved)
    if (!current() || !activeBridge) return
    const tasks = await readAccountTasks(activeBridge.account, '退出登录', countRunningConversations(chat?.getState() ?? chatState), readLocalWork)
    if (!current()) return
    if (!tasks) return notify(taskReadFailure)
    // 等画布保存时，可能有新对话开始回答，或者有一张客服截图刚回来。
    const supportDraft = warned === 'both' || warned === unsaved.supportDraft ? undefined : unsaved.supportDraft
    if (unsavedBoardCount > 0 || supportDraft || tasks.draftWarning || hostState.phase === 'restoring' || tasks.runningTaskCount > 0) {
      return setLeaving({ by: 'sign-out', unsavedBoardCount, supportDraft, tasks })
    }
    const result = await signOut()
    if (current() && !result.ok) notify(result.message)
  }

  async function signOut(): Promise<SettingsActionResult> {
    const result = await activeBridge?.account.logout().catch(() => undefined)
    if (!result) return { ok: false, message: '未能退出登录，请重试' }
    return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
  }

  function reloadBalance(): void {
    void session.current?.reloadBalance().then((failure) => { if (failure !== undefined) notify(failure) })
  }

  /** 不说哪一条就还是原来那条；给 null 是一条都不开。 */
  function moveTo(next: (trail: PageTrail) => PageTrail, conversationId?: string | null): void {
    const target = visitKeyOf(next(place.trail), conversationId === undefined ? place.conversationId : conversationId)
    // 还是这一页的不会重来，写了一半的字还在。
    if (target === visitKeyOf(place.trail, place.conversationId)) enter(next, conversationId)
    else pageText.tracker.guard(() => enter(next, conversationId))
  }

  function enter(next: (trail: PageTrail) => PageTrail, conversationId: string | null | undefined): void {
    setPlace((saved) => {
      const current = saved.owner === owner ? saved : startAt(owner)
      const trail = next(current.trail)
      const opened = conversationId === undefined ? current.conversationId : conversationId
      return { ...current, trail, conversationId: opened, visit: goToPage(current.visit, visitKeyOf(trail, opened)) }
    })
  }

  function isReady(id: string): boolean {
    return id === 'home' || id === 'history' || pages.some((page) => page.id === id) || findOpenWork(works, id) !== undefined
  }

  function openSection(section: SettingsSectionId, intent: SettingsIntent | null = null): void {
    if (!findSettingsPage(settingsPages, section)) return notify(pendingFeatureText)
    if (hostState.phase === 'expired' || !findSettingsPage(availableSettingsPages(settingsPages, hostState.authenticated), section)) return notify(hostState.phase === 'restoring' ? '正在恢复登录，请稍后再试' : '请先登录')
    settingsKey.current += 1
    setOpenSettings({ section, intent, key: settingsKey.current })
  }

  /** 设置里有没写完的，关设置前先问一句。 */
  function leaveSettings(then?: () => void, current?: () => boolean): void {
    settingsText.tracker.guard(() => {
      if (current && !current()) return
      // 通知可能在同一次渲染里关掉设置再打开另一项，不能带回刚选了「不保存」的草稿。
      if (openSettings) setSettingsVisit(openSettings.key + 1)
      setOpenSettings(null)
      then?.()
    })
  }

  function findRequestedSettings() {
    const available = availableSettingsPages(settingsPages, hostState.authenticated)
    return findSettingsPage(available, settingsRequest.take() ?? '') ?? firstSettingsPage(available) ?? firstSettingsPage(settingsPages)
  }

  function openPage(id: SidebarAppId, from: 'sidebar' | 'page'): void {
    // 直接打开分工是要开一组新的，不能带着刚才看的那一条。
    if (isReady(id)) return moveTo((trail) => from === 'sidebar' ? switchPage(id) : enterPage(trail, id), id === 'teamwork' || (id === 'agents' && from === 'sidebar') ? null : undefined)
    const settingsPage = id === 'settings' ? findRequestedSettings() : findSettingsPage(settingsPages, id)
    if (settingsPage) return openSection(settingsPage.section)
    // 软件里的充值页还没接上时，先去官网充，不能让客户付不了钱。
    if (id === 'recharge') openLink('account-website')
    else notify(isWorkPage(id) ? '这个作品已经不在了' : pendingFeatureText)
  }

  const navigationPaused = switchingAccount || signingInTo !== null || editingSettings
  const noticeScope = useMemo(() => ({}), [place.scope, hostState.authenticated])
  // 确认框还在时可能已经换人或过期，旧的「不保存」不能接着替新账号跳页。
  useLayoutEffect(() => notification.invalidate, [notification, noticeScope, hostState.phase, hostState.sessionRevision, switchingAccount, signingInTo])

  // 同一帧里可能又点了一条。只在帮助页真正显示后才交给它，没到这一页就作废。
  useLayoutEffect(() => {
    const opened = afterHelpOpens.current
    afterHelpOpens.current = undefined
    if (place.trail.current === 'help' && hostState.authenticated && workingFeatures.has('help')) opened?.()
  }, [place])

  function followNotice(target: 'settings' | 'page', open: () => void): void {
    setPanel(null)
    const current = notification.begin()
    leaveSettings(() => {
      if (target === 'page') pageText.tracker.guard(() => { if (current()) open() })
      else open()
    }, current)
  }

  useEffect(() => {
    requestPage.current = (page, onOpened, source) => {
      if (signingInTo || switchingAccount || hostState.phase === 'expired' || leftRelogin) return notify('请先完成登录或切换账号')
      if (hostState.phase === 'starting') return notify('星芒正在启动，请稍后再试')
      // 托盘在登录前也能打开本机设置和版本更新。
      if (!hostState.authenticated && page !== 'settings' && page !== 'updates') return notify('请先登录')
      if (pageText.question || settingsText.question || leaving) return notify('请先处理当前提示')
      if (source !== 'notification') {
        const action = resolveMenuRequest(page, editingSettings, hasOpenDialog)
        if (action === 'ignore') return
        if (action === 'open') {
          notification.invalidate()
          return openPage(page, 'page')
        }
      }
      // 编辑中的设置跟通知共用离开确认，换人或登录过期时同样作废。
      setPendingPage({ page, onOpened, current: notification.begin() })
    }
  })

  // 关窗确认可能跟通知同时到，等这一帧里的弹窗都挂上后再判断。确认取消时外壳不一定重画。
  const blocked = useSyncExternalStore(pendingPage ? watchDialogs : noSubscription, () => !!pendingPage && pageNoticeBlocked(), () => false)
  useLayoutEffect(() => {
    if (!pendingPage) return
    if (!pendingPage.current()) return setPendingPage(null)
    if (blocked || pageNoticeBlocked()) return
    setPendingPage(null)
    const { page, onOpened } = pendingPage
    followNotice(isReady(page) ? 'page' : 'settings', () => {
      if (page === 'help' && onOpened && workingFeatures.has('help')) {
        const current = notification.capture()
        afterHelpOpens.current = () => { if (current()) onOpened() }
      }
      openPage(page, 'sidebar')
    })
  })

  useRequestedMessages(messagesApi, noticeScope, navigationPaused || !!pendingPage, (target) => {
    if (target.kind === 'diagnosis') return requestPage.current('help', () => diagnosisRequest.ask(true), 'notification')
    followNotice(target.kind === 'settings' ? 'settings' : 'page', () => {
      openMessageTarget(target, { navigate: (id) => openPage(id, 'sidebar'), openConversation })
    })
  })

  const webWorkOpen = findOpenWork(works, place.trail.current)?.kind === 'web'
  const showWorkToast = useCallback((message: ToastMessage) => {
    const notice = { ...message, workVisit: place.visit }
    showToast(notice)
  }, [place.visit, showToast])
  // 作品提示可能排在“撤销”后面。轮到它时再认这一次打开，不能在切页时把别的提示也关掉。
  const expiredWorkToast = toast && 'workVisit' in toast && (toast.workVisit !== place.visit || !webWorkOpen || signingInTo !== null)
  if (expiredWorkToast) dismissToast()

  useHostShortcuts({ platform: hostState.platform, phase: hostState.phase, signingIn: signingInTo !== null, webWorkOpen }, openFromKeyboard)
  function openFromKeyboard(id: ShortcutPage): void {
    // 快捷键在通知之后按下，不能让还在等弹窗的旧跳转盖住它。
    notification.invalidate()
    setPanel(null)
    openPage(id, 'sidebar')
  }

  function openConversation(id: string): void {
    if (id.startsWith(teamworkEntryPrefix)) return openTeamwork(id.slice(teamworkEntryPrefix.length))
    moveTo((trail) => enterPage(trail, 'conversation'), id)
  }

  /** 直接用这个工具新建对话。还没装好、名单还没读到的，在首页选中它，那里能装。 */
  function goToStart(providerId: string): void {
    const provider = chatState.providers.find(({ id }) => id === providerId)
    if (provider && !provider.unavailable) return moveTo((trail) => enterPage(trail, 'conversation'), `${newConversationPrefix}${providerId}`)
    // 只选中，不记成默认。
    chat?.selectProvider(providerId, true)
    openPage('home', 'sidebar')
  }

  /** 新对话放在 `project` 里，没有就是新文件夹。`chosen` 是客户点名要在这个项目里。 */
  function startIn(providerId: string, project: ChatProjectSummary | undefined, chosen = false): void {
    chat?.startIn(project && !project.isDefaultWorkspace ? { providerId, projectId: project.projectId, name: nameOfProject(project) } : null, chosen)
    goToStart(providerId)
  }

  function startConversation(providerId: string): void {
    startIn(providerId, undefined)
  }

  /** 正看着的那条在哪个项目里，新建的先放在哪。已经在新建了的，照选好的不动。 */
  function startHere(providerId: string): void {
    if (startingTool === undefined) startIn(providerId, talk && findProject(toolLists?.getState(), talk.conversationId))
    else goToStart(providerId)
  }

  function switchTool(providerId: string): void {
    const id = pickConversation(toolLists?.getState()[providerId], lastOpened.current[providerId])
    if (id === undefined) startHere(providerId)
    else openConversation(id)
  }

  /** 首页点「去安装」：停在那一家的卡片上。 */
  function openAgents(toolId?: string): void {
    if (toolId === undefined || !isReady('agents')) openPage('agents', 'page')
    else moveTo((trail) => enterPage(trail, 'agents'), toolId)
  }

  function openTeamwork(id: string): void {
    moveTo((trail) => enterPage(trail, 'teamwork'), id)
  }

  function goBack(): void {
    moveTo(leavePage)
  }

  const showingPending = place.trail.current === 'conversation' && place.conversationId === pendingMessageId
  const deviceNotices = readyDomains.includes('deviceNotices') ? domains?.deviceNotices : undefined
  const installLogin = useAccountLeave('none')
  function signInToInstall(): void {
    const current = signOutRequest.capture()
    pageText.tracker.guard(() => installLogin.guard(() => {
      if (!current()) return
      // 登录页也能换人。有任务或没存下的内容时，走账号菜单原有的保存和确认流程。
      if (unsaved.count() || unsaved.supportDraft || countRunningConversations(chat?.getState() ?? chatState)) {
        setPanel('switch-account')
      } else setSigningInTo({ kind: 'add' })
    }))
  }
  const installAccount = useInstallAccount(activeBridge?.billing, domains, hostState, signInToInstall, () => openPage('recharge', 'page'), notify)
  const firstRun = useFirstRunHome({
    installAccount,
    owner,
    firstRun: hostState.phase === 'signed-in' && readyDomains.includes('firstRun') ? domains?.firstRun : undefined,
    deviceNotices,
    chat,
    chatState,
    balance: hostState.balance,
    notify,
    onOpenConversation: openConversation,
    onOpenPending: () => openConversation(pendingMessageId),
    onLeavePending: () => { if (showingPending) openPage('home', 'sidebar') },
  })
  const pendingSend = firstRun?.snapshot.pendingSend
  // 页面只管输入框在场的那一份。外壳也登记一份，切页卸载输入框时不能瞬间报成空闲。
  const pendingControl = hasWaitingMessage(pendingSend) ? firstRun?.control : undefined
  const hasAddition = useSyncExternalStore(pendingControl?.subscribeAddition ?? noSubscription,
    () => !!pendingControl?.readAddition().trim(), () => false)
  useLayoutEffect(() => hasAddition ? trackPendingDraft(place.scope) : undefined, [hasAddition, place.scope])

  // 网页作品隔离在另一层，主窗口不读取它的输入；打开期间都按可能有字处理。
  const keepPage = webWorkOpen || pageText.dirty || settingsText.dirty
  useLayoutEffect(() => watchPageDrafts(place.scope, (busy) => {
    pageActivity.setState(() => keepPage || busy)
  }), [place.scope, pageActivity, keepPage])

  /** 退出、换号都先过了页面那一问。登录过期后去登录页的没问过，那时传 false。 */
  function readLocalWork(askedOnPage = true) {
    return readLocalAccountWork(place.scope, chat?.getState() ?? chatState, chat, pendingSend, askedOnPage)
  }

  async function needsCombinedWarning() {
    if (!activeBridge || unsaved.count() > 0) return true
    const tasks = await readAccountTasks(activeBridge.account, '退出登录', runningTaskCount, readLocalWork)
    return !tasks || tasks.runningTaskCount > 0 || !!tasks.draftWarning
  }

  const talkId = place.trail.current === 'conversation' ? place.conversationId : null
  const startingTool = talkId?.startsWith(newConversationPrefix) ? talkId.slice(newConversationPrefix.length) : undefined
  const talk = talkId === null ? undefined : chatState.conversations[talkId]?.detail ?? chatState.list.items.find(({ conversationId: id }) => id === talkId) ?? findSummary(toolLists?.getState(), talkId)
  /** 对话页左边是哪个工具的一栏。从通知点开、还没读到的，读到以前不知道。 */
  const columnToolId = startingTool ?? (showingPending ? pendingSend?.draft?.providerId : talk?.providerId)
  const opened = talkId === null ? undefined : chatState.conversations[talkId]
  const showingTalk = hostState.phase === 'signed-in' && signingInTo === null && !switchingAccount && openSettings === null && panel === null
  const visibleDetail = showingTalk && opened?.status === 'ready' && !opened.detailStale ? opened.detail : undefined
  const shownDetail = opened?.outgoing ? undefined : visibleDetail
  const talkStatuses = useTalkStatuses(activeBridge?.chat, owner, shownDetail, chat?.refreshAnswer)
  const unfinished = useUnfinishedConversation(
    activeBridge?.chat, hostState.phase === 'signed-in' ? owner : null, hostState.sessionRevision, visibleDetail?.conversationId, notify,
  )
  const shownTalk = useRef(talkId)
  useEffect(() => {
    shownTalk.current = talkId
    if (talk) lastOpened.current[talk.providerId] = talk.conversationId
  })

  const strandedKey = Object.entries(chatState.conversations).filter(([, { outgoing }]) =>
    outgoing?.status.kind === 'blocked' && outgoing.status.code === 'PROJECT_FOLDER_NOT_FOUND' && !outgoing.replacementId,
  ).map(([id]) => id).join('\n')
  // 旧对话的文件夹不在了，不等于它的项目现在用着的那个也不在了，要另外问。
  useEffect(() => {
    for (const id of strandedKey.split('\n')) {
      const project = findProject(toolLists?.getState(), id)
      if (project && !project.isDefaultWorkspace) void toolColumns?.folders.check(project.projectId)
    }
  }, [strandedKey, toolColumns])

  async function removeConversation(id: string, providerId: string): Promise<void> {
    if (await chat?.remove(id) && shownTalk.current === id) startConversation(providerId)
  }

  function leaveRemoved(projectId: string, ids: ReadonlyArray<string>, providerId: string): void {
    // 正要在它里面新建的，也不放在那里了，不然一发出去整个项目又列回来。
    chat?.leaveProject({ projectId, providerId })
    if (shownTalk.current !== null && ids.includes(shownTalk.current)) startConversation(providerId)
  }

  /**
   * 正看着的这段发不出去了，换一条接着聊：还在原来的项目里，没发出去的那一句直接放进新对话，不经过首页。
   * 不知道是哪个项目的，先请客户单独选文件夹。取消时原话留在原处。
   */
  async function continueInNew(from: string, providerId: string | undefined): Promise<void> {
    if (!chat) return
    const project = findProject(toolLists?.getState(), from)
    const isDefault = project?.isDefaultWorkspace ?? talk?.projectFolder.isDefaultWorkspace
    const continued = await chat.continueInNew(from, isDefault ? null : project?.projectId)
    if (!continued || shownTalk.current !== from) return
    if (continued.conversationId !== undefined) return openConversation(continued.conversationId)
    if (providerId === undefined) openPage('home', 'sidebar')
    else startHere(providerId)
  }

  /**
   * 原来的文件夹不在了，换一个，在这个工具里新建一条接着用。没发出去的只带正开着的那一条，别的几条留在各自的对话里。
   * 没选过文件夹的对话不属于哪个项目，没有原来的可换，只是另选一个。
   */
  async function chooseFolder(providerId: string, groupId: string | undefined): Promise<void> {
    if (!chat || groupId === undefined) return
    const lists = toolLists?.getState()
    const members = listProjectConversations(lists, groupId)
    const from = talk && strandedKey.split('\n').includes(talk.conversationId) && findGroupId(lists, talk) === groupId ? talk : undefined
    const chosen = await chat.chooseProjectFolder(members.length > 0 ? groupId : undefined, from?.conversationId, members)
    // 换过文件夹、对话却没建成的，项目也已经是新的了，都要重读。
    void toolLists?.rereadProjects()
    if (!chosen) return
    if (members.length > 0) toolColumns?.folders.accept(groupId)
    else if (from && !from.projectFolder.isDefaultWorkspace) notify('没有找到原来的项目，新对话将列在新项目中')
    // 选文件夹的时候去了别处的，不拉回来。
    if (shownTalk.current !== talkId) return
    if (chosen.conversationId !== undefined) return openConversation(chosen.conversationId)
    startConversation(providerId)
  }

  // 正开着的作品没了（在别处移除、换了一份名单），回应用中心，不留一页空白。
  const workGone = isWorkPage(place.trail.current) && works?.overview.status === 'ready' && !findOpenWork(works, place.trail.current)
  useEffect(() => {
    if (workGone) openPage(isReady('apps') ? 'apps' : 'home', 'sidebar')
  }, [workGone])

  useEffect(() => {
    if (!showingPending || !pendingSend || hasWaitingMessage(pendingSend)) return
    // 发出去了就换成那条对话；客户已经去了别的页面的，不把他拉回来。
    if (pendingSend.phase === 'dispatched' && pendingSend.dispatchedConversationId !== null) moveTo((trail) => trail, pendingSend.dispatchedConversationId)
    else openPage('home', 'sidebar')
  }, [showingPending, pendingSend])

  const privacy = findSettingsPage(availableSettingsPages(settingsPages, hostState.authenticated), 'privacy')
  const shell = {
    platform: hostState.platform,
    theme: hostState.theme,
    windowActions,
    maximized: hostState.maximized,
    fullScreen: hostState.fullScreen,
    toast: expiredWorkToast ? undefined : toast,
    onToastDismiss: dismissToast,
    onOpenPrivacy: privacy && !privacy.failed && hostState.phase !== 'starting' && hostState.phase !== 'expired' && !navigationPaused
      ? () => openSection('privacy', { kind: 'reporting-notice' })
      : undefined,
  }

  const expired = hostState.phase === 'expired'
  // 找回密码或切换账号也可能登回原账号。需要保留输入时沿用两步验证的隐藏页面，换人仍按 owner 重建。
  const keepWorkspace = expired && (leftRelogin?.to === 'code' || leftRelogin?.keepDrafts)
  // 登录过期后保留组件的输入状态，暂停其订阅和读取。换了人，设置页按账号重建。
  const settingsDialog = openSettings && activeBridge && domains && (
    <Activity mode={expired ? 'hidden' : 'visible'}><KnownPricesContext value={accountPrices}><UnsavedTextProvider tracker={leavingText}><HostSettingsDialog
      key={settingsVisit}
      pages={settingsPages}
      open={openSettings}
      authenticated={hostState.authenticated || expired}
      accountName={hostState.accountName}
      accountAvatarUrl={avatarUrl}
      accountKey={owner ?? 'signed-out'}
      onEditingChange={setEditingSettings}
      domains={domains}
      billing={activeBridge.billing}
      account={activeBridge.account}
      readyDomains={settingsDomains}
      openPrivacyPolicy={() => openLink('privacy')}
      openSupport={() => openLink('support')}
      dark={hostState.theme === 'dark'}
      platform={hostState.platform}
      openFeatures={openFeatures}
      runningTaskCount={runningTaskCount}
      readLocalWork={readLocalWork}
      unsaved={unsaved}
      showToast={showToast}
      navigate={(id) => leaveSettings(() => openPage(id, 'page'))}
      openSection={openSection}
      onClose={() => leaveSettings()}
    /></UnsavedTextProvider></KnownPricesContext></Activity>
  )

  async function saveBoardsForUpdate(): Promise<number> {
    if (expired) return unsaved.count()
    // 已经切到别页的画布不会重新挂载。只让这一位留在后台的画布用续期后的接口存稿。
    if (hostState.authenticated && domains && unsaved.count() > 0) {
      canvasOf(place.scope)?.renewBackgroundSave(domains.canvas)
    }
    return saveBeforeLeaving(unsaved)
  }

  // 必须更新和关窗口都跟账号无关，启动、登录和主界面共用。
  function windowPrompts(questions?: ReactNode) {
    return (
      <>
        {domains && readyDomains.includes('updates') ? (
          <RequiredUpdate
            offer={requiredUpdate}
            appUpdate={appUpdate}
            updates={domains.updates}
            dark={hostState.theme === 'dark'}
            guard={leavingText.guard}
            saveBoards={saveBoardsForUpdate}
            renewSession={expired && activeBridge ? (onBackToUpdate) => (
              <HostRelogin
                account={activeBridge.account}
                name={hostState.accountName}
                accountLabel={hostState.loginHint ?? hostState.accountName}
                onSignedIn={onSignedIn}
                onBackToUpdate={onBackToUpdate}
              />
            ) : undefined}
            onSupport={() => openLink('support')}
          >
            {questions}
          </RequiredUpdate>
        ) : questions}
        {domains && readyDomains.includes('closeWindow') && <CloseWindowPrompt service={domains.closeWindow} platform={hostState.platform} />}
      </>
    )
  }

  const textQuestions = <>{pageText.question}{installLogin.question}{settingsText.question}</>
  // 原页面在验证期间隐藏且不可操作。更新问到的草稿也要挂在当前登录页的更新框里。
  const loginQuestions = keepWorkspace && requiredUpdate ? textQuestions : hostState.phase === 'signed-out' && settingsText.question

  // 还没问到登没登录时先空着，免得登录页一闪就没了。
  if (hostState.phase === 'starting') return <SignedOutShell {...shell} overlays={windowPrompts()}>{null}</SignedOutShell>
  const loginScreen = (hostState.phase === 'signed-out' || (expired && leftRelogin !== null)) && (
    <SignedOutShell {...shell} overHero overlays={<>{hostState.phase === 'signed-out' && settingsDialog}{windowPrompts(loginQuestions)}</>}>
      {activeBridge && (
        <HostLogin
          bridge={activeBridge}
          host={hostState}
          startAt={leftRelogin?.to}
          onSignedIn={onSignedIn}
          onNotify={notify}
          onOpenLink={openLink}
          onRestartApp={restartApp}
        />
      )}
    </SignedOutShell>
  )
  if (loginScreen && !keepWorkspace) return loginScreen

  if (signingInTo !== null && activeBridge) {
    return (
      <SignedOutShell {...shell} overHero overlays={windowPrompts()}>
        <HostLogin
          bridge={activeBridge}
          host={hostState}
          signInAs={signingInTo.kind === 'expired' ? signingInTo.username : ''}
          returnTo={{ name: hostState.accountName, onReturn: () => setSigningInTo(null) }}
          onSignedIn={onSignedIn}
          onNotify={notify}
          onOpenLink={openLink}
          onRestartApp={restartApp}
        />
      </SignedOutShell>
    )
  }

  const { trail, conversationId, visit } = place
  const activePage = pages.find(({ id }) => id === trail.current)
  const openWork = findOpenWork(works, trail.current)
  const insideApp = activePage?.insideApp || isWorkPage(trail.current) || trail.current === 'conversation'
  // 首页自己写了断网和「重试」，这里管别的页。
  const waitingForSignIn = hostState.phase === 'restoring' && trail.current !== 'home' && !activePage?.worksSignedOut
  const atHome = !activePage && trail.current === 'home'
  const macos = hostState.platform === 'macos'
  // 返回会把网页作品关掉，填了一半的字就没了：键盘上不接，按钮上也不写，要走就点按钮。
  const back = { label: describePage(pageBehind(trail)), shortcut: webWorkOpen ? undefined : macos ? '⌘ [' : 'Alt ←', onBack: goBack }
  const account = {
    name: hostState.accountName,
    avatarUrl,
    balance: hostState.balance,
    // 登录正在恢复，读不了余额，也不能写成读失败；已经知道连不上了就别一直转。
    balanceLoading: hostState.balanceLoading || (hostState.phase === 'restoring' && (hostState.restoringMessage === null || signInRetry.retrying)),
  }
  const notice: SidebarNotice | undefined = hostState.restoringMessage === null
    ? undefined
    : { tone: 'offline', icon: 'wifi-off', title: signInRetry.title, detail: '连上后自动登录', actionLabel: signInRetry.retrying ? '正在重试' : '重试' }
  const upgradeNotice = atHome && panel === null && openSettings === null && firstRun?.snapshot.upgradeNotice.visible === true && workingFeatures.has('agents')
  const narrow = panel === 'account' && readNarrow()

  function drawPage(header: Pick<ConversationHeader, 'back' | 'media'>): ReactNode {
    if (waitingForSignIn) return <WaitingForSignIn offline={notice && signInRetry} />
    if (activePage) {
      return domains && activePage.render({
        domains,
        accountScope: place.scope,
        signedIn: hostState.authenticated,
        dark: hostState.theme === 'dark',
        platform: hostState.platform,
        openFeatures: activePage.id === 'apps' ? openFeatures : workingFeatures,
        failedFeatures,
        openedId: conversationId,
        back,
        showToast,
        navigate: (id) => openPage(id, 'page'),
        fillComposer: (offered) => {
          const words = fitToDraft(chat?.getState().homeText ?? '', offered)
          if (words === null) {
            showToast({ text: '内容太长，输入框放不下，请选一段复制' })
            return false
          }
          chat?.setHomeText(words)
          openPage('home', 'sidebar')
          return true
        },
        restartComputer: deviceNotices && (() => void restartComputer(deviceNotices, notify)),
        installAccount,
        openConversation,
        startConversation,
        chat,
        chatState,
        works,
        worksFailed: failedDomains.includes('works'),
        teamworkEntrance: teamwork && starter ? { items: teamworks, starter, draft: teamworkDraft, start: (id) => starter.start(teamwork, owner, 'teamwork', id), open: openTeamwork } : undefined,
      })
    }
    if (isWorkPage(trail.current)) {
      return works && openWork && <HostWork api={works.api} workId={openWork.id} kind={openWork.kind} title={openWork.title} back={back} showToast={showWorkToast} leavingAccount={switchingAccount} onShortcut={(shortcut) => runWorkShortcut(shortcut, { openPage: openFromKeyboard, onSearch: () => setPanel('search'), onBack: goBack })} />
    }
    if (!chat) return null
    if (trail.current === 'history') return <HostHistory chat={chat} state={chatState} others={teamworks.map(toTeamworkHistoryEntry)} onOpen={openConversation} onNewConversation={() => openPage('home', 'sidebar')} />
    if (showingPending) {
      return firstRun && (
        <HostPendingMessage
          accountScope={place.scope}
          home={firstRun}
          chat={chat}
          state={chatState}
          platform={hostState.platform}
          openFeatures={workingFeatures}
          header={header}
          onRecharge={() => openPage('recharge', 'page')}
          onOpenConversation={openConversation}
        />
      )
    }
    if (startingTool !== undefined) {
      const { startProject } = chatState
      const project = startProject && findRealProject(toolLists?.getState(), startProject.projectId, startingTool)
      return (
        <HostToolStart
          chat={chat}
          state={chatState}
          provider={findProvider(startingTool)}
          openFeatures={workingFeatures}
          header={header}
          // 选好以后又改了名的，写改过的那个。
          project={startProject ? {
            name: project ? nameOfProject(project) : startProject.name,
            missing: folderStates.get(startProject.projectId) === false,
            onChooseFolder: () => void chooseFolder(startingTool, startProject.projectId),
          } : undefined}
          onCheckProject={(projectId) => void toolColumns?.folders.check(projectId)}
          onOpenConversation={openConversation}
          onOpenAgents={() => openPage('agents', 'page')}
          onOpenSkills={() => openPage('skills', 'page')}
          onUseProvider={startHere}
        />
      )
    }
    if (trail.current === 'conversation' && conversationId !== null) {
      const project = findProject(toolLists?.getState(), conversationId)
      const folderId = chatState.conversations[conversationId]?.detail?.projectFolder.folderId
      return (
        <HostConversation
          chat={chat}
          state={chatState}
          conversationId={conversationId}
          summary={talk}
          projectName={project && nameOfProject(project)}
          onChooseFolder={() => chooseFolder(columnToolId ?? chatState.providerId, talk && findGroupId(toolLists?.getState(), talk))}
          onOpenFolder={folderId ? () => void chat.openFolder(folderId, conversationId) : undefined}
          openFeatures={workingFeatures}
          header={header}
          onNewConversation={() => void continueInNew(conversationId, columnToolId)}
          onRecharge={() => openPage('recharge', 'page')}
          onOpenDisabledKeys={() => openSection('api-keys', { kind: 'show-disabled-keys' })}
          // 过期时“登录已过期”的卡片已经在上面了；软件还没发现过期的，请客户自己退出再登。
          onSignIn={() => hostState.phase !== 'expired' && notify('请在账号菜单中退出登录，然后重新登录')}
          onOpenAgents={() => openPage('agents', 'page')}
          onOpenSkills={() => openPage('skills', 'page')}
          onUseProvider={startHere}
          onNotify={notify}
        />
      )
    }
    return (
      <HostHome
        chat={chat}
          unfinished={unfinished}
        state={chatState}
        firstRun={firstRun}
        platform={hostState.platform}
        openFeatures={workingFeatures}
        offline={notice && { title: signInRetry.title, retrying: signInRetry.retrying, onRetry: signInRetry.retry }}
        teamworks={teamworks}
        startTeamwork={teamwork && starter ? (id) => starter.start(teamwork, owner, 'home', id) : undefined}
        teamworkStarter={starter ?? undefined}
        dark={hostState.theme === 'dark'}
        hero={hero}
        onHeroChange={(change) => {
          if (currentOwner()) setHero((current) => ({ ...current, ...change }))
        }}
        onOpenConversation={openConversation}
        onOpenPending={() => openConversation(pendingMessageId)}
        onOpenTeamwork={openTeamwork}
        onOpenAgents={openAgents}
        onOpenSkills={() => openPage('skills', 'page')}
        onNotify={notify}
      />
    )
  }

  function findProvider(providerId: string): ComposerProvider {
    return chatState.providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  }

  function drawVisit(header: Pick<ConversationHeader, 'back' | 'media'>): ReactNode {
    return (
      <PageBoundary
        key={`${visit.pageId}:${visit.visit}`}
        onFail={() => setPlace((current) => ({ ...current, visit: markPageFailed(current.visit, visit.visit) }))}
        failure={(
          <PageError
            onReload={() => moveTo((current) => current)}
            onHome={() => openPage('home', 'sidebar')}
            onSupport={() => openLink('support')}
          />
        )}
      >
        <UnsavedTextProvider tracker={pageText.tracker}><PageContent accountScope={place.scope} draw={() => drawPage(header)} /></UnsavedTextProvider>
      </PageBoundary>
    )
  }

  /** 公告里的“去充值”：充值页或者设置里的那一节接通了才写。 */
  const canRecharge = isReady('recharge') || findSettingsPage(settingsPages, 'recharge') !== undefined

  /** 先后照统一的那一份；页面自己写了名字和图标的用它的。 */
  function describeEntry<TEntry extends Pick<SidebarEntry, 'label' | 'icon'> & { readonly id: string }>(entry: TEntry): TEntry {
    return { ...entry, ...pages.find(({ id }) => id === entry.id)?.entry }
  }

  const searchEntries = [
    // 设置是弹窗，不在主面板的页面名单里。搜索和账号菜单共用同一份开放名单。
    ...pageSearchEntries.filter(({ page }) => page === 'settings' || isReady(page)),
    ...chatState.list.items.map(({ conversationId: id, title }) => ({ id: `${conversationSearchPrefix}${id}`, label: title, icon: 'message-circle' as const, page: 'history' as const })),
    ...teamworks.map(({ conversationId: id, title }) => ({ id: `${conversationSearchPrefix}${teamworkEntryPrefix}${id}`, label: title, icon: 'workflow' as const, page: 'history' as const })),
  ]

  const app = (
    <AppShell
      {...shell}
      verificationScreen={loginScreen}
      insideApp={insideApp}
      accountRef={accountRef}
      agentsRef={agentsRef}
      messagesRef={messagesRef}
      onBack={trail.current === 'conversation' || trail.current === 'teamwork' || trail.current === 'messages' || (insideApp && !webWorkOpen) ? goBack : undefined}
      topBar={{
        news: hostState.authenticated && domains && readyDomains.includes('announcements') && (
          // 换了人重新来，上一个人的公告不留在屏幕上。
          <BarAnnouncement
            key={`bar:${owner ?? 'signed-out'}`}
            returnFocus={messagesRef}
            announcements={domains.announcements}
            canRecharge={canRecharge}
            onRecharge={() => openPage('recharge', 'page')}
            onNotify={notify}
          />
        ),
        messages: openFeatures.has('messages') ? {
          unreadCount: messages.snapshot?.unreadCount ?? 0,
          open: panel === 'messages',
          // 一条都没有时小面板是空的，直接去消息中心看“暂无消息”。
          onOpen: () => messages.snapshot?.items.length ? setPanel('messages') : openPage('messages', 'page'),
        } : undefined,
      }}
      version={{ current: appUpdate.currentVersion ?? undefined, onOpen: () => openSection('updates') }}
      sidebar={{
        entries: sidebarEntries.map(describeEntry),
        apps: (appCenterReady ? pinnedApps : sidebarApps).map(describeEntry),
        openFeatures,
        counts: { ...countWaiting(messages.snapshot), automations: automationCount },
        codingActivity,
        account,
        activeId: trail.current === 'teamwork' && conversationId === null ? 'apps' : trail.current === 'conversation' || trail.current === 'teamwork' ? 'history' : trail.current,
        notice,
        update: readyUpdate ? {
          version: readyUpdate.version,
          onRestart: () => readyUpdate.note ? setRestartNoteFor(readyUpdate.version) : leavingText.guard(() => appUpdate.install(readyUpdate.version)),
        } : undefined,
        onNoticeAction: signInRetry.retry,
        agentsMark: !atHome && firstRun?.notice && <InstallMark name={firstRun.target.name} view={firstRun.notice} />,
        agentsHighlighted: upgradeNotice,
        accountOpen: panel === 'account' || panel === 'switch-account',
        onNavigate: (id) => openPage(id, 'sidebar'),
        onBrand: () => openPage('home', 'sidebar'),
        onSearch: () => setPanel('search'),
        onRecharge: () => openPage('recharge', 'sidebar'),
        onReloadBalance: notice ? signInRetry.retry : reloadBalance,
        onOpenAccount: () => setPanel('account'),
      }}
      overlays={(
        <>
          {upgradeNotice && (
            <UpgradeNotice
              anchor={agentsRef}
              onView={() => {
                void firstRun?.control.dismissUpgradeNotice()
                openPage('agents', 'sidebar')
              }}
              onDismiss={() => void firstRun?.control.dismissUpgradeNotice()}
            />
          )}
          {panel === 'account' && (
            <Popover anchor={accountRef} width={288} label="账号" fromSidebar={narrow || insideApp ? 'collapsed' : 'expanded'} onClose={() => setPanel(null)}>
              <AccountMenu
                openFeatures={openFeatures}
                account={account}
                restoring={hostState.phase === 'restoring'}
                showBalance={narrow || insideApp}
                themeChoice={hostState.themeChoice}
                onThemeChange={chooseTheme}
                onOpen={(target) => {
                  setPanel(null)
                  openPage(target, 'sidebar')
                }}
                onSwitchAccount={() => {
                  setPanel(null)
                  pageText.tracker.guard(() => setPanel('switch-account'))
                }}
                hasRunningConversations={runningTaskCount > 0}
                needsCombinedWarning={needsCombinedWarning}
                onSignOut={(warned) => {
                  setPanel(null)
                  pageText.tracker.guard(() => void signOutOfAccount(warned))
                }}
              />
            </Popover>
          )}
          {panel === 'switch-account' && activeBridge && (
            <Popover anchor={accountRef} width={328} label="切换账号" fromSidebar={readNarrow() || insideApp ? 'collapsed' : 'expanded'} onClose={() => setPanel(null)}>
              <HostAccountSwitcher
                account={activeBridge.account}
                avatars={domains && readyDomains.includes('avatars') ? domains.avatars : null}
                runningTaskCount={runningTaskCount}
                readLocalWork={readLocalWork}
                unsaved={unsaved}
                onBack={() => setPanel('account')}
                onSwitching={setSwitchingAccount}
                onSwitched={(name) => {
                  setPanel((current) => current === 'switch-account' ? null : current)
                  const text = `已切换到 ${name}`
                  if (currentOwner()) switchedNotice.current = text
                  notifyWindow(text)
                }}
                onSignIn={(request) => {
                  setPanel(null)
                  setSigningInTo(request)
                }}
                onRestartApp={restartApp}
              />
            </Popover>
          )}
          {panel === 'messages' && domains && (
            <MessagesPopover
              anchor={messagesRef}
              domains={domains}
              snapshot={messages.snapshot}
              canRecharge={openFeatures.has('recharge')}
              showToast={showToast}
              navigate={(id) => openPage(id, id === 'messages' ? 'page' : 'sidebar')}
              openConversation={openConversation}
              onClose={() => setPanel(null)}
            />
          )}
          {panel === 'search' && (
            <SearchDialog
              entries={searchEntries}
              openFeatures={openFeatures}
              onOpen={(id) => {
                setPanel(null)
                if (id.startsWith(conversationSearchPrefix)) openConversation(id.slice(conversationSearchPrefix.length))
                else openPage(pageSearchEntries.find((entry) => entry.id === id)?.page ?? 'home', 'sidebar')
              }}
              onClose={() => setPanel(null)}
            />
          )}
          {settingsDialog}
          {readyUpdate?.note && restartNoteFor === readyUpdate.version && (
            <RestartNoteDialog
              version={readyUpdate.version}
              note={readyUpdate.note}
              onRestart={() => {
                setRestartNoteFor(null)
                leavingText.guard(() => appUpdate.install(readyUpdate.version))
              }}
              onClose={() => setRestartNoteFor(null)}
            />
          )}
          {expired && !keepWorkspace && !requiredUpdate && activeBridge && (
            <HostRelogin
              account={activeBridge.account}
              name={hostState.accountName}
              accountLabel={hostState.loginHint ?? hostState.accountName}
              onSignedIn={onSignedIn}
              onTwoFactor={() => leaveRelogin('code')}
              onForgotPassword={() => leaveRelogin('forgot-password')}
              onSwitchAccount={() => leaveRelogin('switch-account')}
              onRestartApp={restartApp}
            />
          )}
          {leaving?.by === 'sign-out' && (hostState.authenticated || hostState.phase === 'restoring') && (
            <SignOutDialog
              restoring={hostState.phase === 'restoring'}
              name={hostState.accountName}
              avatarUrl={avatarUrl}
              {...leaving.tasks}
              unsavedBoardCount={leaving.unsavedBoardCount}
              supportDraft={leaving.supportDraft}
              onSignOut={signOut}
              onClose={() => setLeaving(null)}
            />
          )}
          {leaving?.by === 'relogin' && expired && !requiredUpdate && (
            <LeaveUnsavedDialog
              switching={leaving.to === 'switch-account'}
              unsavedBoardCount={leaving.unsavedBoardCount}
              supportDraft={leaving.supportDraft}
              draftWarning={leaving.draftWarning}
              onLeave={() => {
                setLeaving(null)
                setLeftRelogin({ to: leaving.to, keepDrafts: !!leaving.draftWarning })
              }}
              onClose={() => {
                setLeaving(null)
                if (leaving.to === 'code' && activeBridge) cancelLoginCode(activeBridge, notify)
              }}
            />
          )}
          {hostState.authenticated && domains && readyDomains.includes('announcements') && (
            // 换了人重新来，上一个人的弹窗不留在屏幕上。
            <AnnouncementPopup
              key={`announcement:${owner ?? 'signed-out'}`}
              announcements={domains.announcements}
              canRecharge={canRecharge}
              onRecharge={() => openPage('recharge', 'page')}
              onNotify={notify}
            />
          )}
          {hostState.authenticated && domains && readyDomains.includes('storage') && (
            // 每个账号的素材文件夹是分开的，换了人重新提一次。
            <StorageNotice
              key={`storage:${owner ?? 'signed-out'}`}
              storage={domains.storage}
              sessionRevision={hostState.sessionRevision}
              quiet={openSettings !== null || !findSettingsPage(settingsPages, 'privacy')}
              showToast={showToast}
              onOpen={() => openSection('privacy')}
              onRecovered={works && workingFeatures.has('apps') ? () => followNotice('page', () => {
                recoveredWorksRequest.ask(place.scope)
                openPage('apps', 'sidebar')
              }) : undefined}
            />
          )}
          {/* 登录页自己放着更新和关窗口两个框。 */}
          {!keepWorkspace && windowPrompts(textQuestions)}
        </>
      )}
    >
      {/* 换了人整页重来，上一个人的内容不留在屏幕上；同一个人续期不重来。 */}
      <Fragment key={owner ?? 'signed-out'}>
        {chat && toolColumns && columnToolId !== undefined ? (
          // 在一个工具里换着看对话，左边那一栏不跟着重来。那一栏自己坏了就只剩对话，照样能聊。
          <PageBoundary key="tool-column" onFail={() => undefined} failure={drawVisit({ back })}>
            <ToolFrame
              chat={chat}
              columns={toolColumns}
              statuses={talkStatuses}
              provider={findProvider(columnToolId)}
              providers={chatState.providers}
              activeId={talk?.conversationId}
              choosingFolder={chatState.folderMove !== null}
              starting={startingTool !== undefined}
              startingIn={startingTool === undefined ? undefined : chatState.startProject?.projectId}
              back={back}
              agents={domains && hostState.authenticated && readyDomains.includes('agents') ? domains.agents : undefined}
              onSwitchTool={switchTool}
              onStart={() => startHere(columnToolId)}
              onStartInProject={(projectId) => startIn(columnToolId, findRealProject(toolLists?.getState(), projectId, columnToolId), true)}
              onOpen={openConversation}
              onRemove={(id) => void removeConversation(id, columnToolId)}
              onRemovedProject={(projectId, ids) => leaveRemoved(projectId, ids, columnToolId)}
              onChooseFolder={(groupId) => void chooseFolder(columnToolId, groupId)}
              onShowAll={() => openPage('history', 'sidebar')}
              showToast={showToast}
            >
              {drawVisit}
            </ToolFrame>
          </PageBoundary>
        ) : drawVisit({ back })}
      </Fragment>
    </AppShell>
  )
  return <AnnouncementsPaused value={!!requiredUpdate}>{app}</AnnouncementsPaused>
}

/** 在兜底那一层里面画，页面自己画不出来时才接得住。 */
function PageContent({ accountScope, draw }: { accountScope: object; draw(): ReactNode }) {
  return <QuestionDraftScope value={accountScope}>{draw()}</QuestionDraftScope>
}
