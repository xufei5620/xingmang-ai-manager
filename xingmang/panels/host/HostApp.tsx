import { useEffect, useState } from 'react'
import { AppShell } from '../app/AppShell'
import type { OpenFeatures } from '../app/features'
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

export interface HostAppProps {
  readonly bridge?: XingmangUiBridgeApi | null
  readonly initialState?: HostUiState
}

/** 第一批开放的入口。名单里没有的不显示。 */
const firstBatchFeatures: OpenFeatures = new Set(['history', 'recharge'])

function doNothing() {}

export function HostApp(props: HostAppProps) {
  const [hostState, setHostState] = useState<HostUiState>(() => (
    props.initialState ?? createInitialHostState(typeof window === 'undefined' ? '' : window.location.search)
  ))
  const [activeId, setActiveId] = useState('home')
  const [text, setText] = useState('')
  const [hero, setHero] = useState<HeroPreferences>(defaultHostHeroPreferences)
  const [now] = useState(() => new Date())
  const { toast, show: showToast, dismiss: dismissToast } = useToast()

  const activeBridge = props.bridge === undefined ? readXingmangUiBridge() : props.bridge

  useEffect(() => {
    if (!activeBridge) return
    return mountHostSession(activeBridge, { updateState: setHostState })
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

  function handleNavigate(id: string): void {
    if (id === 'home') {
      setActiveId('home')
      return
    }
    showPendingFeatureNotice()
  }

  return (
    <AppShell
      platform={hostState.platform}
      theme={hostState.theme}
      overHero
      windowActions={windowActions}
      maximized={hostState.maximized}
      toast={toast}
      onToastDismiss={dismissToast}
      sidebar={{
        entries: defaultHostSidebarEntries,
        apps: [],
        openFeatures: firstBatchFeatures,
        account: {
          name: hostState.accountName,
          balance: hostState.balance,
          balanceLoading: hostState.balanceLoading,
          unreadCount: 0,
        },
        activeId,
        onNavigate: handleNavigate,
        onBrand: () => setActiveId('home'),
        onSearch: showPendingFeatureNotice,
        onRecharge: showPendingFeatureNotice,
        onReloadBalance: handleReloadBalance,
        onOpenAccount: showPendingFeatureNotice,
        onOpenMessages: showPendingFeatureNotice,
      }}
    >
      <HomePage
        openFeatures={firstBatchFeatures}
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
      />
    </AppShell>
  )
}
