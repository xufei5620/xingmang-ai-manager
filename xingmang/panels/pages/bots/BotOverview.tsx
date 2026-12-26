import type { CompanionOverview, CompanionSummary } from '../../../core/companion-contract'
import { useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { BirdTile } from './BotParts'
import { BotScene, type PerchedBird } from './BotScene'
import { formatRunTime, limits, maxBirdsOnBranch, resolvePose, resolveTone } from './bot-state'
import type { BotsActions, MailBot, SuggestedKind } from './types'

export const suggestedBots: Readonly<Record<SuggestedKind, { readonly name: string; readonly description: string; readonly action: string }>> = {
  mail: { name: '邮件助手', description: '每天早上汇总待回复和即将到期的邮件', action: '连接邮箱' },
  news: { name: '每日资讯', description: '按关注主题每日精选资讯，附原文链接', action: '设置关注主题' },
  tidy: { name: '文件整理', description: '自动整理文件夹，执行前先确认方案', action: '选择文件夹' },
}

const examples = ['每天 21:30 汇总销售表', '每天生成 10 道口算题', '每月 1 日汇总支出']

interface DescribeBoxProps {
  initialRequest?: string
  voiceButton?: ReactNode
  onDescribe(request: string): void
}

/** 用一句话说清让 Bot 做什么。 */
export function DescribeBox({ initialRequest = '', voiceButton, onDescribe }: DescribeBoxProps) {
  const [request, setRequest] = useState(initialRequest)
  const empty = request.trim() === ''
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!empty) onDescribe(request.trim())
  }
  return (
    <>
      <form className="bots-describe" onSubmit={submit}>
        <input className="bots-grow" autoComplete="off" maxLength={limits.maxRequestLength} aria-label="描述 Bot 的任务" placeholder="描述 Bot 的任务，例如：每天 21:30 汇总销售表" value={request} onChange={(event) => setRequest(event.target.value)} />
        {voiceButton}
        <button type="submit" className="bots-send" title="生成配置" aria-label="生成配置" disabled={empty}><Icon name="arrow-up" size={20} /></button>
      </form>
      <div className="bots-examples">
        {examples.map((example) => <button key={example} type="button" className="bots-chip" onClick={() => onDescribe(example)}>{example}</button>)}
      </div>
    </>
  )
}

export function SuggestedBots({ kinds, onAdd }: { kinds: ReadonlyArray<SuggestedKind>; onAdd(kind: SuggestedKind): void }) {
  return (
    <div className="bots-suggested">
      {kinds.map((kind) => (
        <button key={kind} type="button" className="bots-card" onClick={() => onAdd(kind)}>
          <BirdTile avatar={kind} pose="rest" size={48} />
          <span className="bots-grow"><b>{suggestedBots[kind].name}</b><span>{suggestedBots[kind].description}</span></span>
        </button>
      ))}
    </div>
  )
}

const presetKinds: ReadonlyArray<SuggestedKind> = ['mail', 'news', 'tidy']

/** 一个 Bot 都没有时看到的：三只现成的已经站好了。 */
export function BotWelcome({ voiceButton, actions }: { voiceButton?: ReactNode; actions: BotsActions }) {
  const birds = presetKinds.map((kind): PerchedBird => ({ id: kind, avatar: kind, pose: 'rest', name: suggestedBots[kind].name, tone: 'quiet', statusLabel: suggestedBots[kind].action, onOpen: () => actions.onAddSuggested(kind) }))
  return (
    <ScrollArea>
      <div className="bots-welcome">
        <div className="bots-scene">
          <h1>让 Bot 自动完成日常任务</h1>
          <BotScene birds={birds} height={474} branchTop={352} birdScale={1.5} />
        </div>
        <div className="bots-presets">
          {presetKinds.map((kind) => (
            <div key={kind} className="bots-card">
              <b>{suggestedBots[kind].name}</b>
              <p>{suggestedBots[kind].description}</p>
              <Button onClick={() => actions.onAddSuggested(kind)}>{suggestedBots[kind].action}</Button>
            </div>
          ))}
        </div>
        <div className="bots-own">
          <p>自定义 Bot</p>
          <DescribeBox voiceButton={voiceButton} onDescribe={actions.onDescribe} />
        </div>
      </div>
    </ScrollArea>
  )
}

function AttentionButtons({ bot, actions }: { bot: CompanionSummary; actions: BotsActions }) {
  const { companionId, stopReason } = bot
  const open = () => actions.onOpenBot(companionId)
  if (stopReason === 'insufficient-balance') return <Button variant="primary" onClick={actions.onRecharge}>充值</Button>
  if (stopReason === 'ran-too-long' || stopReason === 'failed-repeatedly') {
    return <><Button onClick={open}>查看</Button><Button variant="primary" onClick={() => actions.onContinue(companionId)}>继续</Button></>
  }
  const [question] = bot.quickQuestion?.questions ?? []
  if (question) {
    return question.options.map(({ label }) => (
      <Button key={label} onClick={() => actions.onAnswer(companionId, { answers: { [question.id]: [label] } })}>{label}</Button>
    ))
  }
  if (bot.state === 'awaiting-confirmation') return <Button onClick={open}>查看方案</Button>
  if (bot.state === 'idle' && bot.newFiles.length > 0) {
    return <><Button onClick={() => actions.onDecideNewFiles(companionId, 'ignore')}>忽略</Button><Button onClick={() => actions.onDecideNewFiles(companionId, 'allow')}>允许</Button></>
  }
  return <Button onClick={open}>{bot.state === 'awaiting-answer' ? '回答' : '查看'}</Button>
}

interface BotOverviewProps {
  overview: CompanionOverview
  mail: MailBot | null
  now: Date
  newCompanionId?: string
  actions: BotsActions
}

export function BotOverview({ overview, mail, now, newCompanionId, actions }: BotOverviewProps) {
  const { companions, recentRuns, suggestedKinds } = overview
  const waiting = companions.filter(({ needsCustomer }) => needsCustomer)
  const mailWaiting = mail !== null && mail.attentionText !== null
  const birds: ReadonlyArray<PerchedBird> = [
    ...(mail ? [{ id: 'mail', avatar: 'mail' as const, pose: resolvePose(mail.tone), name: mail.name, tone: mail.tone, statusLabel: mail.statusLabel, onOpen: actions.onOpenMail }] : []),
    ...companions.map((bot): PerchedBird => {
      const tone = resolveTone(bot)
      return { id: bot.companionId, avatar: bot.avatar, pose: resolvePose(tone), name: bot.name, tone, statusLabel: bot.statusLabel, isNew: bot.companionId === newCompanionId, onOpen: () => actions.onOpenBot(bot.companionId) }
    }),
  ].slice(0, maxBirdsOnBranch)
  const names = new Map(companions.map(({ companionId, name }) => [companionId, name]))
  const runs = [
    ...recentRuns.flatMap((run) => names.has(run.companionId) ? [{ key: run.runId, time: run.startedAt ?? run.scheduledFor ?? '', label: formatRunTime(run, now), name: names.get(run.companionId) ?? '', summary: run.summary, open: () => actions.onOpenBot(run.companionId) }] : []),
    ...(mail?.lastRun ? [{ key: 'mail', time: mail.lastRun.startedAt, label: formatRunTime({ runId: 'mail', companionId: 'mail', outcome: 'completed', scheduledFor: null, startedAt: mail.lastRun.startedAt, summary: '' }, now), name: mail.name, summary: mail.lastRun.summary, open: actions.onOpenMail }] : []),
  ].sort((first, second) => second.time.localeCompare(first.time))
  return (
    <ScrollArea>
      <div className="bots-overview">
        <div className="bots-scene">
          <Button variant="primary" className="bots-create" onClick={actions.onCreate}><Icon name="plus" size={17} />新建 Bot</Button>
          <BotScene birds={birds} height={366} branchTop={226} birdScale={birds.length > 5 ? .95 : 1.16} showNames />
        </div>
        <div className="bots-lists">
          {(waiting.length > 0 || mailWaiting) && (
            <section>
              <h2>待处理</h2>
              <div className="bots-card bots-rows">
                {mailWaiting && (
                  <div className="bots-attention">
                    <BirdTile avatar="mail" pose={resolvePose(mail.tone)} size={48} />
                    <div className="bots-grow"><b>{mail.name}</b><span>{mail.attentionText}</span></div>
                    <Button onClick={actions.onOpenMail}>打开</Button>
                  </div>
                )}
                {waiting.map((bot) => (
                  <div key={bot.companionId} className="bots-attention">
                    <BirdTile avatar={bot.avatar} pose={resolvePose(resolveTone(bot))} size={48} />
                    <div className="bots-grow"><b>{bot.name}</b><span title={bot.newFiles.map(({ name }) => name).join('、') || undefined}>{bot.attentionText ?? bot.statusLabel}</span></div>
                    <AttentionButtons bot={bot} actions={actions} />
                  </div>
                ))}
              </div>
            </section>
          )}
          <section>
            <h2>运行记录</h2>
            <div className="bots-card bots-rows">
              {runs.length === 0 && <p className="bots-empty">暂无记录</p>}
              {runs.map(({ key, label, name, summary, open }) => (
                <button key={key} type="button" className="bots-run" onClick={open}>
                  <span className="bots-run-time">{label}</span>
                  <span className="bots-grow"><b>{name}</b>{summary}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
        {suggestedKinds.length > 0 && <><h2 className="bots-heading spaced">推荐</h2><SuggestedBots kinds={suggestedKinds} onAdd={actions.onAddSuggested} /></>}
      </div>
    </ScrollArea>
  )
}
