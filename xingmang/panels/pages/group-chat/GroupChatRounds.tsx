import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { GroupChatMemberState, GroupChatMemberView, GroupChatRoundView, GroupChatView } from '../../../core/group-chat-contract'
import { Button, IconButton } from '../../ui/controls'
import { PendingTag } from '../../ui/marks'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { UserBubble } from '../conversation/Bubbles'
import { describeUnfinished, isBusy, logoOf, needsRoundRead } from './group-chat-state'
import type { GroupChatPageProps } from './types'

interface GroupChatRoundsProps {
  group: GroupChatView
  /** 上面盖着全屏预览。 */
  covered: boolean
  answersOf: GroupChatPageProps['answersOf']
  onCopy(text: string): void
  onStop(providerId: string): void
  onResume(providerId: string): void
  onShowRequest(providerId: string): void
}

/** 问下一句以前没做完的，写明停在哪，不能看着像答完了。 */
function describeEnd(end: GroupChatMemberState | null): string | undefined {
  if (end === null || end === 'ready') return undefined
  return end === 'stopped' ? '已停止' : end === 'interrupted' ? '已中断' : '生成失败'
}

function AnswerText({ text, onCopy }: { text: string | null | undefined; onCopy(text: string): void }) {
  if (text === undefined) return <span className="group-chat-unfinished">正在读取回复</span>
  if (text === null) return <span className="group-chat-unfinished">未读取到回复</span>
  if (text === '') return <span className="group-chat-unfinished">没有文字回复</span>
  const [lead, ...rest] = text.split('\n\n')
  return (
    <div className="group-chat-answer-row">
      <div className="group-chat-answer-text"><p>{lead}</p>{rest.length > 0 && <span>{rest.join('\n\n')}</span>}</div>
      <IconButton icon="copy" iconSize={17} label="复制" onClick={() => onCopy(text)} />
    </div>
  )
}

function Answer({ member, latest, children }: { member: GroupChatMemberView; latest?: boolean; children: ReactNode }) {
  const logo = logoOf(member.providerId)
  return (
    <div className="group-chat-answer" data-provider={member.providerId} data-latest={latest || undefined}>
      {logo && <ProviderBadge name={logo} />}
      <div className="xm-spacer"><b>{member.displayName}</b>{children}</div>
    </div>
  )
}

/** 以前那一轮的，只能看和复制。 */
function EarlierAnswer({ member, latest, end, text, onCopy }: { member: GroupChatMemberView; latest?: boolean; end: GroupChatMemberState | null; text: string | null | undefined; onCopy(text: string): void }) {
  const unfinished = describeEnd(end)
  return (
    <Answer member={member} latest={latest}>
      <AnswerText text={text} onCopy={onCopy} />
      {unfinished && <span className="group-chat-unfinished">{unfinished}</span>}
    </Answer>
  )
}

function describeProgress({ state, activity, preparePercent }: GroupChatMemberView): string {
  if (state === 'stopping') return '正在停止'
  if (state === 'preparing') return `准备文件中${preparePercent > 0 ? ` ${preparePercent}%` : ''}`
  if (state === 'awaiting') return '等待确认'
  return activity ?? '思考中'
}

function LatestAnswer({ member, onCopy, onStop, onResume, onShowRequest }: { member: GroupChatMemberView; onCopy(text: string): void; onStop(): void; onResume(): void; onShowRequest(): void }) {
  const unfinished = describeUnfinished(member)
  const { answer, state, displayName } = member
  const busy = isBusy(member) && !unfinished
  return (
    <Answer member={member} latest>
      {(answer || (!busy && !unfinished)) && <AnswerText text={answer} onCopy={onCopy} />}
      {busy && (
        <div className="group-chat-answer-row">
          {state === 'awaiting' && member.pendingRequest
            ? <button type="button" className="group-chat-pending" title="查看请求" aria-label={`查看 ${displayName} 的请求`} onClick={onShowRequest}><PendingTag>等待确认</PendingTag></button>
            : <span className="group-chat-thinking" role="status">{describeProgress(member)}</span>}
          {state !== 'stopping' && <IconButton icon="square" iconSize={14} label={`停止 ${displayName}`} title="停止" onClick={onStop} />}
        </div>
      )}
      {unfinished && (
        <div className="group-chat-answer-row">
          <span className="group-chat-unfinished">{unfinished.title}{unfinished.detail && `，${unfinished.detail}`}</span>
          <Button small onClick={member.stopUnconfirmed ? onStop : onResume}>{unfinished.actionLabel}</Button>
        </div>
      )}
    </Answer>
  )
}

/** 从第一句到最近一句，每一轮的问和答都在，往上翻就能看到。 */
export function GroupChatRounds({ group, covered, answersOf, onCopy, onStop, onResume, onShowRequest }: GroupChatRoundsProps) {
  const { groupId, rounds, members } = group
  const view = useRef<HTMLDivElement>(null)
  const latest = useRef<HTMLDivElement>(null)
  const byId = new Map(members.map((member) => [member.providerId, member]))

  // 只在打开或新问了一句时定位。旧回复分批读回来时让浏览器保持阅读位置。
  useLayoutEffect(() => {
    const [element, last] = [view.current, latest.current]
    if (element && last && rounds.length > 1) element.scrollTop += last.getBoundingClientRect().top - element.getBoundingClientRect().top - 14
  }, [rounds.length])

  function drawRound(round: GroupChatRoundView) {
    const earlier = round.members.filter(({ providerId }) => {
      const member = byId.get(providerId)
      return member && needsRoundRead(group, member, round.number)
    })
    const texts = earlier.length > 0 ? answersOf(groupId, round.number) : undefined
    const failed = earlier.some(({ providerId }) => texts?.[providerId] === null)
    return (
      <div key={round.number} ref={round.number === rounds.length ? latest : undefined} className="group-chat-round" role="group" aria-label={`第 ${round.number} 轮`}>
        <UserBubble text={round.text} attachments={round.attachments.map(({ name, kind }, index) => ({ key: `${index}`, icon: kind === 'image' ? 'image' : 'paperclip', name }))} />
        {round.members.map(({ providerId, end }) => {
          const member = byId.get(providerId)
          if (!member) return null
          if (needsRoundRead(group, member, round.number)) return <EarlierAnswer key={providerId} member={member} latest={member.round === round.number} end={end} text={texts?.[providerId]} onCopy={onCopy} />
          return <LatestAnswer key={providerId} member={member} onCopy={onCopy} onStop={() => onStop(providerId)} onResume={() => onResume(providerId)} onShowRequest={() => onShowRequest(providerId)} />
        })}
        {failed && <div><Button small aria-label={`重新读取第 ${round.number} 轮回复`} onClick={() => answersOf(groupId, round.number, true)}>重新读取</Button></div>}
      </div>
    )
  }

  return (
    <div className="group-chat-answers" inert={covered}>
      <ScrollArea viewRef={view}>{rounds.map(drawRound)}</ScrollArea>
    </div>
  )
}
