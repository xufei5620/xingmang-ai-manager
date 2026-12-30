import { useState, useSyncExternalStore } from 'react'
import type { TeamworkListItem } from '../../../../core/teamwork-contract'
import type { OpenFeatures } from '../../../app/features'
import { PageHeader } from '../../../app/PageHeader'
import { Composer } from '../../../pages/home/Composer'
import '../../../pages/home/home.css'
import { formatUpdatedAt } from '../../../pages/history/history-list'
import type { BackTarget } from '../../../ui/BackButton'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { ScrollArea } from '../../../ui/ScrollArea'
import type { ChatSession, ChatSessionState } from '../../chat/chat-session'
import { unfinishedComposerProps } from '../../chat/composer-props'
import { describeMissing, missingChoiceHint } from '../../chat/draft-extras'
import { describeMissingProvider, emptyChoice, toSelection } from '../../chat/provider-options'
import { noFilesHint } from './TeamworkComposer'
import { teamworkChoice, type TeamworkStartDraftKeeper } from './start-draft'
import { useTeamworkCreation, type TeamworkStarter } from './start-teamwork'
import { useTeamworkCoordinator } from './teamwork-list'
import './teamwork-start.css'

export interface TeamworkEntrance {
  readonly items: ReadonlyArray<TeamworkListItem>
  readonly starter?: TeamworkStarter
  /** 这一页自己的输入框，跟首页各是各的。 */
  readonly draft: TeamworkStartDraftKeeper
  /** 用输入框里写的开一组，回它的编号；没开成是 undefined，原因已经告诉客户了。 */
  start(coordinator: string): Promise<string | undefined>
  open(conversationId: string): void
}

export interface TeamworkStartProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly entrance: TeamworkEntrance
  readonly back: BackTarget
  onNotify(text: string): void
  /** 去安装 AI 的那一页。没开放时没有。 */
  onOpenAgents?(): void
}

/** 分工总是开着的，“切换 AI”里不用再放那个开关。 */
const noOptionalEntries: OpenFeatures = new Set()
const catalogBlocks: Readonly<Record<ChatSessionState['catalog'], string | undefined>> = {
  loading: '正在读取可用的 AI',
  failed: 'AI 列表读取失败',
  ready: undefined,
}
const shownItems = 5

function doNothing() {}

/** 字、文件夹、谁来列清单、用哪个型号，都只管这一页，不改首页写着的和首页的默认。 */
export function TeamworkStart({ chat, state, entrance, back, onNotify, onOpenAgents }: TeamworkStartProps) {
  const { catalog, providers, notices } = state
  const { draft } = entrance
  const { text, folder, missingFolder, coordinatorId, changes, reading } = useSyncExternalStore(draft.subscribe, draft.getState, draft.getState)
  const { providerId, recent } = useTeamworkCoordinator(chat, state, entrance.items, true, { id: coordinatorId })
  const { starting, recovery } = useTeamworkCreation(entrance.starter, 'teamwork', entrance.open)
  const [now] = useState(() => new Date())
  const provider = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  const missing = missingFolder === undefined ? undefined : describeMissing([{ kind: 'folder', name: missingFolder }])
  const blockedBy = starting ? '正在创建分工' : reading ? '正在读取上次没写完的' : catalogBlocks[catalog] ?? (missing ? missingChoiceHint : undefined)
  // 重开以后带回来的文件夹，菜单里也要看得到。
  const folders = folder && !state.folders.some(({ id }) => id === folder.folderId) ? [...state.folders, { id: folder.folderId, name: folder.name }] : state.folders

  async function browseFolder() {
    const picked = await chat.chooseFolder()
    if (picked) draft.selectFolder({ folderId: picked.folderId, name: picked.displayName })
  }

  return (
    <div className="page-surface teamwork-start">
      <PageHeader title="多 AI 分工" back={back} />
      <div className="teamwork-start-body" inert={reading}>
        <ScrollArea>
          <div className="teamwork-start-content">
            <h2>一项任务，由多个 AI 分头完成</h2>
            <p>由输入框里选的 AI 拆任务、列清单，确认后开始</p>
            <Composer
              {...unfinishedComposerProps}
              openFeatures={noOptionalEntries}
              teamworkEnabled
              text={text}
              missing={missing === undefined ? undefined : { text: missing, onDismiss: draft.dismissMissing }}
              attachments={[]}
              onRemoveAttachment={doNothing}
              onPasteFiles={() => onNotify(noFilesHint)}
              onDropFiles={() => onNotify(noFilesHint)}
              skills={[]}
              chosenSkillIds={[]}
              onSkillToggle={doNothing}
              providers={providers}
              providerId={providerId}
              selection={toSelection(provider, teamworkChoice(provider, state.choices[providerId], changes) ?? emptyChoice, null, notices[providerId])}
              folders={folders}
              folderId={folder?.folderId ?? null}
              sendBlockedBy={blockedBy}
              footer={(
                <>
                  {recovery && <div className="composer-notice">上次提交的分工<Button variant="quiet" small onClick={recovery.restore}>{recovery.label}</Button></div>}
                  {catalog === 'failed' && <div className="composer-notice"><Button variant="quiet" small onClick={() => void chat.reloadCatalog()}>重新读取</Button></div>}
                  {catalog === 'ready' && provider.installable && onOpenAgents && <div className="composer-notice"><Button variant="quiet" small onClick={onOpenAgents}>去安装</Button></div>}
                </>
              )}
              onTextChange={draft.setText}
              onProviderChange={draft.chooseCoordinator}
              onSelectionChange={(change) => draft.changeSelection(provider, change)}
              onSend={() => void entrance.start(providerId)}
              onFolderChange={(id) => {
                const next = folders.find((item) => item.id === id)
                draft.selectFolder(next ? { folderId: next.id, name: next.name } : null)
              }}
              onBrowseFolder={() => void browseFolder()}
            />
            {recent.length > 0 && (
              <section aria-labelledby="teamwork-start-recent">
                <h3 id="teamwork-start-recent">最近的任务</h3>
                <ul className="page-card">
                  {recent.slice(0, shownItems).map(({ conversationId, title, folderName, updatedAt }) => (
                    <li key={conversationId}>
                      <button type="button" onClick={() => entrance.open(conversationId)}>
                        <Icon name="workflow" size={18} />
                        <b className="xm-nowrap">{title}</b>
                        <span className="xm-nowrap">{folderName}</span>
                        <time dateTime={updatedAt}>{formatUpdatedAt(updatedAt, now)}</time>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
