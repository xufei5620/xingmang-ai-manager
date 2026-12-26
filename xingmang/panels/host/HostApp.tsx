import { Fragment, useEffect, useMemo, useState } from 'react'
import { AppShell } from '../app/AppShell'
import { isPageOpen, type SidebarPageId } from '../app/features'
import { sidebarApps } from '../app/navigation'
import type { WindowActions } from '../app/WindowControls'
import { HomePage } from '../pages/home/HomePage'
import type { HeroPreferences } from '../pages/home/types'
import { useToast } from '../ui/Toast'
import { readXingmangUiBridge, type XingmangUiBridgeApi } from './bridge'
import {
  applyBalanceSnapshot,
  createInitialHostState,
  defaultHostHeroCities,
  defaultHostHeroPreferences,
  defaultHostSidebarEntries,
  defaultHostVoiceState,
  mountHostSession,
  type HostUiState,
} from './host-state'
import { readyHostPages, type HostPage } from './pages/define'
import { resolveOpenFeatures } from './pages/open-features'
import * as shippedPages from './pages/registry'
import { useSidebarApps } from './use-sidebar-apps'

export interface HostAppProps {
  readonly bridge?: XingmangUiBridgeApi | null
  readonly initialState?: HostUiState
  /** 只给用例换成示例页面、直接打开某一页。 */
  readonly pages?: readonly HostPage[]
  readonly initialReadyDomains?: readonly string[]
  readonly initialPageId?: SidebarPageId
}

function doNothing() {}

export function HostApp(props: HostAppProps) {
  const [hostState, setHostState] = useState<HostUiState>(() => (
    props.initialState ?? createInitialHostState(typeof window === 'undefined' ? '' : window.location.search)
  ))
  const [activeId, setActiveId] = useState<SidebarPageId>(props.initialPageId ?? 'home')
  const [text, setText] = useState('')
  const [hero, setHero] = useState<HeroPreferences>(defaultHostHeroPreferences)
  const [now] = useState(() => new Date())
  const { toast, show: showToast, dismiss: dismissToast } = useToast()

  const [readyDomains, setReadyDomains] = useState<readonly string[]>(props.initialReadyDomains ?? [])

  const activeBridge = props.bridge === undefined ? readXingmangUiBridge() : props.bridge
  const pages = readyHostPages(props.pages ?? Object.values<HostPage>(shippedPages), readyDomains)
  const openFeatures = resolveOpenFeatures(pages)
  const activePage = pages.find(({ id }) => id === activeId)
  const domains = useMemo(
    () => activeBridge?.domains.forSession(hostState.sessionRevision),
    [activeBridge, hostState.sessionRevision],
  )

  const appCenterReady = readyDomains.includes('appCenter')
  const pinnedApps = useSidebarApps({
    appCenter: appCenterReady && hostState.authenticated ? domains?.appCenter : undefined,
    userId: hostState.accountUserId,
    activeId: activePage?.id ?? 'home',
  })
  const hasOpenApp = sidebarApps.some(({ id }) => isPageOpen(id, openFeatures))
  const pageEntries = pages.flatMap(({ id, entry }) => {
    // 应用只排在“我的应用”那一段，不在上面的页面里再出现一次。
    if (!entry || (appCenterReady && sidebarApps.some((app) => app.id === id))) return []
    // 一个应用都没开放时，应用中心点进去是空的，先不给入口。
    if (id === 'apps' && !hasOpenApp) return []
    return [{ id, ...entry }]
  })

  useEffect(() => {
    if (!activeBridge) return
    return mountHostSession(activeBridge, { updateState: setHostState })
  }, [activeBridge])

  useEffect(() => {
    if (!activeBridge) return undefined
    let current = true
    void activeBridge.domains.list()
      .then((result) => { if (current && result.ok) setReadyDomains(result.data) })
      .catch(() => undefined)
    return () => { current = false }
  }, [activeBridge])

  const windowActions: WindowActions = {
    minimize() {
      if (!activeBridge) return
      void activeBridge.window.minimize().catch(() => undefined)
    },
    toggleMaximize() {
      if (!activeBridge) return
      void activeBridge.window.toggleMaximize()
        .then((result) => {
          if (result.ok) {
            setHostState((current) => ({ ...current, maximized: result.data.maximized }))
          }
        })
        .catch(() => undefined)
    },
    close() {
      if (!activeBridge) return
      void activeBridge.window.close().catch(() => undefined)
    },
  }

  function showPendingFeatureNotice(): void {
    showToast({ text: '该功能正在接入中' })
  }

  function handleReloadBalance(): void {
    if (!activeBridge) {
      showPendingFeatureNotice()
      return
    }
    setHostState((current) => ({ ...current, balanceLoading: true }))
    void activeBridge.billing.getBalance()
      .then((result) => {
        if (result.ok) {
          setHostState((current) => applyBalanceSnapshot(current, result.data))
        } else {
          setHostState((current) => ({ ...current, balanceLoading: false }))
          showToast({ text: result.error.customerMessage })
        }
      })
      .catch(() => {
        setHostState((current) => ({ ...current, balanceLoading: false }))
      })
  }

  function handleNavigate(id: SidebarPageId): void {
    if (id === 'home' || pages.some((page) => page.id === id)) {
      setActiveId(id)
      return
    }
    showPendingFeatureNotice()
  }

  return (
    <AppShell
      platform={hostState.platform}
      theme={hostState.theme}
      overHero={!activePage}
      insideApp={activePage?.insideApp}
      windowActions={windowActions}
      maximized={hostState.maximized}
      toast={toast}
      onToastDismiss={dismissToast}
      sidebar={{
        entries: [...defaultHostSidebarEntries, ...pageEntries],
        apps: appCenterReady ? pinnedApps : [],
        openFeatures,
        account: {
          name: hostState.accountName,
          balance: hostState.balance,
          balanceLoading: hostState.balanceLoading,
          unreadCount: 0,
        },
        activeId: activePage?.id ?? 'home',
        onNavigate: handleNavigate,
        onBrand: () => setActiveId('home'),
        onSearch: showPendingFeatureNotice,
        onRecharge: () => handleNavigate('recharge'),
        onReloadBalance: handleReloadBalance,
        onOpenAccount: showPendingFeatureNotice,
        onOpenMessages: () => handleNavigate('messages'),
      }}
    >
      {activePage && domains ? (
        // 换了人整页重来，上一个人的内容不留在屏幕上；同一个人续期不重来。
        <Fragment key={`${activePage.id}:${hostState.accountUserId ?? 'signed-out'}`}>
          {activePage.render({
            domains,
            signedIn: hostState.authenticated,
            dark: hostState.theme === 'dark',
            platform: hostState.platform,
            openFeatures,
            showToast,
            navigate: handleNavigate,
          })}
        </Fragment>
      ) : <HomePage
        openFeatures={openFeatures}
        dark={hostState.theme === 'dark'}
        now={now}
        hero={hero}
        cities={defaultHostHeroCities}
        quickStart={[]}
        recentWorks={[]}
        composer={{
          text,
          providers: hostState.providers,
          providerId: hostState.providerId,
          selection: hostState.selection,
          attachments: [],
          folders: [],
          folderId: null,
          skills: [],
          chosenSkillIds: [],
          desktopControl: 'off',
          teamworkEnabled: false,
          voice: defaultHostVoiceState,
          onTextChange: setText,
          onProviderChange: (id) => setHostState((current) => ({ ...current, providerId: id })),
          onSelectionChange: (change) => setHostState((current) => ({
            ...current,
            selection: { ...current.selection, ...change },
          })),
          onSend: showPendingFeatureNotice,
          onUpload: showPendingFeatureNotice,
          onRemoveAttachment: doNothing,
          onTeamworkChange: doNothing,
          onFolderChange: doNothing,
          onBrowseFolder: showPendingFeatureNotice,
          onSkillToggle: doNothing,
          onDesktopControl: showPendingFeatureNotice,
          onInspiration: showPendingFeatureNotice,
          onVoiceDownload: showPendingFeatureNotice,
          onVoiceCancelDownload: doNothing,
          onVoiceStart: showPendingFeatureNotice,
          onVoiceFinish: doNothing,
          onMicrophoneSettings: showPendingFeatureNotice,
          onCompact: showPendingFeatureNotice,
        }}
        onHeroChange={(change) => setHero((current) => ({ ...current, ...change }))}
        onHeroUpload={showPendingFeatureNotice}
        onQuickStart={doNothing}
        onOpenWork={doNothing}
        onMoreIdeas={showPendingFeatureNotice}
        onAllWorks={doNothing}
      />}
    </AppShell>
  )
}
