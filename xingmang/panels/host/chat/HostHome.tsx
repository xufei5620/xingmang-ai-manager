import { useState } from 'react'
import type { OpenFeatures } from '../../app/features'
import { HomePage } from '../../pages/home/HomePage'
import { quickStartItems } from '../../pages/home/quick-start-items'
import type { HeroPreferences } from '../../pages/home/types'
import { Button } from '../../ui/controls'
import type { UiDomainApis } from '../bridge'
import { createTeamworkStarter } from '../pages/teamwork/start-teamwork'
import type { ChatSession, ChatSessionState } from './chat-session'
import { unfinishedComposerProps } from './composer-props'
import { describeMissingProvider, emptyChoice, toSelection } from './provider-options'

export interface HostHomeProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly openFeatures: OpenFeatures
  /** 没接上时没有「多 AI 分工」开关。 */
  readonly teamwork?: UiDomainApis['teamwork']
  readonly dark: boolean
  readonly hero: HeroPreferences
  onHeroChange(change: Partial<HeroPreferences>): void
  /** 对话建好了就打开它，不等回答。 */
  onOpenConversation(id: string): void
  onOpenTeamwork(conversationId: string): void
  onNotify(text: string): void
}

const blockedLabels: Readonly<Record<ChatSessionState['catalog'] | 'creating', string | undefined>> = {
  creating: '正在新建对话',
  loading: '正在读取可用的 AI',
  failed: 'AI 列表读取失败',
  ready: undefined,
}
const maximumHeroBytes = 10 * 1024 * 1024

function doNothing() {}

/** 页面的安全设置不放行 blob:，换成 data:。只在这次打开时有效，不存盘。 */
function readImage(file: File): Promise<string | undefined> {
  if (!file.type.startsWith('image/') || file.size > maximumHeroBytes) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined)
    reader.onerror = () => resolve(undefined)
    reader.readAsDataURL(file)
  })
}

export function HostHome({ chat, state, openFeatures, teamwork, dark, hero, onHeroChange, onOpenConversation, onOpenTeamwork, onNotify }: HostHomeProps) {
  const [now] = useState(() => new Date())
  const { catalog, providers, providerId, choices, notices, homeText, creating, folders, folderId } = state
  const provider = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)

  const [teamworkEnabled, setTeamworkEnabled] = useState(false)
  const [startingTeamwork, setStartingTeamwork] = useState(false)
  const [startTeamwork] = useState(() => createTeamworkStarter({ chat, notify: onNotify }))

  async function sendToTeam(api: UiDomainApis['teamwork']) {
    if (startingTeamwork) return
    setStartingTeamwork(true)
    const id = await startTeamwork(api)
    setStartingTeamwork(false)
    if (id !== undefined) onOpenTeamwork(id)
  }

  async function send() {
    if (teamwork && teamworkEnabled) return sendToTeam(teamwork)
    const id = await chat.sendFromHome()
    if (id !== undefined) onOpenConversation(id)
  }

  return (
    <HomePage
      openFeatures={openFeatures}
      dark={dark}
      now={now}
      hero={hero}
      cities={[]}
      quickStart={quickStartItems}
      recentWorks={[]}
      composer={{
        ...unfinishedComposerProps,
        teamworkEnabled,
        onTeamworkChange: setTeamworkEnabled,
        text: homeText,
        providers,
        providerId,
        selection: toSelection(provider, choices[providerId] ?? emptyChoice, null, notices[providerId]),
        folders,
        folderId,
        sendBlockedBy: blockedLabels[creating || startingTeamwork ? 'creating' : catalog],
        footer: catalog === 'failed' ? <div className="composer-notice"><Button variant="quiet" small onClick={() => void chat.reloadCatalog()}>重新读取</Button></div> : undefined,
        onTextChange: chat.setHomeText,
        onProviderChange: chat.selectProvider,
        onSelectionChange: chat.changeHomeSelection,
        onSend: () => void send(),
        onFolderChange: chat.selectFolder,
        onBrowseFolder: () => void chat.browseFolder(),
      }}
      onHeroChange={onHeroChange}
      onHeroUpload={(file) => {
        void readImage(file).then((customUrl) => customUrl === undefined ? onNotify('请选择 10 MB 以内的图片') : onHeroChange({ choice: 'custom', customUrl }))
      }}
      onQuickStart={(item) => chat.setHomeText(item.prompt)}
      onOpenWork={doNothing}
      onMoreIdeas={doNothing}
      onAllWorks={doNothing}
    />
  )
}
