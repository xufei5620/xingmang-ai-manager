import type { ChatQuestionItem, ChatQuestionPromptRequest } from '../../../core/chat-contract'
import type { CompanionAiFamily, CompanionDraft, CompanionOverview, CompanionSummary } from '../../../core/companion-contract'
import type { UiDomainError } from '../../../core/common'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, SettlingButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { questionDraftId, useDiscardQuestionDraft } from '../shared/question-drafts'
import { UpdateDraftDialog, useLeaveGuard, useUpdateEditor } from '../shared/unsaved-text'
import { ActionButton, usePending } from './ActionButton'
import { BirdTile, Notice } from './BotParts'
import { BotScene, type PerchedBird } from './BotScene'
import { formatRunTime, limits, maxBirdsOnBranch, resolvePose, resolveTone } from './bot-state'
import type { ActionResult, BotsActions, MailBot, RequestDraft, SuggestedKind } from './types'

export const suggestedBots: Readonly<Record<SuggestedKind, { readonly name: string; readonly description: string; readonly action: string }>> = {
  mail: { name: '邮件助手', description: '每天早上汇总待回复和即将到期的邮件', action: '连接邮箱' },
  news: { name: '每日资讯', description: '按关注主题精选资讯，附原文链接', action: '设置关注主题' },
  tidy: { name: '文件整理', description: '生成整理方案，你确认后再移动文件', action: '选择文件夹' },
}

const examples = ['每天 21:30 汇总销售表', '每天生成 10 道口算题', '每月 1 日汇总支出']

interface DescribeBoxProps {
  initialRequest?: string
  failedRequest?: string
  requestDraft?: RequestDraft
  replacing?: { original: string; onBack(): void }
  voiceButton?: ReactNode
  describing?: boolean
  /** 上一次没生成成时，客户换的那一家。 */
  ai?: CompanionAiFamily
  actions: BotsActions
}

type RequestStatus =
  | { kind: 'reading' | 'editing' | 'saved' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'failed'; reason: string; writing: ReturnType<RequestDraft['save']> }

function requestFailure({ code, customerMessage }: UiDomainError): string {
  switch (code) {
    case 'UNAUTHENTICATED': return '请先登录，再重试。'
    case 'ACCOUNT_SWITCHED': return '账号已切换，请确认当前账号后重试。'
    case 'SECURE_STORAGE_UNAVAILABLE': return '系统安全存储不可用，请恢复后重试。'
    default: return customerMessage || '请稍后重试。'
  }
}

/** 与主程序 bot-input.ts 的 cleanLine 一致。生成配置用整理后的一行，输入框保留原来的写法。 */
function sameRequest(text: string, returned: string): boolean {
  const line = (value: string) => value.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
  return line(text) === line(returned)
}

/** 用一句话说清让 Bot 做什么。 */
export function DescribeBox({ initialRequest, failedRequest, voiceButton, actions, requestDraft, describing, replacing, ai }: DescribeBoxProps) {
  // 旧失败回执里的字可能已被清空。只有没接主程序的预览用它代替实际保存的描述。
  const [returned] = useState(initialRequest ?? (requestDraft ? undefined : failedRequest))
  // 重新描述时保留整张工牌。原话只用来填空，不覆盖上次改到一半的描述。
  const [fallback] = useState(replacing?.original)
  const [request, setRequest] = useState(returned ?? fallback ?? '')
  const [status, setStatus] = useState<RequestStatus>({ kind: requestDraft ? 'reading' : 'editing' })
  const [readAttempt, setReadAttempt] = useState(0)
  const latestWrite = useRef<Promise<boolean> | null>(null)
  const cancelSubmit = useRef<(() => void) | null>(null)
  useLayoutEffect(() => () => { cancelSubmit.current?.() }, [])
  const input = useRef<HTMLInputElement>(null)
  const [pending, run] = usePending()
  const empty = request.trim() === ''
  const busy = pending || status.kind === 'reading'
  const leave = useLeaveGuard()
  const confirm = useSubmitOnceShown({ replaces: !!replacing, submitting: busy })
  useEffect(() => {
    if (!requestDraft) return
    let current = true
    async function restore(drafts: RequestDraft) {
      const previous = drafts.pending
      if (previous) {
        const reply = await previous.done
        if (!current) return
        if (!reply.ok && returned === undefined) {
          setRequest(previous.text)
          setStatus({ kind: 'failed', reason: requestFailure(reply.error), writing: previous.done })
          return
        }
        drafts.handled(previous.done)
      }
      const reply = await drafts.read()
      if (!current) return
      if (!reply.ok) {
        setStatus({ kind: 'unreadable', reason: requestFailure(reply.error) })
      } else if (returned !== undefined && (reply.data === null || !sameRequest(reply.data, returned))) {
        setRequest(returned)
        void save(drafts, returned)
      } else {
        setRequest(reply.data ?? fallback ?? '')
        setStatus({ kind: 'saved' })
      }
    }
    void restore(requestDraft)
    return () => {
      current = false
      latestWrite.current = null
    }
  }, [requestDraft, returned, fallback, readAttempt])

  function save(drafts: RequestDraft, text: string): Promise<boolean> {
    setStatus({ kind: 'editing' })
    const writing = drafts.save(text)
    const saved = writing.then((reply): boolean => {
      if (latestWrite.current !== saved) return false
      latestWrite.current = null
      setStatus(reply.ok ? { kind: 'saved' } : { kind: 'failed', reason: requestFailure(reply.error), writing })
      return reply.ok
    })
    latestWrite.current = saved
    return saved
  }

  function change(text: string) {
    if (describing) actions.onEditRequest?.()
    setRequest(text)
    if (!requestDraft || (status.kind === 'unreadable' && text.trim() === '' && returned === undefined)) return
    void save(requestDraft, text)
  }

  // 已经在写的不能承诺「不保存」。确定失败了再问，清空没成功也要问。
  const unsaved = status.kind === 'failed' || (status.kind === 'unreadable' && returned !== undefined) || (!requestDraft && !empty && request !== returned)
  const askBeforeLeaving = unsaved && (request === returned || !examples.includes(request))
  const editor = useUpdateEditor(request === '' ? '清空 Bot 描述的操作' : 'Bot 的描述', askBeforeLeaving)
  useEffect(() => {
    if (status.kind !== 'failed' || !requestDraft) return
    if (!askBeforeLeaving) return requestDraft.handled(status.writing)
    // 切换账号的菜单可能已经打开。失败提示在页面上时，菜单仍要等客户决定。
    return requestDraft.showFailure(status.writing)
  }, [askBeforeLeaving, requestDraft, status])

  function submit() {
    if (!busy && !empty && !describing) run(async () => {
      // 续期时最后一笔可能根本没到 Bot 服务。只补存输入框里的原文，不重发生成请求。
      if (requestDraft && status.kind !== 'saved') {
        const writing = latestWrite.current ?? save(requestDraft, request)
        // 切页仍然保存原文，但不能等到客户已经离开才开始生成。
        cancelSubmit.current = () => {
          cancelSubmit.current = null
          actions.onNotify({ text: '已取消生成配置，未发送请求。' })
        }
        const saved = await writing
        if (!cancelSubmit.current) return
        cancelSubmit.current = null
        if (!saved) return
      }
      await actions.onDescribe(request.trim(), ai)
    })
  }

  const feedback = (
    <>
      {describing && <p role="status">正在生成配置，请稍候。</p>}
      {status.kind === 'unreadable' && (
        <p role="status">上次的描述没有读出来。{status.reason} <Button disabled={busy} onClick={() => {
          setStatus({ kind: 'reading' })
          setReadAttempt((attempt) => attempt + 1)
        }}>重新读取</Button></p>
      )}
      {status.kind === 'failed' && (
        <p role="status">
          {request === '' ? '旧的任务描述没有清除，下次打开时可能还会出现。' : '任务描述没有保存。'}{status.reason}{' '}
          <Button disabled={busy} onClick={() => change(request)}>{request === '' ? '重试清除' : '重试保存'}</Button>
        </p>
      )}
    </>
  )
  // 更新前只恢复描述本身，回车也不能触发生成配置。原来的重新描述框留在更新层后面。
  const updateEditor = editor && (
    <UpdateDraftDialog editor={editor} label="Bot 的描述">
      <div className="bots-describe">
        <input data-autofocus className="bots-grow" autoComplete="off" aria-label="描述 Bot 的任务" maxLength={limits.maxRequestLength} value={request} readOnly={busy || status.kind === 'unreadable'} onChange={(event) => change(event.target.value)} />
      </div>
      {feedback}
      {status.kind === 'saved' && <p role="status">{request ? '描述已保存' : '描述已清除'}</p>}
    </UpdateDraftDialog>
  )
  if (replacing) {
    const back = () => leave(replacing.onBack)
    const unreadable = status.kind === 'unreadable'
    return (
      <SettingsSubdialog
        label="重新描述"
        width={560}
        top={170}
        onClose={pending ? undefined : back}
        footer={<>
          <Button variant="quiet" disabled={pending} onClick={back}>返回原配置</Button>
          <span className="xm-spacer" />
          <SettlingButton variant="primary" disabled={empty || busy || describing || unreadable} guard={confirm} onSubmit={submit}>重新生成</SettlingButton>
        </>}
      >
        <h2>重新描述</h2>
        <p className="settings-lead">重新生成会替换当前配置，原来的名称、时间、文件选择和网站设置将无法恢复。本次生成可能产生费用。</p>
        <div className="bots-describe">
          <input data-autofocus className="bots-grow" autoComplete="off" aria-label="描述 Bot 的任务" maxLength={limits.maxRequestLength} value={request} readOnly={busy || unreadable} onChange={(event) => change(event.target.value)} />
        </div>
        {feedback}
        {updateEditor}
      </SettingsSubdialog>
    )
  }
  return (
    <>
      <form className="bots-describe" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <input ref={input} className="bots-grow" autoComplete="off" maxLength={limits.maxRequestLength} aria-label="描述 Bot 的任务" placeholder="描述 Bot 的任务，例如：每天 21:30 汇总销售表" value={request} readOnly={busy} onChange={(event) => change(event.target.value)} />
        {voiceButton}
        <button type="submit" className="bots-send" title="生成配置" aria-label="生成配置" disabled={empty || busy || describing}><Icon name="arrow-up" size={20} /></button>
      </form>
      {feedback}
      {updateEditor}
      {request === '' && <div className="bots-examples">
        {examples.map((example) => <button key={example} type="button" className="bots-chip" disabled={busy || status.kind === 'unreadable'} onClick={() => {
          // 只填进输入框，客户看过、点了生成才用 AI。
          change(example)
          input.current?.focus()
        }}>{example}</button>)}
      </div>}
    </>
  )
}

export function SuggestedBots({ kinds, onAdd }: { kinds: ReadonlyArray<SuggestedKind>; onAdd(kind: SuggestedKind): ActionResult }) {
  const [pending, run] = usePending()
  return (
    <div className="bots-suggested">
      {kinds.map((kind) => (
        <button key={kind} type="button" className="bots-card" disabled={pending} onClick={() => run(() => onAdd(kind))}>
          <BirdTile avatar={kind} pose="rest" size={48} />
          <span className="bots-grow"><b>{suggestedBots[kind].name}</b><span>{suggestedBots[kind].description}</span></span>
        </button>
      ))}
    </div>
  )
}

export const presetKinds: ReadonlyArray<SuggestedKind> = ['mail', 'news', 'tidy']

const draftLabels: Readonly<Record<CompanionDraft['phase'], string>> = {
  writing: '正在生成配置', configuring: '配置已生成，尚未启用', trying: '正在试运行', reviewing: '试运行已完成，等待确认', failed: '试运行没有完成',
}

/** 建到一半的那份。这时不再给输入框，再写一句会把它替换掉。 */
function UnfinishedBot({ draft, onOpen }: { draft: CompanionDraft; onOpen: () => void }) {
  return (
    <div className="bots-card bots-attention">
      <BirdTile avatar={draft.avatar} pose="rest" size={48} />
      <div className="bots-grow"><b title={draft.request}>{draft.phase === 'writing' ? draft.request : draft.name}</b><span>{draftLabels[draft.phase]}</span></div>
      <Button variant="primary" onClick={onOpen}>继续新建</Button>
    </div>
  )
}

interface BotWelcomeProps {
  kinds: ReadonlyArray<SuggestedKind>
  voiceButton?: ReactNode
  actions: BotsActions
  requestDraft?: RequestDraft
  describing?: boolean
  draft?: CompanionDraft
}

/** 一个 Bot 都没有时看到的：现成的几只已经站好了。 */
export function BotWelcome({ kinds, voiceButton, actions, requestDraft, describing, draft }: BotWelcomeProps) {
  const birds = kinds.map((kind): PerchedBird => ({ id: kind, avatar: kind, pose: 'rest', name: suggestedBots[kind].name, tone: 'quiet', statusLabel: suggestedBots[kind].action, onOpen: () => actions.onAddSuggested(kind) }))
  return (
    <ScrollArea>
      <div className="bots-welcome">
        <div className="bots-scene">
          <h1>让 Bot 自动完成日常任务</h1>
          <BotScene birds={birds} height={474} branchTop={352} birdScale={1.5} />
        </div>
        <div className="bots-presets">
          {kinds.map((kind) => (
            <div key={kind} className="bots-card">
              <b>{suggestedBots[kind].name}</b>
              <p>{suggestedBots[kind].description}</p>
              <ActionButton onAction={() => actions.onAddSuggested(kind)}>{suggestedBots[kind].action}</ActionButton>
            </div>
          ))}
        </div>
        <div className="bots-own">
          <p>自定义 Bot</p>
          {draft
            ? <UnfinishedBot draft={draft} onOpen={actions.onCreate} />
            : <DescribeBox voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} />}
        </div>
      </div>
    </ScrollArea>
  )
}

/** 点了一个，另外几个也先灰掉，同一题不会答两次。 */
function QuickAnswers({ companionId, request, question, actions }: { companionId: string; request: ChatQuestionPromptRequest; question: ChatQuestionItem; actions: BotsActions }) {
  const [pending, run] = usePending()
  const discardDraft = useDiscardQuestionDraft(questionDraftId('bot', companionId, request.conversationId, request.turnId, request.requestId))

  function answer(label: string): ActionResult {
    const sent = actions.onAnswer(companionId, request.requestId, { answers: { [question.id]: [label] } })
    return sent && sent.then((answered) => {
      if (answered) discardDraft()
      return answered
    })
  }

  return question.options.map(({ label }) => <Button key={label} disabled={pending} onClick={() => run(() => answer(label))}>{label}</Button>)
}

function AttentionButtons({ bot, actions }: { bot: CompanionSummary; actions: BotsActions }) {
  const { companionId, stopReason } = bot
  const open = () => actions.onOpenBot(companionId)
  if (bot.attentionKind === 'save-output') return <Button onClick={open}>查看表格</Button>
  if (stopReason === 'insufficient-balance') return <Button variant="primary" onClick={actions.onRecharge}>充值</Button>
  if (stopReason === 'ran-too-long' || stopReason === 'failed-repeatedly') {
    return <><Button onClick={open}>查看</Button><ActionButton variant="primary" onAction={() => actions.onContinue(companionId)}>继续</ActionButton></>
  }
  if (bot.quickQuestion?.questions[0]) return <QuickAnswers companionId={companionId} request={bot.quickQuestion} question={bot.quickQuestion.questions[0]} actions={actions} />
  if (bot.state === 'awaiting-confirmation') return <Button onClick={open}>查看方案</Button>
  if (bot.attentionKind === 'new-files' && bot.newFiles.length > 0) {
    return <><ActionButton onAction={() => actions.onDecideNewFiles(bot, 'ignore')}>忽略</ActionButton><ActionButton onAction={() => actions.onDecideNewFiles(bot, 'allow')}>允许</ActionButton></>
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
  const { companions, recentRuns, unreadable, newerVersion } = overview
  const warnings = [
    unreadable && `${unreadable} 份 Bot 存档无法读取，请检查磁盘和系统账号后重启星芒`,
    newerVersion && `${newerVersion} 份 Bot 存档来自更高版本，请更新星芒后再打开`,
  ].filter(Boolean)
  // 无法确认缺的是哪一个预设，先别把它当成从未添加过的 Bot 推荐。
  const suggestedKinds = warnings.length ? overview.suggestedKinds.filter((kind) => kind === 'mail') : overview.suggestedKinds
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
    ...(mail?.lastRun ? [{ key: 'mail', time: mail.lastRun.startedAt, label: formatRunTime({ startedAt: mail.lastRun.startedAt, scheduledFor: null }, now), name: mail.name, summary: mail.lastRun.summary, open: actions.onOpenMail }] : []),
  ].sort((first, second) => second.time.localeCompare(first.time))
  return (
    <ScrollArea>
      <div className="bots-overview">
        {warnings.length > 0 && (
          <div className="bots-archive-warning">
            <Notice tone="failed" icon="triangle-alert" title="部分 Bot 未能显示，原文件已保留" detail={`${warnings.join('。')}。`} />
          </div>
        )}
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
                    <div className="bots-grow"><b>{bot.name}</b><span title={bot.attentionKind === 'new-files' ? bot.newFiles.map(({ name }) => name).join('、') : undefined}>{bot.attentionText ?? bot.statusLabel}</span></div>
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
