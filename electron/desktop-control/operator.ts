import { randomUUID } from 'node:crypto'
import type {
  DesktopApp, DesktopControlActivity, DesktopOperationProgress, DesktopPauseReason, DesktopRequestAnswer, DesktopStopReason,
} from '../ui-bridge/core/desktop-control-contract'
import { DesktopToolInputError, parseDesktopToolInput, type DesktopProgressInput, type DesktopToolAction, type DesktopToolName } from './action-input'
import { AgentError, type AgentLoss, type AgentMode, type AgentProcess } from './agent-process'
import { customerCopy, describeBlocked, describeRecoverable, providerCopy, screenContentNotice } from './copy'
import { joinDialogText } from './dialog-words'
import type { OperationBarAction, OperationBarView } from './operation-bar'
import { describeDesktopKey } from './keys'
import { acceptsAnswer, evaluateOperationBudget, operationLimits, type OperationUsage } from './operation-limits'
import type { ProgramIdentity } from './program-identity'
import {
  agentPayloadLimits, type AgentCommand, type AgentConfirmation, type AgentControl, type AgentFailureCode, type AgentObservation, type AgentPayloadOf, type AgentPlace, type AgentRect,
  type AgentTarget, type AgentWindow,
} from './protocol'
import { classifyActionRisk, describeConfirmation, isOpaque, pickPressed, tellsPaymentStatus, type ActionRisk, type ConfirmedGesture, type RiskyAction, type TypedText } from './risky-actions'
import { describeAppList, describeScreen } from './screen-report'
import { displayWindowText } from './screen-text'
import { checkTarget, identifyWindow, inspectOperableWindow, type TargetAction, type TargetRules, type TargetVerdict } from './target-check'

/**
 * 操控会话：AI 要做的每一步都从这里过。全机同一时刻只有一条对话在用，一步做完才做下一步。
 *
 * 规矩只有一条：拿不准就不动。每一步都先看一眼、核一遍，要问的先问，问完再看一眼、再核一遍，
 * 然后才发给助手；助手自己还会再核。停是当场生效的：状态先变，之后一个动作也发不出去。
 */

/** 一轮对话。换了账号、这一轮结束以后，它名下的什么都做不了。 */
export interface DesktopTurn {
  readonly conversationId: string
  readonly turnId: string
  readonly providerName: string
  isCurrent(): boolean
}

export interface DesktopToolReply {
  readonly text: string
  readonly image?: { readonly mimeType: 'image/png' | 'image/jpeg', readonly data: string }
  /** 没做成。AI 据此知道别当成做完了。 */
  readonly failed?: true
}

export interface OperationBarHandle {
  show(view: OperationBarView): void
  close(): void
}

export interface OperatorTiming {
  readonly answerMs: number
  readonly pausedMs: number
  readonly settleMs: number
  /** 客户点完操作条，手停下来这么久才接着动。 */
  readonly quietMs: number
  /** 一直没停下来，最多等这么久；接着动的话马上又会暂停。 */
  readonly quietLimitMs: number
  /** 做完一步，等软件自己画完再看。 */
  readonly redrawMs: number
}

export interface OperatorParts {
  readonly rules: TargetRules
  readonly timing?: Partial<OperatorTiming>
  isOn(): boolean
  readPauseOnInput(): boolean
  /** 客户答应以后起的那一个才是 `operate`，别的都只能看。 */
  startAgent(options: { readonly mode: AgentMode, onCustomerInput(escape: boolean): void, onGone(loss: AgentLoss): void }): Promise<AgentProcess>
  /** 开成了才回来，开不成抛错。 */
  openBar(near: AgentRect, events: { onAction(action: OperationBarAction): void, onLost(): void }): Promise<OperationBarHandle>
  /** 占不上给 null。 */
  holdEscape(onPress: () => void): (() => void) | null
  /** 锁屏、睡眠、主窗口没了。叫一次就够；现在就已经是这样的，当场叫。 */
  watchInterruptions(onInterrupted: () => void): () => void
  describeApp(window: AgentWindow, identity: ProgramIdentity): Promise<DesktopApp>
  publish(activity: DesktopControlActivity): void
  /** 只用来量过了多久，要用不随系统时间跳的那种。 */
  now(): number
  log(level: 'info' | 'warn', event: string, message: string, detail?: string): void
}

export interface DesktopTurnTools {
  /** 永远回一句话，不抛错。`signal` 断了说明 AI 那边不等了。 */
  call(name: DesktopToolName, input: unknown, signal?: AbortSignal): Promise<DesktopToolReply>
  /** 这一轮结束了。`stopped` 是客户停了这一轮。 */
  end(outcome: 'finished' | 'stopped'): void
}

export interface DesktopOperator {
  openTurn(turn: DesktopTurn): DesktopTurnTools
  answerRequest(requestId: string, answer: DesktopRequestAnswer): 'answered' | 'expired' | 'too-soon'
  /** 停住以后客户说可以接着做。 */
  continueOperation(operationId: string): boolean
  stopOperation(operationId: string): boolean
  hasOperation(operationId: string): boolean
  stopAll(reason: DesktopStopReason): void
  isBusy(): boolean
}

const defaultTiming: OperatorTiming = {
  answerMs: operationLimits.answerMs,
  pausedMs: operationLimits.pausedMs,
  settleMs: operationLimits.settleMs,
  quietMs: 500,
  quietLimitMs: 5_000,
  redrawMs: 250,
}

const maximumQueuedCalls = 8
const noUsage: OperationUsage = { runningMs: 0, actions: 0, failuresInRow: 0 }

class OperationStopped extends Error {}

type OperationCommand = Exclude<AgentCommand, { readonly op: 'hello' | 'abort' | 'list_windows' | 'check_window' }>
type OperatedAction = Extract<DesktopToolAction, { readonly type: 'click' | 'type' | 'key' | 'scroll' }>

type Phase =
  | { readonly status: 'running' }
  /** 客户刚点了继续或同意，等他的手停下来。 */
  | { readonly status: 'settling' }
  | { readonly status: 'paused', readonly reason: DesktopPauseReason | 'blocked', readonly message: string }
  | { readonly status: 'confirming', readonly confirmationId: string, readonly shownAt: number, readonly view: Extract<OperationBarView['state'], { readonly status: 'confirming' }> }
  | { readonly status: 'over' }

interface ListedWindow {
  readonly identity: ProgramIdentity
  readonly target: AgentTarget
  readonly window: AgentWindow
  /** 里面是网页，不能操作。 */
  readonly webPage: boolean
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function sameControl(left: AgentControl | null, right: AgentControl | null): boolean {
  if (!left || !right) return left === right
  return left.role === right.role && left.name === right.name && JSON.stringify(left.bounds) === JSON.stringify(right.bounds)
}

function popupOf({ popup }: AgentObservation): string | null {
  return popup?.windowId ?? null
}

function placeOf(action: OperatedAction): AgentPlace | null {
  return action.type === 'key' ? null : action.at
}

export function createDesktopOperator(parts: OperatorParts): DesktopOperator {
  const timing = { ...defaultTiming, ...parts.timing }
  type Operation = ReturnType<typeof startOperation>
  interface TurnState {
    readonly turn: DesktopTurn
    over: boolean
    /** 客户叫停过：这一轮不许再开，免得刚停下又冒出来问。 */
    stopped: boolean
    readonly refusedApps: Set<string>
    /** 里面是网页、做不了的。说过一次就够，AI 再试也不重新去看。 */
    readonly unsupportedApps: Set<string>
    /** 按这一轮算，不按这一次操控算：不然关了再开就又是新的 200 步。 */
    usage: OperationUsage
    /** 最近一次为什么停的，回给 AI 好让它跟客户说清楚。 */
    stopMessage: string | null
  }
  interface Request {
    readonly id: string
    readonly shownAt: number
    answer(answer: DesktopRequestAnswer | 'unanswered' | 'interrupted'): void
  }
  /** 全机一个：从开始问客户允不允许，到操控结束，都归这一轮。 */
  let holder: TurnState | null = null
  let operation: Operation | null = null
  let request: Request | null = null

  function reply(text: string): DesktopToolReply {
    return { text }
  }

  function failure(text: string): DesktopToolReply {
    return { text, failed: true }
  }

  function startOperation(owner: TurnState, operationId: string, app: DesktopApp, target: AgentTarget) {
    const { turn } = owner
    let phase: Phase = { status: 'settling' }
    /** 每次离开“正在做”就加一。发动作之前比一比，变过就说明中间停过，这一步不做。 */
    let epoch = 0
    let agent: AgentProcess | null = null
    let bar: OperationBarHandle | null = null
    let releaseEscape: (() => void) | null = null
    let stopWatching: (() => void) | null = null
    let halting: Promise<void> = Promise.resolve()
    let phaseTimer: ReturnType<typeof setTimeout> | undefined
    let lastInputAt = Number.NEGATIVE_INFINITY
    let progress: DesktopOperationProgress | null = null
    let step: string | null = null
    let note: string | null = null
    /** 从上一次提交以后填的，问客户时一起写出来。同一个框接着填的合在一起。`handed` 是填完以后又点过别处、点过头的，可能已经交出去了。 */
    let typed: readonly (TypedText & { readonly place: string, readonly handed?: boolean })[] = []
    /** AI 手里的那一份。`popup` 是看的时候前面有没有小窗口：后来冒出来一个，照着原来的位置点就点到它上面去了。 */
    let snapshots: {
      tree?: { readonly id: string, readonly popup: string | null, readonly controls: ReadonlyMap<string, AgentControl> }
      image?: { readonly id: string, readonly popup: string | null }
      latest?: 'tree' | 'image'
    } = {}
    let runningSince = 0
    /** 客户说了接着做，助手那边也要从头数。 */
    let recount = false
    const changes = new Set<{ resolve(): void, reject(error: Error): void }>()

    function isOver(): boolean {
      return phase.status === 'over'
    }

    function spend(change: Partial<OperationUsage>): void {
      owner.usage = { ...owner.usage, ...change }
    }

    function draw(): void {
      const { status } = phase
      if (status === 'over') return
      const state: OperationBarView['state'] = phase.status === 'confirming' ? phase.view : phase.status === 'paused' ? phase : { status: 'running' }
      bar?.show({ operationId, providerName: turn.providerName, appName: app.name, progress, step, state })
    }

    function publish(): void {
      const shown = { conversationId: turn.conversationId, turnId: turn.turnId, app, operationId, ...(progress ? { progress } : {}) }
      if (phase.status === 'running' || phase.status === 'settling') parts.publish({ ...shown, kind: 'operating', status: 'running' })
      else if (phase.status === 'confirming') parts.publish({ ...shown, kind: 'operating', status: 'confirming' })
      else if (phase.status === 'paused' && phase.reason !== 'blocked') parts.publish({ ...shown, kind: 'operating', status: 'paused', pauseReason: phase.reason })
    }

    function enter(next: Phase): void {
      clearTimeout(phaseTimer)
      if (phase.status === 'running') {
        spend({ runningMs: owner.usage.runningMs + parts.now() - runningSince })
        epoch += 1
        // 停下来的这段时间客户可能动过那个窗口，AI 手里的那一份不能再照着点。
        snapshots = {}
      }
      phase = next
      if (next.status === 'running') runningSince = parts.now()
      const waiting = [...changes]
      changes.clear()
      if (next.status === 'over') {
        for (const { reject } of waiting) reject(new OperationStopped())
        return
      }
      draw()
      publish()
      for (const { resolve } of waiting) resolve()
      if (next.status === 'paused') phaseTimer = setTimeout(() => stop('interrupted', customerCopy.noAnswer), timing.pausedMs)
      if (next.status === 'confirming') phaseTimer = setTimeout(() => stop('interrupted', customerCopy.noAnswer), timing.answerMs)
    }

    /** 收干净。状态先变，之后任何一步都发不出去；助手 0.1 秒没停手就强行结束。 */
    function release(): void {
      enter({ status: 'over' })
      releaseEscape?.()
      stopWatching?.()
      bar?.close()
      void agent?.close()
      if (operation === self) operation = null
      if (holder === owner) holder = null
    }

    function stop(reason: DesktopStopReason, message: string): void {
      if (isOver()) return
      release()
      if (reason === 'customer') owner.stopped = true
      owner.stopMessage = message
      parts.log('info', 'desktop-control.stopped', '电脑操控停了', reason)
      parts.publish({ conversationId: turn.conversationId, turnId: turn.turnId, app, operationId, kind: 'stopped', reason, message, ...(progress ? { progress } : {}) })
    }

    function finish(): void {
      if (isOver()) return
      release()
      parts.log('info', 'desktop-control.finished', '电脑操控做完了')
      parts.publish({ conversationId: turn.conversationId, turnId: turn.turnId, app, operationId, kind: 'finished', ...(progress ? { progress } : {}) })
    }

    function pause(reason: DesktopPauseReason, message: string): void {
      if (phase.status !== 'running' && phase.status !== 'settling') return
      enter({ status: 'paused', reason, message })
      // 填一长串字填到一半也要当场停手。
      halting = agent?.abort() ?? Promise.resolve()
    }

    function resume(): boolean {
      if (phase.status !== 'paused') return false
      if (phase.reason === 'limit-reached') {
        owner.usage = noUsage
        recount = true
      }
      settle()
      return true
    }

    /** 他刚点过操作条，手还在鼠标上。等手停了再动，不然马上又会当成“客户在用”停下来。 */
    function settle(): void {
      const began = parts.now()
      enter({ status: 'settling' })
      const settling = phase
      function check(): void {
        if (phase !== settling) return
        const now = parts.now()
        if (now - Math.max(lastInputAt, began) >= timing.quietMs || now - began >= timing.quietLimitMs) enter({ status: 'running' })
        else phaseTimer = setTimeout(check, Math.max(10, timing.quietMs / 5))
      }
      check()
    }

    function onCustomerInput(escape: boolean): void {
      if (isOver()) return
      lastInputAt = parts.now()
      if (escape) stop('customer', customerCopy.stopped)
      else if (phase.status === 'running') pause('customer-input', customerCopy.customerInput)
    }

    function onBarAction(action: OperationBarAction): void {
      if (action.operationId !== operationId || isOver()) return
      if (action.type === 'stop') stop('customer', customerCopy.stopped)
      else if (action.type === 'pause') pause('customer-paused', customerCopy.customerPaused)
      else if (action.type === 'resume') resume()
      else if (phase.status === 'confirming' && acceptsAnswer({ id: phase.confirmationId, shownAt: phase.shownAt }, action.confirmationId, parts.now(), timing)) settle()
    }

    function assertGoing(): void {
      if (!isOver() && !turn.isCurrent()) stop('interrupted', customerCopy.interrupted)
      if (!isOver() && !parts.isOn()) stop('customer', customerCopy.stopped)
      if (isOver()) throw new OperationStopped()
    }

    /** 等到能做为止。停了就抛 `OperationStopped`。 */
    async function ready(): Promise<void> {
      for (;;) {
        assertGoing()
        if (phase.status === 'running') return
        await new Promise<void>((resolve, reject) => changes.add({ resolve, reject }))
      }
    }

    /**
     * 做不下去的原因分三种：停下来等客户的，在这里停好、回来；操控没法继续的，停掉、抛错；
     * AI 看一眼能改正的，原样抛出去告诉它。助手自己核出来的和这边核出来的走同一条。
     */
    function yieldTo(verdict: Exclude<TargetVerdict, { readonly ok: true }>): void {
      const { code } = verdict
      switch (code) {
        case 'aborted':
          return
        case 'customer_input':
          onCustomerInput(false)
          return
        case 'file_dialog':
          pause('hand-over', customerCopy.handOverFile)
          return
        case 'blocked_payment':
          pause('hand-over', customerCopy.handOverPayment)
          return
        case 'limit_reached':
          pause('limit-reached', customerCopy.limitReached)
          return
        case 'target_not_foreground':
          pause('window-changed', customerCopy.windowChanged(app.name))
          return
        case 'blocked_app':
        case 'blocked_title':
        case 'blocked_password':
        case 'blocked_session':
        case 'blocked_elevated': {
          const blocked = verdict.blocked ?? (code === 'blocked_password' ? 'sign-in' : 'system')
          block(blocked, describeBlocked(blocked, code, verdict.group))
          return
        }
        case 'target_gone':
          stop('failed', customerCopy.lostWindow(app.name))
          throw new OperationStopped()
        case 'target_changed':
          stop('failed', customerCopy.changedWindow(app.name))
          throw new OperationStopped()
        case 'permission_missing':
          stop('failed', customerCopy.permissionMissing)
          throw new OperationStopped()
        default:
          throw new AgentError(code)
      }
    }

    function buildBegin(): Extract<AgentCommand, { readonly op: 'begin' }> {
      return { op: 'begin', target, params: { pauseOnInput: parts.readPauseOnInput() } }
    }

    /** 发一条给助手。给 `yielded` 是没做完，已经停好了等客户。 */
    async function attempt<TCommand extends OperationCommand>(command: TCommand): Promise<{ readonly payload: AgentPayloadOf<TCommand['op']> } | { readonly yielded: AgentFailureCode }> {
      const since = epoch
      await halting
      assertGoing()
      // 从决定要发到真的能发，中间停过就不发。
      if (epoch !== since || phase.status !== 'running') return { yielded: 'busy' }
      if (!agent) throw new AgentError('agent_gone')
      try {
        if (recount) {
          await agent.request(buildBegin())
          recount = false
          assertGoing()
          if (epoch !== since) return { yielded: 'busy' }
        }
        const payload = await agent.request(command)
        assertGoing()
        return { payload }
      } catch (error) {
        assertGoing()
        if (!(error instanceof AgentError) || error.code === 'agent_gone') throw error
        yieldTo({ ok: false, code: error.code })
        return { yielded: error.code }
      }
    }

    /** 看一眼、核一遍，过了才回来。没过就停下来等客户，等到了再看。`waited` 是中间停过。 */
    async function inspect(action: TargetAction, at: AgentPlace | null): Promise<{ readonly seen: AgentObservation, readonly waited: boolean }> {
      const began = epoch
      for (;;) {
        await ready()
        const answer = await attempt({ op: 'observe', target, params: { at } })
        if ('yielded' in answer || phase.status !== 'running') continue
        const seen = answer.payload
        const verdict = checkTarget(target, seen, action, parts.rules)
        if (verdict.ok) return { seen, waited: epoch !== began }
        yieldTo(verdict)
      }
    }

    function block(blocked: Parameters<typeof describeBlocked>[0], message: string): void {
      if (phase.status !== 'running') return
      enter({ status: 'paused', reason: 'blocked', message })
      parts.log('info', 'desktop-control.blocked', '碰到禁止操作的软件或画面，已停住', blocked)
      parts.publish({ conversationId: turn.conversationId, turnId: turn.turnId, app, operationId, kind: 'blocked', blocked, message })
    }

    async function look(prefix = ''): Promise<DesktopToolReply> {
      for (;;) {
        const { seen } = await inspect({ type: 'look' }, null)
        const answer = await attempt({ op: 'inspect_tree', target, params: { maxNodes: agentPayloadLimits.nodes, maxDepth: agentPayloadLimits.depth } })
        if ('yielded' in answer || phase.status !== 'running') continue
        const { snapshotId, nodes, truncated } = answer.payload
        snapshots = { ...snapshots, latest: 'tree', tree: { id: snapshotId, popup: popupOf(seen), controls: new Map(nodes.map((node) => [node.ref, node])) } }
        return reply(`${prefix ? `${prefix}\n\n` : ''}${screenContentNotice}\n\n${describeScreen(seen.window, seen.popup, snapshotId, nodes, truncated)}`)
      }
    }

    async function picture(): Promise<DesktopToolReply> {
      for (;;) {
        const { seen } = await inspect({ type: 'look' }, null)
        const answer = await attempt({ op: 'capture_region', target, params: { maxEdge: agentPayloadLimits.imageEdge } })
        if ('yielded' in answer || phase.status !== 'running') continue
        const { snapshotId, mimeType, width, height, data } = answer.payload
        snapshots = { ...snapshots, latest: 'image', image: { id: snapshotId, popup: popupOf(seen) } }
        return { text: `${screenContentNotice}\n\nsnapshot ${snapshotId}，图宽 ${width}、高 ${height}，用图里的 x 和 y 点。`, image: { mimeType, data } }
      }
    }

    /** AI 是照着哪一次看到的来的。按键没有位置，也得是看过现在这个画面以后按的。对不上最近那一次就给 null。 */
    function findSnapshot(place: AgentPlace | null): { readonly popup: string | null } | null {
      if (!place) return (snapshots.latest && snapshots[snapshots.latest]) ?? null
      const found = 'ref' in place ? snapshots.tree : snapshots.image
      return found?.id === place.snapshotId ? found : null
    }

    function assess(action: OperatedAction, seen: AgentObservation): ActionRisk {
      if (action.type === 'scroll') return { level: 'plain' }
      const risky: RiskyAction = action.type === 'click' ? describeClick(action, seen)
        : action.type === 'type' ? { type: 'type', control: seen.control, text: action.text, replace: action.replace }
          : { type: 'key', effect: action.key.effect, focused: seen.focused, dialog: seen.dialog, dialogUnread: seen.dialogUnread, inDialog: seen.focusedInDialog, inTitleBar: false }
      return classifyActionRisk(risky)
    }

    function describeClick({ count }: Extract<OperatedAction, { readonly type: 'click' }>, { control, around, aroundUnread, dialog, dialogUnread, controlInDialog, controlInTitleBar }: AgentObservation): Extract<RiskyAction, { readonly type: 'click' }> {
      return { type: 'click', count, control, around, aroundUnread, dialog, dialogUnread, inDialog: controlInDialog, inTitleBar: controlInTitleBar }
    }

    function boxOf(control: AgentControl | null): string {
      return JSON.stringify([control?.role, control?.name, control?.bounds])
    }

    /** 在同一个框里接着填的，跟上一段合成一段；`replace` 是把刚填的换掉。中间点过别处的就另起一段，宁可多写，不能漏写。 */
    function withTyped(action: Extract<OperatedAction, { readonly type: 'type' }>, control: AgentControl | null): typeof typed {
      const place = boxOf(control)
      const last = typed.at(-1)
      const goesOn = last?.place === place && !last.handed
      const text = goesOn && !action.replace ? last.text + action.text : action.text
      return [...(goesOn ? typed.slice(0, -1) : typed), { place, field: control?.name ?? '', text }]
    }

    /** 停在操作条上问。客户点了同意、手停下来才回来；不同意、没回答都是停掉整个操控。 */
    async function askCustomer(action: Exclude<OperatedAction, { readonly type: 'scroll' }>, kind: AgentConfirmation, control: AgentControl | null, inside: AgentControl | null, seen: AgentObservation): Promise<void> {
      await ready()
      const gesture: ConfirmedGesture = action.type === 'key' ? { type: 'key', label: describeDesktopKey(action.key) } : action.type === 'click' ? { type: 'click', count: action.count } : { type: 'type' }
      const text = describeConfirmation({
        kind, gesture, control, inside, unnamedBetween: seen.unnamedBetween, aroundUnread: action.type === 'click' && seen.aroundUnread, row: seen.row, dialogText: seen.dialog && joinDialogText(seen.dialog), dialogUnread: seen.dialogUnread, windowTitle: (seen.popup ?? seen.window).title || seen.window.title,
        typed: action.type === 'type' ? withTyped(action, control) : typed, providerName: turn.providerName, note,
      })
      const confirmationId = randomUUID()
      enter({ status: 'confirming', confirmationId, shownAt: parts.now(), view: { status: 'confirming', confirmationId, ...text } })
      await ready()
    }

    function buildCommand(action: OperatedAction, seen: AgentObservation, confirmed: AgentConfirmation | null): OperationCommand {
      const expected = (shown: AgentControl | null) => shown && { role: shown.role, name: shown.name }
      const control = expected(seen.control)
      if (action.type === 'click') return { op: 'click', target, params: { at: action.at, count: action.count, expect: control, around: expected(seen.around), confirmed } }
      if (action.type === 'type') {
        if (!control) throw new AgentError('control_gone')
        return { op: 'type_text', target, params: { at: action.at, text: action.text, replace: action.replace, expect: control, confirmed } }
      }
      if (action.type === 'key') return { op: 'hotkey', target, params: { keys: action.key.keys, expect: expected(seen.focused), confirmed } }
      return { op: 'scroll', target, params: { at: action.at, direction: action.direction, amount: action.amount } }
    }

    async function act(action: OperatedAction): Promise<DesktopToolReply> {
      const at = placeOf(action)
      const aim: TargetAction = { type: 'input', pointed: at !== null }
      const shown = findSnapshot(at)
      if (!shown) return { ...await look(providerCopy.notDone), failed: true }
      const known = at && 'ref' in at ? snapshots.tree?.controls.get(at.ref) : undefined
      if (at && 'ref' in at && !known) throw new AgentError('control_gone')

      const first = await inspect(aim, at)
      if (first.waited) return look(providerCopy.notDone)
      let { seen } = first
      if (popupOf(seen) !== shown.popup) return look(providerCopy.notDone)
      const aimed = action.type === 'key' ? seen.focused : seen.control
      // AI 是照着上次那份列表决定的，那个编号现在要还是同一个东西。
      if (known && (!aimed || aimed.role !== known.role || aimed.name !== known.name)) throw new AgentError(aimed ? 'control_changed' : 'control_gone')
      if (action.type === 'type' && !aimed) throw new AgentError('control_gone')
      if (aimed && !aimed.enabled) throw new AgentError('control_disabled')
      // 单行的框里写不进换行，敲回车又等于发出去，所以直接退回。
      if (action.type === 'type' && action.text.includes('\n') && aimed?.role !== 'document') throw new AgentError('line_break')

      const risk = assess(action, seen)
      const pressed = action.type === 'click' ? pickPressed(describeClick(action, seen)) : aimed
      if (action.type === 'click' && tellsPaymentStatus(aimed)) throw new AgentError('target_covered')
      if (risk.level === 'hand-over') {
        pause('hand-over', risk.reason === 'payment' ? customerCopy.handOverPayment : customerCopy.handOverSecret)
        return look(providerCopy.handedOver)
      }
      let confirmed: AgentConfirmation | null = null
      // 每次都问，刚点过头的同一个也一样：一次点头只管这一次。
      if (risk.level === 'confirm' && action.type !== 'scroll') {
        await askCustomer(action, risk.kind, pressed, pressed === aimed ? null : aimed, seen)
        // 点头是对刚才那个画面点的。换了窗口、换了按钮、换了一行、弹窗里的字变了，这个头就不算。
        const second = await inspect(aim, at)
        const again = assess(action, second.seen)
        if (second.waited) return look(providerCopy.notDone)
        if (JSON.stringify(again) !== JSON.stringify(risk) || JSON.stringify(second.seen.dialog) !== JSON.stringify(seen.dialog) || second.seen.window.title !== seen.window.title || second.seen.row !== seen.row || second.seen.rowDigest !== seen.rowDigest || second.seen.aroundUnread !== seen.aroundUnread || second.seen.unnamedBetween !== seen.unnamedBetween || second.seen.dialogUnread !== seen.dialogUnread || popupOf(second.seen) !== shown.popup
          || !sameControl(seen.control, second.seen.control) || !sameControl(seen.around, second.seen.around) || !sameControl(seen.focused, second.seen.focused)) throw new AgentError('control_changed')
        seen = second.seen
        confirmed = risk.kind
      }

      const command = buildCommand(action, seen, confirmed)
      // 先记着再发：填到一半被打断、说没填成的，可能已经写进去一部分，问客户时宁可多写。
      if (action.type === 'type') typed = withTyped(action, aimed)
      // 40 填完点了一下，同一个框里再填 50，是两回，不能连成 4050。
      else if (confirmed || (action.type === 'click' && boxOf(aimed) !== typed.at(-1)?.place)) typed = typed.map((item) => ({ ...item, handed: true }))
      const answer = await attempt(command)
      if ('yielded' in answer) {
        snapshots = {}
        return look(answer.yielded === 'aborted' || answer.yielded === 'customer_input' ? providerCopy.partlyDone : providerCopy.notDone)
      }
      snapshots = {}
      // 按过提交，填过的字就不用再说了。点的是一整块说不清是不是按钮的，不算按过：宁可多写。
      if (action.type !== 'type' && confirmed === 'submit' && !isOpaque(aimed) && !isOpaque(pressed)) typed = []
      parts.log('info', 'desktop-control.action', '做了一步', command.op)
      await wait(timing.redrawMs)
      return look(providerCopy.done)
    }

    function describeStep(action: OperatedAction): string {
      const at = placeOf(action)
      const name = at && 'ref' in at ? snapshots.tree?.controls.get(at.ref)?.name : undefined
      const shown = name ? `“${displayWindowText(name, 16)}”` : ''
      return action.type === 'click' ? `点${shown || '一下'}` : action.type === 'type' ? `填${shown || '字'}` : action.type === 'key' ? '按键' : '滚动'
    }

    async function run(action: Extract<DesktopToolAction, { readonly type: 'look' }> | OperatedAction): Promise<DesktopToolReply> {
      await ready()
      const runningMs = owner.usage.runningMs + parts.now() - runningSince
      const spent = evaluateOperationBudget({ ...owner.usage, runningMs }) === 'ask-customer'
      if (action.type === 'look') {
        step = '看窗口'
      } else {
        step = describeStep(action)
        if (action.type !== 'scroll') noteProgress(action)
      }
      draw()
      try {
        if (spent) {
          pause('limit-reached', customerCopy.limitReached)
          return await look(providerCopy.notDone)
        }
        spend({ actions: owner.usage.actions + 1 })
        const result = action.type !== 'look' ? await act(action) : action.picture ? await picture() : await look()
        spend({ failuresInRow: 0 })
        return result
      } catch (error) {
        const text = error instanceof AgentError && error.code !== 'agent_gone' ? describeRecoverable(error.code) : null
        if (!text || isOver()) throw error
        spend({ failuresInRow: owner.usage.failuresInRow + 1 })
        if (evaluateOperationBudget(owner.usage) === 'give-up') {
          stop('failed', customerCopy.tooManyFailures)
          throw new OperationStopped()
        }
        return failure(text)
      }
    }

    function noteProgress(input: DesktopProgressInput): void {
      note = input.note
      if (!input.progress) return
      progress = input.progress
      publish()
    }

    const self = {
      owner,
      id: operationId,
      appId: app.id,
      isOver,
      stop,
      finish,
      resume,
      run,
      /** 起助手、出操作条、占住 Esc，都成了才算开始。有一样没成就停，一步都没做过。 */
      async begin(window: AgentWindow): Promise<DesktopToolReply> {
        releaseEscape = parts.holdEscape(() => onCustomerInput(true))
        if (!releaseEscape) {
          stop('failed', customerCopy.escapeTaken)
          throw new OperationStopped()
        }
        stopWatching = parts.watchInterruptions(() => stop('interrupted', customerCopy.interrupted))
        if (isOver()) {
          // 一开始就锁着屏、主窗口没开着：当场停了，那时候还没拿到这个函数。
          stopWatching()
          throw new OperationStopped()
        }
        const started = await parts.startAgent({
          mode: 'operate',
          onCustomerInput,
          onGone: () => stop('failed', customerCopy.componentLost),
        })
        if (isOver()) {
          void started.close()
          throw new OperationStopped()
        }
        agent = started
        if (started.hello.elevated) {
          stop('failed', customerCopy.elevated)
          throw new OperationStopped()
        }
        let opened: OperationBarHandle
        try {
          opened = await parts.openBar(window.bounds, { onAction: onBarAction, onLost: () => stop('failed', customerCopy.barMissing) })
        } catch (error) {
          parts.log('warn', 'desktop-control.bar-failed', '操作条没有打开', error instanceof Error ? error.message : String(error))
          stop('failed', customerCopy.barMissing)
          throw new OperationStopped()
        }
        if (isOver()) {
          opened.close()
          throw new OperationStopped()
        }
        bar = opened
        assertGoing()
        try {
          await agent.request(buildBegin())
        } catch (error) {
          assertGoing()
          if (error instanceof AgentError && error.code !== 'agent_gone') yieldTo({ ok: false, code: error.code })
          throw error
        }
        assertGoing()
        // 客户刚点了“允许”，手也还在鼠标上。
        settle()
        return look()
      },
    }
    return self
  }

  /** 只看不动的事临时起一个助手，看完就结束。 */
  async function withAgent<T>(use: (agent: AgentProcess) => Promise<T>): Promise<T> {
    const agent = await parts.startAgent({ mode: 'look', onCustomerInput: () => undefined, onGone: () => undefined })
    try {
      return await use(agent)
    } finally {
      void agent.close()
    }
  }

  async function listWindows(agent: AgentProcess): Promise<readonly ListedWindow[]> {
    if (agent.hello.elevated) return []
    const { windows } = await agent.request({ op: 'list_windows', params: {} })
    return windows.flatMap((window): readonly ListedWindow[] => {
      const found = inspectOperableWindow(window, parts.rules)
      if (found && 'target' in found) return [{ ...found, window, webPage: false }]
      // 浏览器和套着网页的软件也认出来，好跟客户说清楚；别的禁止的软件连名字都不给 AI。
      const known = found?.group === 'browser' ? identifyWindow(window, parts.rules.platform) : null
      return known ? [{ ...known, window, webPage: true }] : []
    })
  }

  async function readApps(): Promise<readonly (DesktopApp & { readonly webPage: boolean })[]> {
    const windows = await withAgent(listWindows)
    const first = windows.filter(({ identity }, index) => windows.findIndex((other) => other.identity.id === identity.id) === index)
    return Promise.all(first.map(async ({ identity, window, webPage }) => ({ ...await parts.describeApp(window, identity), webPage })))
  }

  /**
   * 找到要操作的那个窗口，看清里面是不是网页。窗口种类看不出来的（普通软件里嵌着网页）要问助手，
   * 所以要赶在问客户之前做：不能让客户点了允许才知道做不了。
   */
  function findWindow(appId: string, preferred: string | null): Promise<ListedWindow | null> {
    return withAgent(async (agent) => {
      const windows = (await listWindows(agent)).filter(({ identity }) => identity.id === appId)
      const chosen = windows.find(({ target }) => target.windowId === preferred) ?? windows[0]
      if (!chosen || chosen.webPage || parts.rules.browsers) return chosen ?? null
      const { webPage } = await agent.request({ op: 'check_window', target: chosen.target, params: {} })
      return { ...chosen, webPage: webPage !== false }
    }).catch((error: unknown) => {
      if (error instanceof AgentError && (error.code === 'target_gone' || error.code === 'target_changed')) return null
      throw error
    })
  }

  function refuseWebPage(owner: TurnState, app: DesktopApp): DesktopToolReply {
    owner.unsupportedApps.add(app.id)
    parts.log('info', 'desktop-control.unsupported', '里面是网页的软件，没有问客户')
    parts.publish({ conversationId: owner.turn.conversationId, turnId: owner.turn.turnId, app, kind: 'unsupported', message: customerCopy.unsupported })
    return failure(providerCopy.unsupported)
  }

  /** 每次都问，没有“以后都允许”。 */
  function askPermission(owner: TurnState, app: DesktopApp, task: string, signal: AbortSignal | undefined): Promise<DesktopRequestAnswer | 'unanswered' | 'interrupted'> {
    const { conversationId, turnId } = owner.turn
    const requestId = randomUUID()
    const shownAt = parts.now()
    return new Promise((resolve) => {
      const timer = setTimeout(() => answer('unanswered'), timing.answerMs)
      function answer(given: DesktopRequestAnswer | 'unanswered' | 'interrupted'): void {
        if (request?.id !== requestId) return
        request = null
        clearTimeout(timer)
        signal?.removeEventListener('abort', interrupted)
        if (given !== 'allow-once') parts.publish({ conversationId, turnId, app, kind: 'refused', requestId })
        resolve(given)
      }
      function interrupted(): void { answer('interrupted') }
      request = { id: requestId, shownAt, answer }
      signal?.addEventListener('abort', interrupted)
      parts.publish({ conversationId, turnId, app, kind: 'request', requestId, task, expiresAt: new Date(Date.now() + timing.answerMs).toISOString() })
      if (signal?.aborted) interrupted()
    })
  }

  async function open(owner: TurnState, { appId, task }: Extract<DesktopToolAction, { readonly type: 'open' }>, signal: AbortSignal | undefined): Promise<DesktopToolReply> {
    if (owner.refusedApps.has(appId)) return failure(providerCopy.refused)
    if (owner.unsupportedApps.has(appId)) return failure(providerCopy.unsupported)
    if (operation?.owner === owner) operation.finish()
    if (holder) return failure(providerCopy.busy)
    holder = owner
    let begun = false
    try {
      const found = await findWindow(appId, null)
      if (!found) return failure(providerCopy.unknownApp)
      const app = await parts.describeApp(found.window, found.identity)
      const refused = checkTurn(owner)
      if (refused) return refused
      if (found.webPage) return refuseWebPage(owner, app)
      const answer = await askPermission(owner, app, task, signal)
      if (answer === 'refuse') owner.refusedApps.add(appId)
      if (answer === 'refuse' || answer === 'unanswered') return failure(answer === 'refuse' ? providerCopy.refused : providerCopy.unanswered)
      if (answer === 'interrupted') return failure(providerCopy.stopped)
      // 问的这段时间里窗口可能关了、换了，重新找一遍；软件必须还是客户点头的那一个。
      const chosen = await findWindow(appId, found.target.windowId)
      if (!chosen) return failure(providerCopy.unknownApp)
      const refusedNow = checkTurn(owner) ?? (signal?.aborted ? failure(providerCopy.stopped) : null)
      if (refusedNow) return refusedNow
      if (chosen.webPage) return refuseWebPage(owner, app)
      begun = true
      operation = startOperation(owner, randomUUID(), app, chosen.target)
      return await operation.begin(chosen.window)
    } finally {
      // 开始以后由操控自己放开；没开始的在这里放开。
      if (!begun && holder === owner) holder = null
    }
  }

  function checkTurn({ turn, over, stopped }: TurnState): DesktopToolReply | null {
    if (over || !turn.isCurrent()) return failure(providerCopy.turnOver)
    if (!parts.isOn()) return failure(providerCopy.off)
    return stopped ? failure(providerCopy.stoppedByCustomer) : null
  }

  async function perform(owner: TurnState, name: DesktopToolName, input: unknown, signal: AbortSignal | undefined): Promise<DesktopToolReply> {
    const refused = checkTurn(owner)
    if (refused) return refused
    if (holder && holder !== owner) return failure(providerCopy.busy)
    const action = parseDesktopToolInput(name, input, parts.rules.platform)
    if (action.type === 'list') return reply(`${screenContentNotice}\n\n${describeAppList(await readApps())}`)
    // AI 那边不等了，就没有人在看着这一步的结果。
    function abandon(): void {
      if (operation?.owner === owner) operation.stop('interrupted', customerCopy.interrupted)
    }
    signal?.addEventListener('abort', abandon)
    try {
      if (signal?.aborted) abandon()
      if (action.type === 'open') return await open(owner, action, signal)
      if (operation?.owner !== owner) return failure(providerCopy.notOpen)
      if (action.type !== 'finish') return await operation.run(action)
      operation.finish()
      return reply(providerCopy.finished)
    } finally {
      signal?.removeEventListener('abort', abandon)
    }
  }

  function describeFailure(owner: TurnState, error: unknown): DesktopToolReply {
    if (error instanceof DesktopToolInputError) return failure(error.message)
    if (error instanceof OperationStopped) return failure(owner.stopped ? providerCopy.stoppedByCustomer : `${providerCopy.stopped}${owner.stopMessage ?? ''}`)
    const current = operation?.owner === owner ? operation : null
    parts.log('warn', 'desktop-control.failed', '电脑操控没做成', error instanceof Error ? error.message : String(error))
    // 认不出来的错一律停：助手和这边对“现在是什么情况”已经说不到一起了。
    current?.stop('failed', customerCopy.componentLost)
    return failure(current ? providerCopy.stopped : providerCopy.failed)
  }

  return {
    openTurn(turn) {
      const owner: TurnState = { turn, over: false, stopped: false, refusedApps: new Set(), unsupportedApps: new Set(), usage: noUsage, stopMessage: null }
      let last: Promise<unknown> = Promise.resolve()
      let queued = 0
      return {
        call(name, input, signal) {
          if (queued >= maximumQueuedCalls) return Promise.resolve(failure(providerCopy.tooMany))
          queued += 1
          const result = last.then(() => perform(owner, name, input, signal)).catch((error: unknown) => describeFailure(owner, error)).finally(() => { queued -= 1 })
          last = result
          return result
        },
        end(outcome) {
          if (owner.over) return
          owner.over = true
          if (holder !== owner) return
          request?.answer('interrupted')
          if (operation?.owner !== owner) return
          if (outcome === 'stopped') operation.stop('customer', customerCopy.stopped)
          else operation.finish()
        },
      }
    },
    answerRequest(requestId, answer) {
      if (request?.id !== requestId) return 'expired'
      // 拒绝随时算；同意要等卡片站住，免得点到刚冒出来的按钮。
      if (answer !== 'refuse' && parts.now() - request.shownAt < timing.settleMs) return 'too-soon'
      request.answer(answer)
      return 'answered'
    },
    continueOperation: (operationId) => operation?.id === operationId && operation.resume(),
    stopOperation(operationId) {
      if (operation?.id !== operationId) return false
      operation.stop('customer', customerCopy.stopped)
      return true
    },
    hasOperation: (operationId) => operation?.id === operationId,
    stopAll(reason) {
      request?.answer('interrupted')
      operation?.stop(reason, reason === 'customer' ? customerCopy.stopped : customerCopy.interrupted)
    },
    isBusy: () => holder !== null,
  }
}
