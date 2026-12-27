import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { GroupChatMemberState, GroupChatMemberView, GroupChatRoundView, GroupChatView } from '../../../core/group-chat-contract'
import { Button, IconButton } from '../../ui/controls'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { UserBubble } from '../conversation/Bubbles'
import { describeUnfinished, isBusy, logoOf } from './group-chat-state'
import type { GroupChatRoundTexts } from './types'

interface GroupChatRoundsProps {
  group: GroupChatView
  /** 上面盖着全屏预览。 */
  covered: boolean
  answersOf(groupId: string, round: number): GroupChatRoundTexts | undefined
  onCopy(text: string): void
  onStop(providerId: string): void
  onResume(providerId: string): void
}

/** 问下一句以前没做完的，写明停在哪，不能看着像答完了。 */
function describeEnd(end: GroupChatMemberState | null): string | undefined {
  if (end === null || end === 'ready') return undefined
  return end === 'stopped' ? '已停止' : end === 'interrupted' ? '已中断' : '生成失败'
}

function AnswerText({ text, onCopy }: { text: string; onCopy(text: string): void }) {
  const [lead, ...rest] = text.split('\n\n')
  return (
    <div className="group-chat-answer-row">
      <div className="group-chat-answer-text"><p>{lead}</p>{rest.length > 0 && <span>{rest.join('\n\n')}</span>}</div>
      <IconButton icon="copy" iconSize={17} label="复制" onClick={() => onCopy(text)} />
    </div>
  )
}

function Answer({ member, children }: { member: GroupChatMemberView; children: ReactNode }) {
  const logo = logoOf(member.providerId)
  return (
    <div className="group-chat-answer" data-provider={member.providerId}>
      {logo && <ProviderBadge name={logo} />}
      <div className="xm-spacer"><b>{member.displayName}</b>{children}</div>
    </div>
  )
}

/** 以前那一轮的，只能看和复制。 */
function EarlierAnswer({ member, end, text, onCopy }: { member: GroupChatMemberView; end: GroupChatMemberState | null; text: string | null | undefined; onCopy(text: string): void }) {
  const unfinished = describeEnd(end)
  return (
    <Answer member={member}>
      {text ? <AnswerText text={text} onCopy={onCopy} /> : !unfinished && <span className="group-chat-unfinished">{text === undefined ? '正在读取回复' : '未读取到回复'}</span>}
      {unfinished && <span className="group-chat-unfinished">{unfinished}</span>}
    </Answer>
  )
}

function LatestAnswer({ member, onCopy, onStop, onResume }: { member: GroupChatMemberView; onCopy(text: string): void; onStop(): void; onResume(): void }) {
  const unfinished = describeUnfinished(member)
  const { answer } = member
  return (
    <Answer member={member}>
      {isBusy(member) && !member.stopUnconfirmed
        ? <span className="group-chat-thinking" role="status">{member.state === 'stopping' ? '正在停止' : member.activity ?? '思考中'}</span>
        : unfinished
          ? (
            <>
              {answer && <AnswerText text={answer} onCopy={onCopy} />}
              <div className="group-chat-answer-row"><span className="group-chat-unfinished">{unfinished.title}{unfinished.detail && `，${unfinished.detail}`}</span><Button small onClick={member.stopUnconfirmed ? onStop : onResume}>{unfinished.actionLabel}</Button></div>
            </>
          )
          : answer === null ? <span className="group-chat-unfinished">未读取到回复</span> : <AnswerText text={answer} onCopy={onCopy} />}
    </Answer>
  )
}

/** 从第一句到最近一句，每一轮的问和答都在，往上翻就能看到。 */
export function GroupChatRounds({ group, covered, answersOf, onCopy, onStop, onResume }: GroupChatRoundsProps) {
  const { groupId, rounds, members } = group
  const view = useRef<HTMLDivElement>(null)
  const latest = useRef<HTMLDivElement>(null)
  const earlier = new Map(rounds
    .filter((round) => round.members.some(({ providerId }) => members.some((member) => member.providerId === providerId && member.round !== round.number)))
    .map(({ number }) => [number, answersOf(groupId, number)]))
  const loaded = [...earlier.values()].every((texts) => texts !== undefined)

  // 停在最近问的那一句。前几轮的回复读回来会把它往下推，读完再对一次。
  useLayoutEffect(() => {
    const [element, last] = [view.current, latest.current]
    if (element && last && rounds.length > 1) element.scrollTop += last.getBoundingClientRect().top - element.getBoundingClientRect().top - 14
  }, [rounds.length, loaded])

  function drawAnswer(round: GroupChatRoundView, providerId: string, end: GroupChatMemberState | null) {
    const member = members.find((item) => item.providerId === providerId)
    if (!member) return null
    if (member.round === round.number) return <LatestAnswer key={providerId} member={member} onCopy={onCopy} onStop={() => onStop(providerId)} onResume={() => onResume(providerId)} />
    return <EarlierAnswer key={providerId} member={member} end={end} text={earlier.get(round.number)?.[providerId]} onCopy={onCopy} />
  }

  return (
    <div className="group-chat-answers" inert={covered}>
      <ScrollArea viewRef={view}>
        {rounds.map((round) => (
          <div key={round.number} ref={round.number === rounds.length ? latest : undefined} className="group-chat-round" role="group" aria-label={`第 ${round.number} 轮`}>
            <UserBubble text={round.text} attachments={round.attachments.map(({ name, kind }, index) => ({ key: `${index}`, icon: kind === 'image' ? 'image' : 'paperclip', name }))} />
            {round.members.map(({ providerId, end }) => drawAnswer(round, providerId, end))}
          </div>
        ))}
      </ScrollArea>
    </div>
  )
}
