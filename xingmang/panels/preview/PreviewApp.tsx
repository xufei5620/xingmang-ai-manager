import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AccountMenu, type AccountMenuTarget } from '../app/AccountMenu'
import { AnnouncementDialog } from '../app/AnnouncementDialog'
import { AppShell, narrowWindowQuery } from '../app/AppShell'
import { TopBarNews } from '../app/TopBar'
import { MessagesPanel } from '../app/MessagesPanel'
import { NewConversationDialog } from '../app/NewConversationDialog'
import { defaultPinnedAppIds, pinnedSidebarApps, sidebarApps } from '../app/navigation'
import { describePage, enterPage, leavePage, pageBehind, switchPage, type PageTrail } from '../app/page-trail'
import { firstVisit, goToPage, markPageFailed } from '../app/page-visit'
import { PageBoundary } from '../app/PageBoundary'
import { ReloginDialog } from '../app/ReloginDialog'
import { SearchDialog } from '../app/SearchDialog'
import { settingsSectionIds, type SettingsSectionId } from '../app/settings'
import type { SettingMatch } from '../app/settings-search'
import { SettingsDialog } from '../app/SettingsDialog'
import type { DesktopPlatform, ThemeChoice } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import { composerFolders, composerProviders, composerSelections, composerSkills, heroCities, heroPreferences, recentWorks } from '../fixtures/home'
import { messagePages } from '../fixtures/messages'
import { announcement, loadingBalanceAccount, messages as sampleMessages, searchEntries, sidebarAccount, sidebarEntries } from '../fixtures/shell'
import { allFeatures } from '../fixtures/open-features'
import { PageError } from '../pages/error/PageError'
import { Composer, type ComposerProps } from '../pages/home/Composer'
import { settleSelection } from '../pages/home/composer-state'
import { HomePage } from '../pages/home/HomePage'
import { quickStartItems } from '../pages/home/quick-start-items'
import type { ComposerAttachment, VoiceInputState } from '../pages/home/types'
import { Button } from '../ui/controls'
import { Popover } from '../ui/Popover'
import { useToast, type ToastMessage } from '../ui/Toast'
import { BrokenPage } from './BrokenPage'
import type { HomeExtras, PreviewContext } from './preview-page'
import { findPreviewPage, findSettingsPageId, scenarios } from './scenarios'

interface PreviewHost extends WindowActions {
  platform: DesktopPlatform
}

declare global {
  interface Window {
    /** 只有离线预览的窗口才有，浏览器里打开时没有。 */
    xingmangPreview?: PreviewHost
  }
}

function doNothing() {}

function usePlainHome(): HomeExtras {
  return {}
}

const browserHost: PreviewHost = { platform: 'windows', minimize: doNothing, toggleMaximize: doNothing, close: doNothing }
const darkQuery = '(prefers-color-scheme: dark)'

function useMediaQuery(text: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(text)
      query.addEventListener('change', onChange)
      return () => query.removeEventListener('change', onChange)
    },
    () => window.matchMedia(text).matches,
  )
}

/** 菜单上的一行打开的是哪一页，不写就是同名的那一页。 */
const accountMenuPages: Readonly<Partial<Record<AccountMenuTarget, string>>> = { settings: 'general' }

function UnfinishedPage({ title, onHome }: { title: string; onHome(): void }) {
  return (
    <div className="xm-page-error">
      <h1>{title}</h1>
      <p>这一页还没做</p>
      <div><Button onClick={onHome}>返回首页</Button></div>
    </div>
  )
}

interface PreviewStart {
  scenario: string
  /** 换画面时把客户选的外观带过去。 */
  theme?: ThemeChoice
  toast?: ToastMessage
  visit: number
}

/** 用示例数据把画面跑起来：给截图比对用，也给人点着看。不联网，不读任何真实数据。 */
export function PreviewApp() {
  const [start, setStart] = useState<PreviewStart>(() => ({ scenario: new URLSearchParams(window.location.search).get('scenario') ?? '', visit: 0 }))
  return <PreviewWindow key={start.visit} start={start} onRestart={(next) => setStart(({ visit }) => ({ ...next, visit: visit + 1 }))} />
}

function PreviewWindow({ start, onRestart }: { start: PreviewStart; onRestart(next: Omit<PreviewStart, 'visit'>): void }) {
  const parameters = useMemo(() => new URLSearchParams(window.location.search), [])
  const scenario = scenarios[start.scenario] ?? {}
  const host = window.xingmangPreview ?? browserHost
  const openFeatures = scenario.openFeatures ?? allFeatures
  const requested = parameters.get('platform')
  const platform = requested === 'macos' || requested === 'linux' ? requested : host.platform

  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(start.theme ?? scenario.theme ?? 'light')
  const [panel, setPanel] = useState(scenario.panel)
  const [trail, setTrail] = useState(() => switchPage(scenario.place === 'main' && scenario.pageId ? scenario.pageId : 'home'))
  const activeId = trail.current
  const [page, setPage] = useState(() => firstVisit(activeId))
  function move(next: PageTrail) {
    setTrail(next)
    setPage((current) => goToPage(current, next.current))
  }
  const [overId, setOverId] = useState(scenario.place === 'over' || scenario.place === 'settings' ? scenario.pageId : undefined)
  const [text, setText] = useState(scenario.text ?? '')
  const [attachments, setAttachments] = useState<ReadonlyArray<ComposerAttachment>>(scenario.attachments ?? [])
  const [providerId, setProviderId] = useState(scenario.providerId ?? 'deepseek')
  const [selections, setSelections] = useState(composerSelections)
  const [hero, setHero] = useState(heroPreferences)
  const [pinnedAppIds, setPinnedAppIds] = useState(defaultPinnedAppIds)
  const [messages, setMessages] = useState(scenario.messages ?? sampleMessages)
  const [now] = useState(() => new Date())
  const [dialog, setDialog] = useState(scenario.dialog)
  const [news, setNews] = useState(scenario.news)
  const [searchTarget, setSearchTarget] = useState<SettingMatch>()
  const [loginError, setLoginError] = useState<string>()
  const [teamworkEnabled, setTeamworkEnabled] = useState(true)
  const [folderId, setFolderId] = useState(scenario.folderId ?? null)
  const [chosenSkillIds, setChosenSkillIds] = useState<ReadonlyArray<string>>([])
  const [voice, setVoice] = useState<VoiceInputState>(scenario.voice ?? { status: 'needs-download', sizeLabel: '241 MB' })
  const [desktopControl, setDesktopControl] = useState(scenario.desktopControl ?? 'off')
  const { toast, show: showToast, dismiss: dismissToast } = useToast()
  const [firstNotice] = useState(() => Symbol())
  const notYet = () => showToast({ text: '这一步还没做' })
  function goTo(id: string, from: 'page' | 'sidebar' = 'page') {
    const place = findPreviewPage(id)?.place
    if (place === 'over' || place === 'settings') setOverId(id)
    else if (place === 'main' || (place === undefined && searchEntries.some((entry) => entry.id === id))) {
      setOverId(undefined)
      move(from === 'sidebar' ? switchPage(id) : enterPage(trail, id))
    } else notYet()
  }
  const agentsRef = useRef<HTMLButtonElement>(null)
  // 画面在打开时就定了，之后不会换，所以每次调用的都是同一个 hook。
  const useHome = scenario.useHome ?? usePlainHome
  const home = useHome({ platform, agentsRef, goTo })
  const accountRef = useRef<HTMLButtonElement>(null)
  const messagesRef = useRef<HTMLButtonElement>(null)
  const systemDark = useMediaQuery(darkQuery)
  const narrow = useMediaQuery(narrowWindowQuery)
  const theme = themeChoice === 'auto' ? (systemDark ? 'dark' : 'light') : themeChoice
  const [balanceReload, setBalanceReload] = useState<'none' | 'loading' | 'done'>('none')
  const account = balanceReload === 'loading' ? loadingBalanceAccount : balanceReload === 'done' ? sidebarAccount : home.account ?? scenario.account ?? sidebarAccount
  const unreadCount = home.newCustomer || scenario.newCustomer ? 0 : messages.filter(({ unread }) => unread).length
  const selection = selections[providerId]

  useEffect(() => {
    if (balanceReload !== 'loading') return
    const timer = window.setTimeout(() => setBalanceReload('done'), 900)
    return () => window.clearTimeout(timer)
  }, [balanceReload])

  useEffect(() => {
    const firstToast = start.toast ?? scenario.toast
    // 开发模式这里会跑两遍，同一条只占一个位置。
    if (firstToast) showToast({ ...firstToast, actionGroup: firstNotice })
    const steps = scenario.open === undefined ? [] : [scenario.open].flat()
    let next = 0
    let frame = 0
    function clickNext() {
      const wanted = steps[next]
      if (wanted === undefined) return
      const target = [...document.querySelectorAll<HTMLButtonElement>('.xm-app button')]
        .find((button) => [button.getAttribute('aria-label'), button.title, button.textContent].some((name) => name === wanted || name?.startsWith(`${wanted}，`)) || button.querySelector('.xm-nowrap')?.textContent === wanted)
      if (target) {
        next += 1
        target.click()
      }
      frame = requestAnimationFrame(clickNext)
    }
    frame = requestAnimationFrame(clickNext)
    return () => cancelAnimationFrame(frame)
  }, [scenario, start, showToast, firstNotice])

  const closePanel = () => setPanel(undefined)
  const popoverSide = narrow ? 'collapsed' as const : 'expanded' as const

  const composer: Omit<ComposerProps, 'openFeatures'> = {
    text,
    providers: composerProviders,
    providerId,
    selection: selection ?? { usedPercent: null },
    attachments,
    folders: composerFolders,
    folderId,
    skills: composerSkills,
    chosenSkillIds,
    desktopControl,
    teamworkEnabled,
    voice,
    onTextChange: setText,
    onProviderChange: setProviderId,
    onSelectionChange: (change) => setSelections((current) => {
      const previous = current[providerId]
      const provider = composerProviders.find(({ id }) => id === providerId)
      return previous && provider ? { ...current, [providerId]: settleSelection(provider, { ...previous, ...change }) } : current
    }),
    onSend: () => {
      setText('')
      if (findPreviewPage('conversation')) goTo('conversation')
    },
    onUpload: () => setAttachments((current) => [...current, { id: String(current.length), name: '上课时间表.xlsx', icon: 'table-2' }]),
    onRemoveAttachment: (id) => setAttachments((current) => current.filter((attachment) => attachment.id !== id)),
    onTeamworkChange: setTeamworkEnabled,
    onFolderChange: setFolderId,
    onBrowseFolder: notYet,
    onSkillToggle: (id) => setChosenSkillIds((current) => current.includes(id) ? current.filter((chosen) => chosen !== id) : [...current, id]),
    onDesktopControl: () => setDesktopControl((current) => current === 'on' ? 'off' : 'on'),
    onInspiration: () => goTo('inspiration'),
    onVoiceDownload: () => setVoice({ status: 'downloading', percent: 40 }),
    onVoiceCancelDownload: () => setVoice({ status: 'needs-download', sizeLabel: '241 MB' }),
    onVoiceStart: () => setVoice({ status: 'listening', elapsedSeconds: 0 }),
    onVoiceFinish: () => setVoice({ status: 'ready' }),
    onMicrophoneSettings: () => setVoice({ status: 'ready' }),
    onCompact: notYet,
    footer: home.composerFooter,
    sample: home.sample,
  }
  const closeDialog = () => setDialog(undefined)
  const pageLabel = searchEntries.find(({ id }) => id === activeId)?.label ?? ''
  function openSettings(section: SettingsSectionId, target?: SettingMatch) {
    setSearchTarget(target)
    // 预览里素材和发票各有一张独立画面，点“订单”时不能误进共用同一导航项的“发票”。
    if (target?.requires === 'storage') return goTo('storage')
    goTo(section === 'orders' ? 'orders' : findSettingsPageId(section))
  }
  const openFromSearch = (id: string, target?: SettingMatch) => {
    closeDialog()
    if (id === 'settings') return openSettings(target?.section ?? 'general', target)
    goTo(id, 'sidebar')
  }
  const goBack = () => move(leavePage(trail))
  const highlightId = findPreviewPage(activeId)?.highlightId ?? activeId

  const context: PreviewContext = {
    platform,
    theme,
    openFeatures,
    windowActions: host,
    toast,
    onToastDismiss: dismissToast,
    notify: showToast,
    notYet,
    goTo,
    pinnedAppIds,
    onPinnedAppsChange: setPinnedAppIds,
    back: { label: describePage(pageBehind(trail)), shortcut: platform === 'macos' ? '⌘[' : 'Alt ←', onBack: goBack },
    close: () => setOverId(undefined),
    restart: (name, toast) => onRestart({ scenario: name, theme: themeChoice, toast }),
  }

  if (scenario.place === 'window') return scenario.draw?.(context)

  /** 指定了画面的那一页用画面自己的数据，从别处点进来的用平时那一份。 */
  function drawPage(id: string) {
    return id === scenario.pageId ? scenario.draw?.(context) : findPreviewPage(id)?.enter?.(context)
  }

  const overPage = overId === undefined ? undefined : findPreviewPage(overId)
  const settingsSection = overPage?.place === 'settings' ? settingsSectionIds.find((id) => id === (overPage.highlightId ?? overPage.id)) : undefined

  return (
    <AppShell
      platform={platform}
      theme={theme}
      insideApp={Boolean(findPreviewPage(activeId)?.insideApp) || sidebarApps.some(({ id }) => id === highlightId)}
      onBack={activeId === 'home' ? undefined : goBack}
      windowActions={host}
      accountRef={accountRef}
      messagesRef={messagesRef}
      agentsRef={agentsRef}
      overlays={activeId === 'home' && !page.failed && !dialog && !panel && overId === undefined && home.agentsNotice}
      toast={toast}
      onToastDismiss={dismissToast}
      topBar={{
        news: news !== undefined && <TopBarNews title={news} onOpen={() => { setNews(undefined); setDialog('announcement') }} onClose={() => setNews(undefined)} />,
        messages: openFeatures.has('messages') ? { unreadCount, open: panel === 'messages', onOpen: () => setPanel('messages') } : undefined,
      }}
      version={{ current: '1.0.0', onOpen: () => goTo('updates') }}
      sidebar={{
        openFeatures,
        entries: sidebarEntries,
        apps: pinnedSidebarApps(pinnedAppIds, highlightId),
        account,
        activeId: page.failed ? '' : highlightId,
        counts: scenario.counts,
        agentsMark: activeId === 'home' ? undefined : home.agentsMark,
        agentsHighlighted: activeId === 'home' && Boolean(home.agentsNotice),
        notice: scenario.notice,
        update: scenario.updateVersion === undefined ? undefined : { version: scenario.updateVersion, onRestart: notYet },
        accountOpen: panel === 'account',
        onNavigate: (id) => goTo(id, 'sidebar'),
        onBrand: () => goTo('home', 'sidebar'),
        onSearch: () => setDialog('search'),
        onRecharge: () => goTo('recharge'),
        onReloadBalance: () => setBalanceReload('loading'),
        onOpenAccount: () => setPanel('account'),
        onNoticeAction: notYet,
      }}
    >
      <PageBoundary
        key={page.visit}
        onFail={() => setPage((current) => markPageFailed(current, page.visit))}
        failure={<PageError onReload={() => move(trail)} onHome={() => move(switchPage('home'))} onSupport={() => goTo('help')} />}
      >
        {scenario.pageFailed && page.visit === 0 ? <BrokenPage /> : activeId !== 'home' ? drawPage(activeId) ?? <UnfinishedPage title={pageLabel} onHome={() => goTo('home')} /> : <HomePage
        openFeatures={openFeatures}
        dark={theme === 'dark'}
        now={now}
        hero={hero}
        sceneOverride={theme === 'dark' && scenario.theme !== 'dark' ? { ...scenario.scene, time: 'night' } : scenario.scene}
        cities={heroCities}
        quickStart={quickStartItems.slice(0, 6)}
        recentWorks={home.newCustomer ? [] : recentWorks}
        composerPerch={home.composerPerch}
        composer={composer}
        onHeroChange={(change) => setHero((current) => ({ ...current, ...change }))}
        onHeroUpload={(file) => setHero((current) => ({ ...current, choice: 'custom', customUrl: URL.createObjectURL(file) }))}
        onQuickStart={(item) => setText(item.prompt)}
        onOpenWork={notYet}
        onMoreIdeas={() => goTo('inspiration')}
        onAllWorks={() => goTo('history')}
      />}
      </PageBoundary>
      {overId !== undefined && (settingsSection
        ? <SettingsDialog section={settingsSection} initialTarget={searchTarget} openFeatures={openFeatures} account={account} onOpen={openSettings} onInvite={() => goTo('invite')} onClose={() => { setSearchTarget(undefined); context.close() }}><Fragment key={`${overId}:${searchTarget?.tab ?? ''}`}>{drawPage(overId)}</Fragment></SettingsDialog>
        : <Fragment key={overId}>{drawPage(overId)}</Fragment>)}
      {dialog === 'announcement' && <AnnouncementDialog announcement={announcement} onAccept={closeDialog} onClose={closeDialog} />}
      {dialog === 'search' && <SearchDialog entries={searchEntries} openFeatures={openFeatures} onOpen={openFromSearch} onClose={closeDialog} />}
      {dialog === 'new-conversation' && <NewConversationDialog composer={<Composer {...composer} openFeatures={openFeatures} />} suggestions={quickStartItems.slice(0, 4)} onSuggestion={(item) => setText(item.prompt)} onClose={closeDialog} />}
      {dialog === 'relogin' && (
        <ReloginDialog
          name={account.name}
          accountLabel="alex@example.com"
          error={loginError}
          onSubmit={(password) => password.length > 5 ? closeDialog() : setLoginError('密码错误')}
          onForgotPassword={notYet}
          onSwitchAccount={closeDialog}
        />
      )}
      {panel === 'account' && (
        <Popover anchor={accountRef} width={288} label="账号" fromSidebar={popoverSide} onClose={closePanel}>
          <AccountMenu
            openFeatures={openFeatures}
            account={account}
            showBalance={narrow}
            rewardLabel="可用返利 $12.00"
            updateLabel="1.0.1 可更新"
            themeChoice={themeChoice}
            onThemeChange={setThemeChoice}
            onOpen={(target) => { closePanel(); goTo(accountMenuPages[target] ?? target) }}
            onSwitchAccount={() => { closePanel(); goTo('account-switcher') }}
            onSignOut={() => onRestart({ scenario: '登录6_退出后', theme: themeChoice })}
          />
        </Popover>
      )}
      {panel === 'messages' && (
        <Popover anchor={messagesRef} width={372} label="消息" onClose={closePanel}>
          <MessagesPanel messages={messages} onOpen={(id) => { closePanel(); goTo(messagePages[id] ?? 'conversation') }} onReadAll={() => setMessages((current) => current.map((message) => ({ ...message, unread: false })))} onShowAll={() => { closePanel(); goTo('messages') }} />
        </Popover>
      )}
    </AppShell>
  )
}
