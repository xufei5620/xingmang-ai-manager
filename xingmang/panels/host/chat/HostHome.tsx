import { useLayoutEffect, useRef, useState } from 'react'
import type { AgentToolId } from '../../../core/agents-contract'
import type { TeamworkListItem } from '../../../core/teamwork-contract'
import type { OpenFeatures } from '../../app/features'
import { HomePage } from '../../pages/home/HomePage'
import { quickStartItems } from '../../pages/home/quick-start-items'
import type { HeroPreferences } from '../../pages/home/types'
import { Button } from '../../ui/controls'
import { FirstRunBirds } from '../../pages/first-run/FirstRunBirds'
import { InstallBar } from '../../pages/first-run/InstallBar'
import { resolveBirdMood } from '../../pages/first-run/bird-motion'
import { countBirds } from '../../pages/first-run/install-copy'
import type { DesktopPlatform } from '../../app/types'
import { findAgentToolId } from '../pages/agents-view'
import { useTeamworkCreation, type TeamworkStarter } from '../pages/teamwork/start-teamwork'
import { useTeamworkCoordinator } from '../pages/teamwork/teamwork-list'
import { hasWaitingMessage, sendsWhenReady } from '../first-run/pending-control'
import { markUnfinishedInstall, pickHomeInstall, type FirstRunHome } from '../first-run/use-first-run'
import { useLatestRequest } from '../latest-request'
import { readHeroPicture } from '../picked-picture'
import { toComposerAttachment, type ChatSession, type ChatSessionState } from './chat-session'
import { modelReadStatus, unfinishedComposerProps } from './composer-props'
import { describeMissing, missingChoiceHint } from './draft-extras'
import { hasRestoredHomeDraft } from './draft-keeper'
import { buildQuickStart, type QuickStartChange } from './quick-start-undo'
import { buildSkillProps } from './skill-props'
import { useFreshSkills } from './use-fresh-skills'
import type { UnfinishedConversation } from './unfinished-conversation'
import { describeMissingProvider, emptyChoice, toSelection } from './provider-options'

export interface HostHomeProps {
  readonly chat: ChatSession
  readonly unfinished?: UnfinishedConversation
  readonly state: ChatSessionState
  /** 第一次打开的引导。没接通时是 null，首页照平常那样用。 */
  readonly firstRun: FirstRunHome | null
  readonly platform: DesktopPlatform
  readonly openFeatures: OpenFeatures
  /** 上次的登录还没连上：AI 名单读不了，说清原因，给「重试」。连上了就没有。 */
  readonly offline?: { readonly title: string; readonly retrying: boolean; onRetry(): void }
  /** 没接上时没有「多 AI 分工」开关。 */
  readonly teamworks?: readonly TeamworkListItem[]
  readonly startTeamwork?: (coordinator: string) => Promise<string | undefined>
  readonly teamworkStarter?: TeamworkStarter
  readonly dark: boolean
  readonly hero: HeroPreferences
  onHeroChange(change: Partial<HeroPreferences>): void
  /** 对话建好了就打开它，不等回答。 */
  onOpenConversation(id: string): void
  /** 去看装好之前就点了发送的那一条。 */
  onOpenPending(): void
  onOpenTeamwork(conversationId: string): void
  /** 去安装、配置 AI 的那一页。给了编号就停在那张卡片上。 */
  onOpenAgents(toolId?: AgentToolId): void
  onOpenSkills(): void
  onNotify(text: string): void
}

const maximumHeroBytes = 10 * 1024 * 1024

function doNothing() {}

export function HostHome({ chat, state, firstRun, platform, openFeatures, offline, teamworks, startTeamwork, teamworkStarter, dark, hero, onHeroChange, onOpenConversation, onOpenPending, onOpenTeamwork, onOpenAgents, onOpenSkills, onNotify, unfinished }: HostHomeProps) {
  const [now] = useState(() => new Date())
  useFreshSkills(chat, null)
  useLayoutEffect(() => chat.leaveProject(), [chat])
  const { catalog, choices, notices, homeText, homeAttachments, creating, folders, folderId } = state
  const [quickStart, setQuickStart] = useState<QuickStartChange>()
  const undoText = quickStart?.prompt === homeText ? quickStart.draft : undefined
  const undoNotice = useRef<HTMLDivElement>(null)
  // 小窗口里要向下滚才能选卡片，换好后让客户看得到填入的字和撤销按钮。
  useLayoutEffect(() => {
    undoNotice.current?.closest('.composer')?.scrollIntoView({ block: 'nearest' })
  }, [quickStart])
  const providers = firstRun ? state.providers.map((each) => markUnfinishedInstall(firstRun, each)) : state.providers
  const [teamworkEnabled, setTeamworkEnabled] = useState(() => teamworkStarter?.isHomeTeamworkEnabled() ?? false)
  const { providerId, choose } = useTeamworkCoordinator(chat, { providerId: state.providerId, providers, catalog }, teamworks, teamworkEnabled)
  const provider = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)

  const models = modelReadStatus(state, provider, chat)
  const queues = sendsWhenReady(firstRun?.snapshot ?? null, providerId)
  const defaultTool = firstRun?.snapshot.defaultTool
  const picked = firstRun ? pickHomeInstall(firstRun, provider) : undefined
  // 首次启动把同一句连接提示放在安装状态和默认工具里。重读只更新清单，两处旧提示一起收起，改用其他工具等提醒照留。
  const unreachable = picked?.view.status === 'unreachable'
  const install = unreachable && (models.block || !provider.unavailable) ? undefined : picked
  const staleNotice = unreachable && !provider.unavailable && defaultTool?.notice === firstRun?.snapshot.installState.customerMessage
  const defaultNotice = defaultTool?.effectiveProviderId === providerId && !staleNotice ? defaultTool.notice ?? undefined : undefined
  // 选着的这一家正在「AI 智能体」那边装：底边那一条说着进度，这里就不能再说它没安装。
  const installingElsewhere = install?.providerId !== undefined && (install.view.status === 'installing' || install.view.status === 'queued')
  const pending = firstRun?.snapshot.pendingSend
  const pendingSetup = pending?.phase === 'paused-on-install-failed' && pending.draft?.providerId === providerId && defaultTool?.effectiveProviderId === providerId
    ? firstRun?.control.readAddition().trim() ? 'review' : 'send'
    : undefined
  const [queueing, setQueueing] = useState(false)

  const { starting: startingTeamwork, recovery } = useTeamworkCreation(teamworkStarter, 'home', onOpenTeamwork)
  const visit = useLatestRequest()

  const attachmentBlock = teamworkEnabled ? '多 AI 分工暂不支持附件'
    : queues || provider.installable || installingElsewhere ? `${provider.name} 就绪后才能发送附件` : undefined

  const missing = describeMissing(state.homeMissing)
  const { block: skillBlock, ...skillProps } = buildSkillProps({
    chat, state, provider, conversationId: null, onOpenAgents: () => onOpenAgents(), onOpenSkills,
    // 菜单不关，换好以后直接就能选。
    switchTo: { label: (name) => `换用 ${name}`, onSelect: (id) => { chat.selectProvider(id); void chat.loadSkills(id) } },
  })
  const busy = creating || queueing || startingTeamwork
  const blockedBy = startingTeamwork ? '正在创建分工' : offline?.title ?? (busy ? '正在新建对话' : models.block) ?? (missing ? missingChoiceHint : undefined)
    ?? (homeAttachments.length > 0 ? attachmentBlock : undefined)
    ?? (teamworkEnabled && state.homeSkills.length > 0 ? '多 AI 分工暂不支持使用技能' : skillBlock)

  function changeText(text: string) {
    setQuickStart(undefined)
    chat.setHomeText(text)
  }

  function undoQuickStart() {
    // 草稿也可能由主程序读回。只改仍是这次填入的那句话，附件和文件夹继续用原来的选择。
    if (undoText !== undefined && chat.getState().homeText === homeText) changeText(undoText)
  }

  async function send() {
    if (missing || startingTeamwork) return
    if (startTeamwork && teamworkEnabled) return startTeamwork(providerId)
    if (queues && firstRun) {
      setQueueing(true)
      await firstRun.control.send()
      setQueueing(false)
      return
    }
    const stillHere = visit.capture()
    const id = await chat.sendFromHome()
    if (id !== undefined && stillHere()) onOpenConversation(id)
  }

  return (
    <HomePage
      openFeatures={openFeatures}
      dark={dark}
      now={now}
      hero={hero}
      cities={[]}
      unfinished={unfinished && {
        title: unfinished.title,
        onOpen: () => onOpenConversation(unfinished.conversationId),
        onDismiss: unfinished.dismiss,
      }}
      composerPerch={!unfinished && install && <FirstRunBirds layout="home" count={countBirds(install.view)} mood={resolveBirdMood(install.view)} />}
      quickStart={quickStartItems}
      recentWorks={[]}
      composer={{
        ...unfinishedComposerProps,
        ...skillProps,
        teamworkEnabled,
        onTeamworkChange: (enabled) => {
          teamworkStarter?.setHomeTeamwork(enabled)
          setTeamworkEnabled(enabled)
        },
        text: homeText,
        missing: missing === undefined ? undefined : { text: missing, onDismiss: () => chat.dismissMissing(null) },
        attachments: homeAttachments.map(toComposerAttachment),
        // 未安装的工具不一定已经开始排队，粘贴和拖放也要说明为什么加不了。
        ...(attachmentBlock === undefined && state.acceptsAttachments
          ? { onUpload: () => void chat.addAttachments(null, 'dialog'), onPasteFiles: () => void chat.addAttachments(null, 'paste'), onDropFiles: (dropped) => void chat.addAttachments(null, dropped) }
          : attachmentBlock === undefined ? {} : { onPasteFiles: () => onNotify(attachmentBlock), onDropFiles: () => onNotify(attachmentBlock) }),
        onRemoveAttachment: (attachmentId) => chat.removeAttachment(null, attachmentId),
        providers,
        providerId,
        selection: toSelection(provider, choices[providerId] ?? emptyChoice, null, notices[providerId] ?? defaultNotice),
        folders,
        folderId,
        // 正在「AI 智能体」那边装：底边写着装到哪了，这一句留给发送按钮的提示。
        sendBlockedBy: blockedBy ?? (installingElsewhere ? `${provider.name} 装好后可以发送` : undefined),
        onReloadModels: offline || busy ? undefined : models.reload,
        installShownBelow: blockedBy === undefined && install !== undefined && provider.installable === true,
        // 分工要主 AI 现在就能用，不排到装好以后。
        sendsWhenReady: queues && !teamworkEnabled,
        footer: (
          <>
            {hasRestoredHomeDraft(state) && !teamworkEnabled && undoText === undefined && (
              <div className="composer-notice" role="status">
                这次将按普通对话发送。{startTeamwork && openFeatures.has('teamwork') && '如需分工，请在 AI 菜单打开「多 AI 分工」。'}
              </div>
            )}
            {undoText !== undefined && (
              <div className="composer-notice" role="status" ref={undoNotice}>
                已替换输入框里的文字
                <Button variant="quiet" small disabled={busy} onClick={undoQuickStart}>撤销</Button>
              </div>
            )}
            {recovery && <div className="composer-notice">上次提交的分工<Button variant="quiet" small onClick={() => { recovery.restore(); setTeamworkEnabled(teamworkStarter?.isHomeTeamworkEnabled() ?? false) }}>{recovery.label}</Button></div>}
            {offline && <div className="composer-notice"><Button variant="quiet" small disabled={offline.retrying} onClick={offline.onRetry}>{offline.retrying ? '正在重试' : '重试'}</Button></div>}
            {hasWaitingMessage(pending) && <div className="composer-notice">{pending?.phase === 'dispatch-failed' ? '有一条消息未发送' : '有一条消息等待发送'}<Button variant="quiet" small onClick={onOpenPending}>查看</Button></div>}
            {firstRun && install && <InstallBar target={install.target} view={install.view} platform={platform} pendingSetup={pendingSetup} actions={{
              ...firstRun.actions,
              onTopup: firstRun.actions.onTopup && (() => firstRun.actions.onTopup?.(provider.id)),
              onInstall: () => install.view.status === 'failed' && install.view.onAgentsPage ? onOpenAgents(findAgentToolId(provider.id)) : firstRun.control.install(install.providerId),
            }} />}
          </>
        ),
        onTextChange: changeText,
        // 没装成的只是先看一眼，不记成默认。
        onProviderChange: (id) => teamworkEnabled ? choose(id) : chat.selectProvider(id, providers.find((each) => each.id === id)?.installable),
        onSelectionChange: (change) => {
          if (teamworkEnabled) choose(providerId)
          chat.changeHomeSelection(change, providerId)
        },
        onSend: () => void send(),
        onFolderChange: chat.selectFolder,
        onBrowseFolder: () => void chat.browseFolder(),
        onOpenFolder: (id) => void chat.openFolder(id),
      }}
      onHeroChange={onHeroChange}
      onHeroUpload={(file) => {
        void readHeroPicture(file, maximumHeroBytes).then((picture) => 'problem' in picture ? onNotify(picture.problem) : onHeroChange({ choice: 'custom', customUrl: picture.url }))
      }}
      onQuickStart={({ prompt }) => {
        const text = chat.getState().homeText
        if (text === prompt) return
        setQuickStart(buildQuickStart(text, prompt, quickStart))
        chat.setHomeText(prompt)
      }}
      onOpenWork={doNothing}
      onMoreIdeas={doNothing}
      onAllWorks={doNothing}
    />
  )
}
