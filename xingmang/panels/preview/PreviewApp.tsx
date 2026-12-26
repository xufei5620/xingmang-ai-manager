import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AccountMenu } from '../app/AccountMenu'
import { AnnouncementDialog } from '../app/AnnouncementDialog'
import { AppShell, narrowWindowQuery } from '../app/AppShell'
import { MessagesPanel } from '../app/MessagesPanel'
import { NewConversationDialog } from '../app/NewConversationDialog'
import { ReloginDialog } from '../app/ReloginDialog'
import { SearchDialog } from '../app/SearchDialog'
import { SignedOutShell } from '../app/SignedOutShell'
import type { DesktopPlatform, ThemeChoice } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import { composerFolders, composerProviders, composerSelections, composerSkills, heroCities, heroPreferences, quickStartItems, recentWorks } from '../fixtures/home'
import { createPreviewLoginHandlers, previewLegalDocuments } from '../fixtures/login'
import { announcement, loadingBalanceAccount, messages as sampleMessages, searchEntries, sidebarAccount, sidebarEntries } from '../fixtures/shell'
import { PageError } from '../pages/error/PageError'
import { Composer, type ComposerProps } from '../pages/home/Composer'
import { settleSelection } from '../pages/home/composer-state'
import { HomePage } from '../pages/home/HomePage'
import { LoginPage } from '../pages/login/LoginPage'
import type { ComposerAttachment, VoiceInputState } from '../pages/home/types'
import { Button } from '../ui/controls'
import { Popover } from '../ui/Popover'
import { useToast } from '../ui/Toast'
import { scenarios } from './scenarios'
import { useAppCenterPreview } from './use-app-center-preview'
import { useSupportPreview } from './use-support-preview'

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

/** 用示例数据把画面跑起来：给截图比对用，也给人点着看。不联网，不读任何真实数据。 */
export function PreviewApp() {
  const parameters = useMemo(() => new URLSearchParams(window.location.search), [])
  const scenario = scenarios[parameters.get('scenario') ?? ''] ?? {}
  const host = window.xingmangPreview ?? browserHost
  const requested = parameters.get('platform')
  const platform = requested === 'macos' || requested === 'linux' ? requested : host.platform

  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(scenario.theme ?? 'light')
  const [panel, setPanel] = useState(scenario.panel)
  const [activeId, setActiveId] = useState(scenario.startId ?? 'home')
  const [text, setText] = useState(scenario.text ?? '')
  const [attachments, setAttachments] = useState<ReadonlyArray<ComposerAttachment>>(scenario.attachments ?? [])
  const [providerId, setProviderId] = useState('deepseek')
  const [selections, setSelections] = useState(composerSelections)
  const [hero, setHero] = useState(heroPreferences)
  const [messages, setMessages] = useState(sampleMessages)
  const [now] = useState(() => new Date())
  const [dialog, setDialog] = useState(scenario.dialog)
  const [pageFailed, setPageFailed] = useState(scenario.pageFailed ?? false)
  const [loginError, setLoginError] = useState<string>()
  const [teamworkEnabled, setTeamworkEnabled] = useState(true)
  const [folderId, setFolderId] = useState(scenario.folderId ?? null)
  const [chosenSkillIds, setChosenSkillIds] = useState<ReadonlyArray<string>>([])
  const [voice, setVoice] = useState<VoiceInputState>(scenario.voice ?? { status: 'needs-download', sizeLabel: '241 MB' })
  const { toast, show: showToast, dismiss: dismissToast } = useToast()
  const notYet = () => showToast({ text: '这一步还没做' })
  const appCenter = useAppCenterPreview({ scenario: scenario.appCenter, onOpen: setActiveId, onNotify: showToast })
  const support = useSupportPreview({ scenario: scenario.support, activeId, onNavigate: setActiveId, onNotify: showToast })
  const finishedPage = activeId === 'apps' ? appCenter.page : support.page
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
    if (scenario.toast) showToast(scenario.toast)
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
  }, [scenario, showToast])

  const closePanel = () => setPanel(undefined)
  const popoverSide = narrow ? 'collapsed' as const : 'expanded' as const

  const composer: ComposerProps = {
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
    onSend: () => setText(''),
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
  const pageTitle = activeId === 'home' ? undefined : searchEntries.find(({ id }) => id === activeId)?.label ?? 'AI 智能体'
  const openFromSearch = (id: string) => {
    closeDialog()
    setActiveId(id)
  }

  if (scenario.page === 'login') {
    const loginHandlers = createPreviewLoginHandlers({
      site: scenario.login?.site,
      codeLoginEnabled: scenario.login?.codeLoginEnabled,
    })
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
          onContactSupport={() => showToast({ text: '已打开帮助与客服' })}
          onOpenWebsite={() => showToast({ text: '已在浏览器中打开' })}
          onNotify={(message) => showToast({ text: message })}
        />
      </SignedOutShell>
    )
  }

  return (
    <AppShell
      platform={platform}
      theme={theme}
      overHero={!pageFailed && (pageTitle === undefined || activeId === 'help')}
      windowActions={host}
      accountRef={accountRef}
      messagesRef={messagesRef}
      toast={toast}
      onToastDismiss={dismissToast}
      sidebar={{
        entries: sidebarEntries,
        apps: appCenter.apps,
        account,
        activeId: pageFailed ? '' : activeId,
        notice: scenario.notice,
        openPanel: panel,
        onNavigate: setActiveId,
        onBrand: () => setActiveId('home'),
        onSearch: () => setDialog('search'),
        onRecharge: notYet,
        onReloadBalance: () => setBalanceReload('loading'),
        onOpenAccount: () => setPanel('account'),
        onOpenMessages: () => setPanel('messages'),
        onNoticeAction: notYet,
      }}
    >
      {pageFailed ? <PageError onReload={() => setPageFailed(false)} onHome={() => setPageFailed(false)} onSupport={notYet} /> : finishedPage ? finishedPage : pageTitle !== undefined ? <UnfinishedPage title={pageTitle} onHome={() => setActiveId('home')} /> : <HomePage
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
      {support.dialog}
      {dialog === 'announcement' && <AnnouncementDialog announcement={announcement} onAccept={closeDialog} onClose={closeDialog} />}
      {dialog === 'search' && <SearchDialog entries={searchEntries} onOpen={openFromSearch} onClose={closeDialog} />}
      {dialog === 'new-conversation' && <NewConversationDialog composer={<Composer {...composer} />} suggestions={quickStartItems.slice(0, 4)} onSuggestion={(item) => setText(item.prompt)} onClose={closeDialog} />}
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
            account={account}
            showBalance={narrow}
            rewardLabel="可用返利 ¥12.00"
            updateLabel="1.0.1 可更新"
            themeChoice={themeChoice}
            onThemeChange={setThemeChoice}
            onOpen={closePanel}
            onSwitchAccount={closePanel}
            onSignOut={closePanel}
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
