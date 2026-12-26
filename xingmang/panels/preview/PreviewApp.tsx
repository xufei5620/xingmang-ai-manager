import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AccountMenu } from '../app/AccountMenu'
import { AnnouncementDialog } from '../app/AnnouncementDialog'
import { AppShell, narrowWindowQuery } from '../app/AppShell'
import { MessagesPanel } from '../app/MessagesPanel'
import { NewConversationDialog } from '../app/NewConversationDialog'
<<<<<<< HEAD
import { sidebarApps } from '../app/navigation'
import { describePage, enterPage, leavePage, pageBehind, switchPage } from '../app/page-trail'
=======
import { firstVisit, goToPage, markPageFailed } from '../app/page-visit'
import { PageBoundary } from '../app/PageBoundary'
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
import { ReloginDialog } from '../app/ReloginDialog'
import { SearchDialog } from '../app/SearchDialog'
import { settingsSectionIds } from '../app/settings'
import { SettingsDialog } from '../app/SettingsDialog'
import type { DesktopPlatform, ThemeChoice } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import { composerFolders, composerProviders, composerSelections, composerSkills, heroCities, heroPreferences, quickStartItems, recentWorks } from '../fixtures/home'
import { announcement, loadingBalanceAccount, messages as sampleMessages, searchEntries, sidebarAccount, sidebarEntries } from '../fixtures/shell'
import { allFeatures } from '../fixtures/open-features'
import { PageError } from '../pages/error/PageError'
import { Composer, type ComposerProps } from '../pages/home/Composer'
import { settleSelection } from '../pages/home/composer-state'
import { HomePage } from '../pages/home/HomePage'
<<<<<<< HEAD
import type { ComposerAttachment, VoiceInputState } from '../pages/home/types'
import { Button } from '../ui/controls'
import { Popover } from '../ui/Popover'
import { useToast } from '../ui/Toast'
import type { PreviewContext } from './preview-page'
import { findPreviewPage, scenarios } from './scenarios'
=======
import { LoginPage } from '../pages/login/LoginPage'
import type { LoginActionResult } from '../pages/login/types'
import type { ComposerAttachment, VoiceInputState } from '../pages/home/types'
import { Button } from '../ui/controls'
import { Popover } from '../ui/Popover'
import { useToast, type ToastMessage } from '../ui/Toast'
import { BrokenPage } from './BrokenPage'
import { CrashPreview } from './CrashPreview'
import { scenarios } from './scenarios'
>>>>>>> feat(panels): add the page shown when the whole interface cannot load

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
}

/** 用示例数据把画面跑起来：给截图比对用，也给人点着看。不联网，不读任何真实数据。 */
export function PreviewApp({ scenario }: { scenario?: string }) {
  const [start, setStart] = useState<PreviewStart & { visit: number }>(() => ({ scenario: scenario ?? new URLSearchParams(window.location.search).get('scenario') ?? '', visit: 0 }))
  return <PreviewWindow key={start.visit} start={start} onOpen={(next) => setStart(({ visit }) => ({ ...next, visit: visit + 1 }))} />
}

function PreviewWindow({ start, onOpen }: { start: PreviewStart; onOpen(next: PreviewStart): void }) {
  const parameters = useMemo(() => new URLSearchParams(window.location.search), [])
  const scenario = scenarios[start.scenario] ?? {}
  const host = window.xingmangPreview ?? browserHost
  const openFeatures = scenario.openFeatures ?? allFeatures
  const requested = parameters.get('platform')
  const platform = requested === 'macos' || requested === 'linux' ? requested : host.platform

  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(start.theme ?? scenario.theme ?? 'light')
  const [panel, setPanel] = useState(scenario.panel)
<<<<<<< HEAD
  const [trail, setTrail] = useState(() => switchPage(scenario.place === 'main' && scenario.pageId ? scenario.pageId : 'home'))
  const activeId = trail.current
  const [overId, setOverId] = useState(scenario.place === 'over' || scenario.place === 'settings' ? scenario.pageId : undefined)
=======
  const [page, setPage] = useState(() => firstVisit('home'))
  const activeId = page.pageId
  const setActiveId = (id: string) => setPage((current) => goToPage(current, id))
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
  const [text, setText] = useState(scenario.text ?? '')
  const [attachments, setAttachments] = useState<ReadonlyArray<ComposerAttachment>>(scenario.attachments ?? [])
  const [providerId, setProviderId] = useState('deepseek')
  const [selections, setSelections] = useState(composerSelections)
  const [hero, setHero] = useState(heroPreferences)
  const [messages, setMessages] = useState(sampleMessages)
  const [now] = useState(() => new Date())
  const [dialog, setDialog] = useState(scenario.dialog)
  const [loginError, setLoginError] = useState<string>()
  const [teamworkEnabled, setTeamworkEnabled] = useState(true)
  const [folderId, setFolderId] = useState(scenario.folderId ?? null)
  const [chosenSkillIds, setChosenSkillIds] = useState<ReadonlyArray<string>>([])
  const [voice, setVoice] = useState<VoiceInputState>(scenario.voice ?? { status: 'needs-download', sizeLabel: '241 MB' })
  const { toast, show: showToast, dismiss: dismissToast } = useToast()
  const notYet = () => showToast({ text: '这一步还没做' })
  function goTo(id: string, from: 'page' | 'sidebar' = 'page') {
    const place = findPreviewPage(id)?.place
    if (place === 'over' || place === 'settings') setOverId(id)
    else if (place === 'main' || (place === undefined && searchEntries.some((entry) => entry.id === id))) {
      setOverId(undefined)
      setTrail((current) => from === 'sidebar' ? switchPage(id) : enterPage(current, id))
    } else notYet()
  }
  const accountRef = useRef<HTMLButtonElement>(null)
  const messagesRef = useRef<HTMLButtonElement>(null)
  const systemDark = useMediaQuery(darkQuery)
  const narrow = useMediaQuery(narrowWindowQuery)
  const theme = themeChoice === 'auto' ? (systemDark ? 'dark' : 'light') : themeChoice
  const [balanceReload, setBalanceReload] = useState<'none' | 'loading' | 'done'>('none')
  const balanceAccount = balanceReload === 'loading' ? loadingBalanceAccount : balanceReload === 'done' ? sidebarAccount : scenario.account ?? sidebarAccount
  const account = { ...balanceAccount, unreadCount: messages.filter(({ unread }) => unread).length }
  const selection = selections[providerId]

  useEffect(() => {
    if (balanceReload !== 'loading') return
    const timer = window.setTimeout(() => setBalanceReload('done'), 900)
    return () => window.clearTimeout(timer)
  }, [balanceReload])

  useEffect(() => {
    const firstToast = start.toast ?? scenario.toast
    if (firstToast) showToast(firstToast)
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
  }, [scenario, start, showToast])

  if (scenario.crash) return <CrashPreview crash={scenario.crash} theme={theme} platform={platform} windowActions={host} onOpen={(name) => onOpen({ scenario: name, theme: themeChoice })} />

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
    desktopControl: 'off',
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
    onDesktopControl: notYet,
    onInspiration: notYet,
    onVoiceDownload: () => setVoice({ status: 'downloading', percent: 40 }),
    onVoiceCancelDownload: () => setVoice({ status: 'needs-download', sizeLabel: '241 MB' }),
    onVoiceStart: () => setVoice({ status: 'listening', elapsedSeconds: 0 }),
    onVoiceFinish: () => setVoice({ status: 'ready' }),
    onMicrophoneSettings: () => setVoice({ status: 'ready' }),
    onCompact: notYet,
  }
  const closeDialog = () => setDialog(undefined)
  const pageLabel = searchEntries.find(({ id }) => id === activeId)?.label ?? ''
  const openFromSearch = (id: string) => {
    closeDialog()
    goTo(id, 'sidebar')
  }
  const goBack = () => setTrail(leavePage)
  const highlightId = findPreviewPage(activeId)?.highlightId ?? activeId

<<<<<<< HEAD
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
    back: { label: describePage(pageBehind(trail)), shortcut: platform === 'macos' ? '⌘[' : 'Alt ←', onBack: goBack },
    close: () => setOverId(undefined),
=======
  if (scenario.page === 'login') {
    const loginHandlers = createPreviewLoginHandlers({
      site: scenario.login?.site,
      codeLoginEnabled: scenario.login?.codeLoginEnabled,
    })
    /** 登录成功先让小鸟高兴一下，再进首页，提示条跟着过去。 */
    async function enter(answer: LoginActionResult | Promise<LoginActionResult> = {}): Promise<LoginActionResult> {
      const result = await answer
      if (result.ok) window.setTimeout(() => onOpen({ scenario: '', theme: themeChoice, toast: { text: result.toast ?? '欢迎回来' } }), 900)
      return result
    }
    return (
      <SignedOutShell
        platform={platform}
        theme={theme}
        windowActions={host}
        toast={toast}
        onToastDismiss={dismissToast}
      >
        <LoginPage
          {...scenario.login}
          platform={platform}
          dark={theme === 'dark'}
          legalDocuments={previewLegalDocuments}
          {...loginHandlers}
          onSubmit={(payload) => enter(loginHandlers.onSubmit?.(payload))}
          onVerifyCode={(code, purpose) => enter(loginHandlers.onVerifyCode?.(code, purpose))}
          onSelectSavedAccount={(accountId) => enter(loginHandlers.onSelectSavedAccount?.(accountId))}
          onSkipSetPassword={() => enter(loginHandlers.onSkipSetPassword?.())}
          onContactSupport={() => showToast({ text: '已打开帮助与客服' })}
          onOpenWebsite={() => showToast({ text: '已在浏览器中打开' })}
          onNotify={(message) => showToast({ text: message })}
        />
      </SignedOutShell>
    )
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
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
<<<<<<< HEAD
      insideApp={sidebarApps.some(({ id }) => id === highlightId)}
      onBack={activeId === 'home' ? undefined : goBack}
      overHero={!pageFailed && activeId === 'home'}
=======
      overHero={!page.failed && pageTitle === undefined}
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
      windowActions={host}
      accountRef={accountRef}
      messagesRef={messagesRef}
      toast={toast}
      onToastDismiss={dismissToast}
      sidebar={{
        openFeatures,
        entries: sidebarEntries,
        apps: sidebarApps,
        account,
<<<<<<< HEAD
        activeId: pageFailed ? '' : highlightId,
        counts: scenario.counts,
=======
        activeId: page.failed ? '' : activeId,
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
        notice: scenario.notice,
        openPanel: panel,
        onNavigate: (id) => goTo(id, 'sidebar'),
        onBrand: () => goTo('home', 'sidebar'),
        onSearch: () => setDialog('search'),
        onRecharge: () => goTo('recharge'),
        onReloadBalance: () => setBalanceReload('loading'),
        onOpenAccount: () => setPanel('account'),
        onOpenMessages: () => setPanel('messages'),
        onNoticeAction: notYet,
      }}
    >
<<<<<<< HEAD
      {pageFailed ? <PageError onReload={() => setPageFailed(false)} onHome={() => setPageFailed(false)} onSupport={notYet} /> : activeId !== 'home' ? <Fragment key={activeId}>{drawPage(activeId) ?? <UnfinishedPage title={pageLabel} onHome={() => goTo('home')} />}</Fragment> : <HomePage
=======
      <PageBoundary
        key={page.visit}
        onFail={() => setPage((current) => markPageFailed(current, page.visit))}
        failure={<PageError onReload={() => setActiveId(activeId)} onHome={() => setActiveId('home')} onSupport={notYet} />}
      >
      {scenario.pageFailed && page.visit === 0 ? <BrokenPage /> : pageTitle !== undefined ? <UnfinishedPage title={pageTitle} onHome={() => setActiveId('home')} /> : <HomePage
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
        openFeatures={openFeatures}
        dark={theme === 'dark'}
        now={now}
        hero={hero}
        sceneOverride={theme === 'dark' && scenario.theme !== 'dark' ? { ...scenario.scene, time: 'night' } : scenario.scene}
        cities={heroCities}
        quickStart={quickStartItems.slice(0, 6)}
        recentWorks={recentWorks}
        composer={composer}
        onHeroChange={(change) => setHero((current) => ({ ...current, ...change }))}
        onHeroUpload={(file) => setHero((current) => ({ ...current, choice: 'custom', customUrl: URL.createObjectURL(file) }))}
        onQuickStart={(item) => setText(item.prompt)}
        onOpenWork={notYet}
        onMoreIdeas={notYet}
        onAllWorks={notYet}
      />}
<<<<<<< HEAD
      {overId !== undefined && (settingsSection
        ? <SettingsDialog section={settingsSection} openFeatures={openFeatures} account={account} onOpen={goTo} onInvite={notYet} onClose={context.close}><Fragment key={overId}>{drawPage(overId)}</Fragment></SettingsDialog>
        : <Fragment key={overId}>{drawPage(overId)}</Fragment>)}
=======
      </PageBoundary>
>>>>>>> feat(panels): add the page shown when the whole interface cannot load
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
            rewardLabel="可用返利 ¥12.00"
            updateLabel="1.0.1 可更新"
            themeChoice={themeChoice}
            onThemeChange={setThemeChoice}
            onOpen={closePanel}
            onSwitchAccount={closePanel}
            onSignOut={() => onOpen({ scenario: '登录6_退出后', theme: themeChoice })}
          />
        </Popover>
      )}
      {panel === 'messages' && (
        <Popover anchor={messagesRef} width={372} label="消息" fromSidebar={popoverSide} onClose={closePanel}>
          <MessagesPanel messages={messages} onOpen={closePanel} onReadAll={() => setMessages((current) => current.map((message) => ({ ...message, unread: false })))} onShowAll={closePanel} />
        </Popover>
      )}
    </AppShell>
  )
}
