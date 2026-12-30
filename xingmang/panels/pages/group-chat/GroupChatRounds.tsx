import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { GroupChatMemberState, GroupChatMemberView, GroupChatRoundView, GroupChatView } from '../../../core/group-chat-contract'
import { Button, IconButton, SettlingButton } from '../../ui/controls'
import { PendingTag } from '../../ui/marks'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { useSubmitOnceSettled } from '../../ui/use-submit-once'
import { UserBubble } from '../conversation/Bubbles'
import { describeUnfinished, isBusy, logoOf, needsRoundRead, noticeSettleMs } from './group-chat-state'
import type { GroupChatPageProps } from './types'

export interface ReadingPosition {
  rounds: number
  number: number
  offset: number
  height: number
}

/** 重读前面几轮时高度会变。记住屏幕上第一轮和它离上沿的距离，不依赖前面的高度。 */
function readingPosition(view: HTMLDivElement): ReadingPosition | undefined {
  const rows = view.querySelectorAll('.group-chat-round')
  const top = view.getBoundingClientRect().top
  let first = 0
  let last = rows.length - 1
  while (first < last) {
    const middle = Math.floor((first + last) / 2)
    if (rows[middle].getBoundingClientRect().bottom <= top) first = middle + 1
    else last = middle
  }
  const row = rows[first]?.getBoundingClientRect()
  return row && { rounds: rows.length, number: first + 1, offset: row.top - top, height: row.height }
}

interface GroupChatRoundsProps {
  group: GroupChatView
  /** 上面盖着全屏预览。 */
  covered: boolean
  positions: RefObject<Map<string, ReadingPosition>>
  answersOf: GroupChatPageProps['answersOf']
  onCopy(text: string): void
  onStop(providerId: string): void
  onResume(providerId: string): void
  onRecharge?(): void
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

function describeProgress({ state, activity, preparePercent }: GroupChatMemberView): string {
  if (state === 'stopping') return '正在停止'
  if (state === 'preparing') return `准备文件中${preparePercent > 0 ? ` ${preparePercent}%` : ''}`
  if (state === 'awaiting') return '等待确认'
  return activity ?? '思考中'
}

/** 这一家没被追问过，即使文字是从旧轮补读的，也仍能在原处继续。 */
function LatestStatus({ member, onStop, onResume, onRecharge, onShowRequest }: { member: GroupChatMemberView; onStop(): void; onResume(): void; onRecharge?(): void; onShowRequest(): void }) {
  const unfinished = describeUnfinished(member)
  const { state, displayName } = member
  const busy = isBusy(member) && !unfinished
  const resume = useSubmitOnceSettled(unfinished?.actionLabel ?? 'stop', noticeSettleMs)
  return (
    <>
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
          {unfinished.canRecharge && onRecharge && <Button small variant="primary" onClick={onRecharge}>充值</Button>}
          {member.stopUnconfirmed
            ? <Button small onClick={onStop}>{unfinished.actionLabel}</Button>
            : <SettlingButton small guard={resume} onSubmit={onResume}>{unfinished.actionLabel}</SettlingButton>}
        </div>
      )}
    </>
  )
}

/** 从第一句到最近一句，每一轮的问和答都在，往上翻就能看到。 */
export function GroupChatRounds({ group, covered, positions, answersOf, onCopy, onStop, onResume, onRecharge, onShowRequest }: GroupChatRoundsProps) {
  const { groupId, rounds, members } = group
  const view = useRef<HTMLDivElement>(null)
  const target = useRef<HTMLDivElement>(null)
  const [saved] = useState(() => positions.current.get(groupId))
  const returning = saved?.rounds === rounds.length ? saved : undefined
  const byId = new Map(members.map((member) => [member.providerId, member]))

  // 只在打开或新问了一句时定位。无论是切到成品还是切到别的群，都在内容卸载前记住阅读位置。
  useLayoutEffect(() => {
    const [element, row] = [view.current, target.current]
    if (!element) return
    if (row && (returning || rounds.length > 1)) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - (returning?.offset ?? 14)
    return () => {
      const position = readingPosition(element)
      if (position) positions.current.set(groupId, position)
    }
  }, [groupId, positions, returning, rounds.length])

  function drawRound(round: GroupChatRoundView) {
    const earlier = round.members.filter(({ providerId }) => {
      const member = byId.get(providerId)
      return member && needsRoundRead(group, member, round.number)
    })
    const texts = earlier.length > 0 ? answersOf(groupId, round.number) : undefined
    const failed = earlier.some(({ providerId }) => texts?.[providerId] === null)
    // 只给正在重读的那一轮占位，否则长回复还没回来时，浏览器会把滚动距离截短。
    const reserve = returning?.number === round.number && earlier.length > 0 && !texts
    return (
      <div key={round.number} ref={round.number === (returning?.number ?? rounds.length) ? target : undefined} className="group-chat-round" style={reserve ? { minHeight: returning.height } : undefined} role="group" aria-label={`第 ${round.number} 轮`}>
        <UserBubble text={round.text} attachments={round.attachments.map(({ name, kind }, index) => ({ key: `${index}`, icon: kind === 'image' ? 'image' : 'paperclip', name }))} />
        {round.members.map(({ providerId, end }) => {
          const member = byId.get(providerId)
          if (!member) return null
          const latest = member.round === round.number
          const read = needsRoundRead(group, member, round.number)
          const unfinished = latest ? undefined : describeEnd(end)
          return (
            <Answer key={providerId} member={member} latest={latest}>
              {(read || member.answer || member.state === 'ready') && <AnswerText text={read ? texts?.[providerId] : member.answer} onCopy={onCopy} />}
              {unfinished && <span className="group-chat-unfinished">{unfinished}</span>}
              {latest && <LatestStatus member={member} onStop={() => onStop(providerId)} onResume={() => onResume(providerId)} onRecharge={onRecharge} onShowRequest={() => onShowRequest(providerId)} />}
            </Answer>
          )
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
