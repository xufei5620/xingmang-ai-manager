import { useLayoutEffect, useState } from 'react'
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
import { toComposerAttachment, type ChatSession, type ChatSessionState } from '../../chat/chat-session'
import { unfinishedComposerProps } from '../../chat/composer-props'
import { describeMissing, missingChoiceHint } from '../../chat/draft-extras'
import { toComposerSkills } from '../../chat/skill-props'
import { describeMissingProvider, emptyChoice, toSelection } from '../../chat/provider-options'
import { useTeamworkCreation, type TeamworkStarter } from './start-teamwork'
import { useTeamworkCoordinator } from './teamwork-list'
import './teamwork-start.css'

export interface TeamworkEntrance {
  readonly items: ReadonlyArray<TeamworkListItem>
  readonly starter?: TeamworkStarter
  /** 用输入框里写的开一组，回它的编号；没开成是 undefined，原因已经告诉客户了。 */
  start(coordinator: string): Promise<string | undefined>
  open(conversationId: string): void
}

export interface TeamworkStartProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly entrance: TeamworkEntrance
  readonly back: BackTarget
  /** 去安装 AI 的那一页。没开放时没有。 */
  onOpenAgents?(): void
}

/** 分工总是开着的，“切换 AI”里不用再放那个开关；分工用不了技能，在首页选好的照样显示，好让客户移除。 */
const noOptionalEntries: OpenFeatures = new Set()
const catalogBlocks: Readonly<Record<ChatSessionState['catalog'], string | undefined>> = {
  loading: '正在读取可用的 AI',
  failed: 'AI 列表读取失败',
  ready: undefined,
}
const shownItems = 5

/** 字和文件夹与首页共用，谁来列清单单独选，不能改掉首页的默认 AI。 */
export function TeamworkStart({ chat, state, entrance, back, onOpenAgents }: TeamworkStartProps) {
  const { catalog, providers, choices, notices, homeText, homeAttachments, homeSkills, folders, folderId } = state
  const { providerId, choose, recent } = useTeamworkCoordinator(chat, state, entrance.items)
  const { starting, recovery } = useTeamworkCreation(entrance.starter, 'teamwork', entrance.open)
  const [now] = useState(() => new Date())
  useLayoutEffect(() => chat.leaveProject(), [chat])
  const provider = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  const missing = describeMissing(state.homeMissing)
  const blockedBy = starting ? '正在创建分工' : state.creating ? '正在新建对话' : catalogBlocks[catalog]
    ?? (missing ? missingChoiceHint : undefined)
    ?? (homeAttachments.length > 0 ? '多 AI 分工暂不支持附件' : homeSkills.length > 0 ? '多 AI 分工暂不支持使用技能' : undefined)

  return (
    <div className="page-surface teamwork-start">
      <PageHeader title="多 AI 分工" back={back} />
      <div className="teamwork-start-body">
        <ScrollArea>
          <div className="teamwork-start-content">
            <h2>一项任务，由多个 AI 分头完成</h2>
            <p>先列出任务清单，确认后开始</p>
            <Composer
              {...unfinishedComposerProps}
              openFeatures={noOptionalEntries}
              teamworkEnabled
              text={homeText}
              missing={missing === undefined ? undefined : { text: missing, onDismiss: () => chat.dismissMissing(null) }}
              attachments={homeAttachments.map(toComposerAttachment)}
              onRemoveAttachment={(attachmentId) => chat.removeAttachment(null, attachmentId)}
              skills={toComposerSkills({ provider, list: state.skillLists[providerId], chosen: homeSkills })}
              chosenSkillIds={homeSkills.map(({ id }) => id)}
              onSkillToggle={(id) => chat.toggleSkill(null, id)}
              providers={providers}
              providerId={providerId}
              selection={toSelection(provider, choices[providerId] ?? emptyChoice, null, notices[providerId])}
              folders={folders}
              folderId={folderId}
              sendBlockedBy={blockedBy}
              footer={(
                <>
                  {recovery && <div className="composer-notice">上次提交的分工<Button variant="quiet" small onClick={recovery.restore}>{recovery.label}</Button></div>}
                  {catalog === 'failed' && <div className="composer-notice"><Button variant="quiet" small onClick={() => void chat.reloadCatalog()}>重新读取</Button></div>}
                  {catalog === 'ready' && provider.installable && onOpenAgents && <div className="composer-notice"><Button variant="quiet" small onClick={onOpenAgents}>去安装</Button></div>}
                </>
              )}
              onTextChange={chat.setHomeText}
              onProviderChange={choose}
              onSelectionChange={(change) => {
                choose(providerId)
                chat.changeHomeSelection(change, providerId)
              }}
              onSend={() => void entrance.start(providerId)}
              onFolderChange={chat.selectFolder}
              onBrowseFolder={() => void chat.browseFolder()}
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
