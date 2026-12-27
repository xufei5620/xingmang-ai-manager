import type { DesktopApp, DesktopControlActivity } from '../ui-bridge/core/desktop-control-contract'
import type { DesktopToolName } from './action-input'
import { startAgentProcess, type AgentMode } from './agent-process'
import { createFakeAgentChild, createFakeWorld, type FakeAgentChild, type FakeWorld } from './fake-agent.test-support'
import { ownProgram } from './fixtures.test-support'
import type { OperationBarAction, OperationBarView } from './operation-bar'
import { createDesktopOperator, type DesktopOperator, type DesktopToolReply, type DesktopTurnTools, type OperatorParts } from './operator'

/** 操控会话接上假助手、假操作条、假 Esc。什么都不碰真的屏幕和键盘。 */

export type ActivityOf<TKind extends DesktopControlActivity['kind']> = Extract<DesktopControlActivity, { readonly kind: TKind }>

export interface FakeBar {
  readonly views: OperationBarView[]
  closed: boolean
  act(action: OperationBarAction): void
  lose(): void
}

export interface Session {
  readonly operator: DesktopOperator
  readonly world: FakeWorld
  readonly children: FakeAgentChild[]
  /** 每起一个助手，说好它能做什么。 */
  readonly modes: AgentMode[]
  readonly bars: FakeBar[]
  readonly activities: DesktopControlActivity[]
  readonly escape: { held: number, press(): void }
  readonly state: { on: boolean, current: boolean, escapeFree: boolean, barOpens: boolean, interrupted: boolean, now: number }
  interrupt(): void
  turn(conversationId?: string): DesktopTurnTools
  /** 打开进销存、替客户点允许，回到 AI 手里的第一份控件列表。 */
  begin(tools?: DesktopTurnTools): Promise<{ readonly tools: DesktopTurnTools, readonly reply: DesktopToolReply }>
  bar(): FakeBar
  view(): OperationBarView
  /** 等到操作条变成这个样子。 */
  shows<TStatus extends OperationBarView['state']['status']>(status: TStatus): Promise<Extract<OperationBarView['state'], { readonly status: TStatus }>>
  press(type: 'pause' | 'resume' | 'stop'): void
  agree(): Promise<void>
  activity<TKind extends DesktopControlActivity['kind']>(kind: TKind): Promise<ActivityOf<TKind>>
}

export async function until<T>(read: () => T | undefined | null | false, what = 'the condition'): Promise<T> {
  for (let waited = 0; waited < 3_000; waited += 2) {
    const found = read()
    if (found) return found
    await new Promise((resolve) => { setTimeout(resolve, 2) })
  }
  throw new Error(`gave up waiting for ${what}`)
}

/** 回话里写着的画面编号。 */
export function snapshotOf({ text }: DesktopToolReply): string {
  return /snapshot ([sp]\d+)/.exec(text)?.[1] ?? 'none'
}

export function createSession(change: Partial<FakeWorld> = {}, parts: Partial<OperatorParts> = {}): Session {
  const world = createFakeWorld(change)
  const children: FakeAgentChild[] = []
  const modes: AgentMode[] = []
  const bars: FakeBar[] = []
  const activities: DesktopControlActivity[] = []
  const state = { on: true, current: true, escapeFree: true, barOpens: true, interrupted: false, now: 0 }
  const interruptions = new Set<() => void>()
  let pressEscape: (() => void) | null = null
  const escape = { held: 0, press: () => pressEscape?.() }

  const operator = createDesktopOperator({
    rules: { platform: 'win32', own: ownProgram, browsers: false },
    timing: { settleMs: 0, quietMs: 1, quietLimitMs: 200, redrawMs: 0 },
    isOn: () => state.on,
    readPauseOnInput: () => true,
    startAgent({ mode, ...events }) {
      modes.push(mode)
      return startAgentProcess({
        hostProcessId: 1,
        launch() {
          const child = createFakeAgentChild(world)
          children.push(child)
          return child
        },
        ...events,
      })
    },
    async openBar(_near, events) {
      if (!state.barOpens) throw new Error('no bar')
      const bar: FakeBar = { views: [], closed: false, act: events.onAction, lose: events.onLost }
      bars.push(bar)
      return { show: (view) => bar.views.push(view), close: () => { bar.closed = true } }
    },
    holdEscape(onPress) {
      if (!state.escapeFree) return null
      escape.held += 1
      pressEscape = onPress
      return () => {
        escape.held -= 1
        pressEscape = null
      }
    },
    watchInterruptions(onInterrupted) {
      if (state.interrupted) onInterrupted()
      interruptions.add(onInterrupted)
      return () => interruptions.delete(onInterrupted)
    },
    describeApp: async (_window, identity): Promise<DesktopApp> => ({ id: identity.id, name: '进销存' }),
    publish: (activity) => activities.push(activity),
    now: () => Date.now() + state.now,
    log: () => undefined,
    ...parts,
  })

  let turns = 0
  const session: Session = {
    operator, world, children, modes, bars, activities, escape, state,
    interrupt: () => [...interruptions].forEach((notify) => notify()),
    turn: (conversationId = 'c1') => operator.openTurn({ conversationId, turnId: `t${turns += 1}`, providerName: 'Claude', isCurrent: () => state.current }),
    async begin(tools = session.turn()) {
      const reply = await openApp(session, tools)
      return { tools, reply }
    },
    bar: () => bars.at(-1) ?? fail('no operation bar'),
    view: () => session.bar().views.at(-1) ?? fail('the bar shows nothing'),
    shows: <TStatus extends OperationBarView['state']['status']>(status: TStatus) => until(() => {
      const shown = bars.at(-1)?.views.at(-1)?.state
      return shown?.status === status ? shown as Extract<OperationBarView['state'], { readonly status: TStatus }> : null
    }, `the bar to be ${status}`),
    press: (type) => session.bar().act({ type, operationId: session.view().operationId }),
    async agree() {
      const { confirmationId } = await session.shows('confirming')
      session.bar().act({ type: 'confirm', operationId: session.view().operationId, confirmationId })
    },
    activity: <TKind extends DesktopControlActivity['kind']>(kind: TKind) => until(
      () => activities.filter((activity): activity is ActivityOf<TKind> => activity.kind === kind).at(-1), `a ${kind} activity`,
    ),
  }
  return session
}

function fail(message: string): never {
  throw new Error(message)
}

export async function findAppId(tools: DesktopTurnTools): Promise<string> {
  const { text } = await tools.call('list', {})
  return /app-[a-f0-9]{32}/.exec(text)?.[0] ?? fail(`no app in: ${text}`)
}

export async function openApp({ operator, activities }: Session, tools: DesktopTurnTools, answer: 'allow-once' | 'refuse' = 'allow-once'): Promise<DesktopToolReply> {
  const before = activities.length
  const opening = tools.call('open', { app: await findAppId(tools), task: '录入 40 笔出库单' })
  const asked = await until(() => activities.slice(before).find((activity): activity is ActivityOf<'request'> => activity.kind === 'request'), 'the request')
  operator.answerRequest(asked.requestId, answer)
  return opening
}

/** 点、填的参数，照最近一次看到的那份。 */
export function at(reply: DesktopToolReply, ref: string, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return { snapshot: snapshotOf(reply), ref, ...rest }
}

export type { DesktopToolName }
