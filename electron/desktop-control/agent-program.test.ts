import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { AgentError, startAgentProcess, type AgentLoss, type AgentMode, type AgentProcess } from './agent-process'
import { inventoryWindow } from './fixtures.test-support'
import { buildProgramIdentity } from './program-identity'
import type { DesktopToolReply } from './operator'
import type { AgentCommand, AgentConfirmation, AgentObservation, AgentPayloadOf, AgentTarget, AgentWindow } from './protocol'
import { classifyActionRisk } from './risky-actions'
import { createSession, findAppId, openApp, snapshotOf, until, type Session } from './session.test-support'

/**
 * 拿编好的助手程序走一遍：收话、核目标、停手都是真的那套代码，鼠标键盘和窗口是它自己编出来的，记在一个文件里。
 * 先编（见 docs/1.0/20 第 10 节），再用 XINGMANG_CU_AGENT_DRY 告诉这里它在哪；没说就跳过。
 */
const program = process.env.XINGMANG_CU_AGENT_DRY ?? ''

let folder = ''
let files = 0
const children: ChildProcess[] = []

beforeAll(() => { folder = mkdtempSync(path.join(tmpdir(), 'xingmang-cu-agent-')) })
afterEach(() => { for (const child of children.splice(0)) child.kill('SIGKILL') })
afterAll(async () => { await rm(folder, { recursive: true, force: true }) })

const area = (x: number, y: number, width = 80, height = 30): object => ({ x, y, width, height })
const controls = [
  { id: 1, role: 'container', name: '出库单', bounds: area(100, 80, 1200, 800) },
  { id: 2, parent: 1, role: 'button', name: '新增', bounds: area(120, 100) },
  { id: 3, parent: 1, role: 'edit', name: '数量', value: '1', bounds: area(120, 200, 120) },
  { id: 4, parent: 1, role: 'button', name: '提交', bounds: area(300, 600) },
  { id: 5, parent: 1, role: 'button', name: '付款', bounds: area(400, 600) },
]

const target: AgentTarget = {
  windowId: '1001', processId: 4200, processStartedAt: '133700000000000000', program: 'd:\\inventory\\inventory.exe', signer: 'CN=Sample Software Ltd', digest: null,
}

interface Desk {
  readonly file: string
  /** 换掉假桌面上的几样，助手下一次看就是新的。 */
  change(change: Record<string, unknown>): void
  /** 坐在电脑前的人在做什么：`mouse` 是一直晃鼠标。 */
  person(does: 'mouse' | 'escape' | ''): void
  /** 做过的事。打的字连成一段。 */
  journal(): string[]
}

function createDesk(change: Record<string, unknown> = {}): Desk {
  files += 1
  const file = path.join(folder, `world-${files}.json`)
  const journalFile = path.join(folder, `journal-${files}.txt`)
  writeFileSync(journalFile, '')
  const write = (next: Record<string, unknown>): void => writeFileSync(file, JSON.stringify({ windows: [inventoryWindow()], pictureBytes: 100, controls, journalFile, ...next }))
  // 一开始窗口不在最前面，由助手带过来；后面再改的时候已经在了。
  write(change)
  return {
    file,
    person: (does) => writeFileSync(`${file}.person`, does),
    change: (next) => write({ foreground: { windowId: '1001', processId: 4200 }, ...next }),
    journal: () => readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).reduce<string[]>((lines, line) => {
      const last = lines.at(-1)
      if (last?.startsWith('type ') && line.startsWith('type ')) return [...lines.slice(0, -1), last + line.slice(5)]
      return [...lines, line]
    }, []),
  }
}

function launch(desk: Desk, mode: AgentMode, more: readonly string[] = []): ChildProcess & { stdin: NonNullable<ChildProcess['stdin']>, stdout: NonNullable<ChildProcess['stdout']> } {
  const child = spawn(program, [desk.file, ...(mode === 'operate' ? ['--operate', ...more] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  children.push(child)
  return child
}

function createDeskSession(desk: Desk, before: BeforeWriting = () => undefined): Session {
  return createSession({}, {
    startAgent: ({ mode, ...events }) => startAgentProcess({ ...events, hostProcessId: process.pid, launch: () => interfere(launch(desk, mode), before) }),
  })
}

type BeforeWriting = (op: string, child: ChildProcess) => void

/** What happens between the last look of the main process and the moment the helper hears what to do. */
function interfere(child: ReturnType<typeof launch>, before: BeforeWriting): ReturnType<typeof launch> {
  const { stdin } = child
  const write = stdin.write.bind(stdin) as (line: string) => boolean
  stdin.write = ((line: string) => {
    before((JSON.parse(line) as { op: string }).op, child)
    return write(line)
  }) as typeof stdin.write
  return child
}

function on(reply: DesktopToolReply, name: string, rest: Record<string, unknown> = {}): Record<string, unknown> {
  const ref = reply.text.split('\n').find((line) => line.includes(JSON.stringify(name)) && /^\s*e\d+ /.test(line))?.trim().split(' ')[0]
  if (!ref) throw new Error(`no ${name} in: ${reply.text}`)
  return { snapshot: snapshotOf(reply), ref, ...rest }
}

async function allGone(): Promise<void> {
  await until(() => children.every((child) => child.exitCode !== null || child.signalCode !== null), 'every helper to be gone')
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function codeOf(error: unknown): string {
  return error instanceof AgentError ? error.code : `not an AgentError: ${String(error)}`
}

describe.runIf(program)('the built helper, on a made-up desktop', { timeout: 20_000 }, () => {
  it('goes from the list of programs through the nod and the question to the end', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    expect(desk.journal()).toEqual([])
    const added = await tools.call('click', on(reply, '新增'))
    const typed = await tools.call('type', on(added, '数量', { text: '40', replace: true }))
    expect(typed).not.toHaveProperty('failed')
    const submitting = tools.call('click', on(typed, '提交'))
    expect(await session.shows('confirming')).toMatchObject({ detail: expect.stringContaining('40') })
    expect(desk.journal().join(' ')).not.toContain('提交')
    await session.agree()
    expect(await submitting).not.toHaveProperty('failed')
    const done = desk.journal()
    expect(done[0]).toBe('click 新增')
    expect(done).toContain('type 40')
    expect(done.at(-1)).toBe('click 提交')
    await tools.call('finish', {})
    await allGone()
    // 客户点头以前起的都只能看，点了头才有一个能动手的。
    expect(children.length).toBeGreaterThan(1)
    expect(children.map((child) => child.spawnargs.includes('--operate'))).toEqual(children.map((_, index) => index === children.length - 1))
  })

  it('clicks the very spot of a picture, and knows what button is there', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools } = await session.begin()
    const picture = await tools.call('look', { picture: true })
    // 图是一半大小：窗口在 100、80，两个按钮的中间在 160、115 和 340、615。
    expect(await tools.call('click', { snapshot: snapshotOf(picture), x: 30, y: 17 })).not.toHaveProperty('failed')
    expect(desk.journal()).toEqual(['click 新增'])
    const again = await tools.call('look', { picture: true })
    const clicking = tools.call('click', { snapshot: snapshotOf(again), x: 120, y: 267 })
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“提交”吗？' })
    expect(desk.journal()).toHaveLength(1)
    await session.agree()
    expect(await clicking).not.toHaveProperty('failed')
    expect(desk.journal()).toEqual(['click 新增', 'click 提交'])
  })

  it.each(['销售出库单', '付款单', '回收站'])('does not know what a blank place in a window called %s is, and keeps what was typed for the real question', async (title) => {
    const desk = createDesk({ windows: [inventoryWindow({ title })], controls: [{ ...controls[0], name: title }, ...controls.slice(1)] })
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    await tools.call('type', on(reply, '数量', { text: '40', replace: true }))
    for (let round = 1; round <= 2; round += 1) {
      const picture = await tools.call('look', { picture: true })
      const blank = tools.call('click', { snapshot: snapshotOf(picture), x: 400, y: 210 })
      expect(await session.shows('confirming')).toMatchObject({ question: '认不出要点的是什么，替您点吗？', accept: '点' })
      await session.agree()
      expect(await blank).not.toHaveProperty('failed')
    }
    const submitting = tools.call('click', on(await tools.call('look', {}), '提交'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“提交”吗？', detail: expect.stringContaining('填的字：40') })
    session.press('stop')
    await submitting
  })

  const [button, onIt] = [area(300, 740, 100, 40), area(338, 750, 24, 20)]
  const pictured = (name: string, id = 40, bounds = button): object[] => [{ id, parent: 1, role: 'button', name, bounds }, { id: id + 1, parent: id, role: 'image', name: '', bounds: onIt }]

  it.each([
    { what: 'the button got another name', byPicture: false, was: '删除', now: pictured('删除全部') },
    { what: 'the button got another name', byPicture: true, was: '删除', now: pictured('删除全部') },
    { what: 'another button came to that spot', byPicture: true, was: '删除', now: pictured('删除全部', 50, area(280, 730, 140, 60)) },
    { what: 'a button that says nothing grave got another name', byPicture: false, was: '归档', now: pictured('全部归档') },
    { what: 'another such button came to that spot', byPicture: true, was: '归档', now: pictured('全部归档', 50, area(280, 730, 140, 60)) },
  ])('does not click a picture once $what after the nod, by picture: $byPicture', async ({ byPicture, was, now }) => {
    const desk = createDesk({ controls: [...controls, ...pictured(was)] })
    const session = createDeskSession(desk, (op) => { if (op === 'click') desk.change({ controls: [...controls, ...now] }) })
    const { tools, reply } = await session.begin()
    const place = byPicture ? { snapshot: snapshotOf(await tools.call('look', { picture: true })), x: 125, y: 340 } : on(reply, '')
    const clicking = tools.call('click', place)
    await session.shows('confirming')
    await session.agree()
    expect(await clicking).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(desk.journal()).toEqual([])
  })

  const order = (name: string, amount: string, id = 60): object[] => [
    { id, parent: 1, role: 'data-item', name: 'Order', bounds: area(200, 700, 600, 24) }, { id: id + 1, parent: id, role: 'cell', name: '客户', value: name, bounds: area(200, 700, 100, 24) },
    { id: id + 2, parent: id, role: 'cell', name: '金额', value: amount, bounds: area(300, 700, 100, 24) }, { id: id + 3, parent: id, role: 'button', name: '删除', bounds: area(700, 702, 60, 20) },
  ]

  it.each([
    { what: 'the row says something else', byPicture: false, now: order('李四', '9.00') },
    { what: 'the row says something else', byPicture: true, now: order('李四', '9.00') },
    { what: 'it is the button of the next row', byPicture: true, now: order('张三', '816.00', 80) },
  ])('does not delete once $what after the question, by picture: $byPicture', async ({ byPicture, now }) => {
    for (const moment of ['asked', 'click'] as const) {
      const desk = createDesk({ controls: [...controls, ...order('张三', '816.00')] })
      const scroll = (): void => desk.change({ controls: [...controls, ...now] })
      const session = createDeskSession(desk, (op) => { if (op === moment) scroll() })
      const { tools, reply } = await session.begin()
      const place = byPicture ? { snapshot: snapshotOf(await tools.call('look', { picture: true })), x: 315, y: 316 } : on(reply, '删除')
      const deleting = tools.call('click', place)
      expect(await session.shows('confirming')).toMatchObject({ question: '替您点“张三 816.00”这一行的“删除”吗？' })
      if (moment === 'asked') scroll()
      await session.agree()
      expect(await deleting, moment).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
      expect(desk.journal(), moment).toEqual([])
    }
  })

  it('does not turn cancel into the answer because of the box it is in', async () => {
    const popup = inventoryWindow({ windowId: '1009', windowClass: '#32770', title: '提示', bounds: { x: 300, y: 300, width: 400, height: 200 } })
    const inside = [
      { id: 90, window: '1009', role: 'container', name: '提示', bounds: popup.bounds }, { id: 91, parent: 90, window: '1009', role: 'text', name: '确定要删除这 3 条记录吗？', bounds: area(320, 340, 300, 20) },
      { id: 92, parent: 90, window: '1009', role: 'container', name: 'Panel1', bounds: area(320, 420, 90, 32) }, { id: 93, parent: 92, window: '1009', role: 'text', name: '取消', bounds: area(345, 426, 40, 20) },
      { id: 94, parent: 90, window: '1009', role: 'container', name: '删除', bounds: area(460, 420, 90, 32) }, { id: 95, parent: 94, window: '1009', role: 'text', name: '好了', bounds: area(485, 426, 40, 20) },
    ]
    const desk = createDesk({ popup, controls: [...controls, ...inside] })
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    const cancelling = tools.call('click', on(reply, '取消'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“取消”吗？', accept: '点', refuse: '不点' })
    await session.agree()
    const latest = await cancelling
    expect(latest).not.toHaveProperty('failed')
    expect(desk.journal()).toEqual(['click 取消'])
    const deleting = tools.call('click', on(latest, '好了'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“好了”吗？', accept: '删除', refuse: '不删除' })
    session.press('stop')
    await deleting
    expect(desk.journal()).toHaveLength(1)
  })

  it('does not call the customer because of a row that says it is paid', async () => {
    const row = { id: 40, parent: 1, role: 'list-item', name: '订单 001 张三', bounds: area(300, 740, 300, 40) }
    for (const [words, stopped] of [['已付款', false], ['未付款', false], ['已审核', false], ['去付款', true]] as const) {
      const desk = createDesk({ controls: [...controls, row, { id: 41, parent: 40, role: 'text', name: words, bounds: area(420, 750, 60, 20) }, { id: 42, parent: 40, role: 'cell', name: '张三', bounds: area(310, 750, 40, 20) }] })
      const session = createDeskSession(desk)
      const { tools, reply } = await session.begin()
      const clicking = tools.call('click', on(reply, row.name))
      const paused = until(() => session.view().state.status === 'paused' && session.view().state).catch(() => null)
      const answer = await Promise.race([clicking, paused])
      if (stopped) {
        expect(answer, words).toMatchObject({ status: 'paused', message: '付款请您自己点，好了再继续' })
        session.press('stop')
        await clicking
      } else {
        expect(answer, words).toMatchObject({ failed: true, text: expect.stringContaining('别的格子') })
        // Another part of the same row will do.
        expect(await tools.call('click', on(await tools.call('look', {}), '张三')), words).not.toHaveProperty('failed')
      }
      expect(desk.journal().join(), words).not.toContain('付款')
      tools.end('finished')
      await allGone()
    }
  })

  it('is asked here about everything the helper wants a nod for', { timeout: 60_000 }, async () => {
    const desk = createDesk()
    const agent = await startAgentProcess({ launch: () => launch(desk, 'operate'), hostProcessId: process.pid, onCustomerInput: () => undefined, onGone: () => undefined })
    type Asked = Extract<AgentCommand, { readonly op: 'begin' | 'observe' | 'capture_region' | 'click' }>
    const request = <TOp extends Asked['op']>(op: TOp, params: Extract<Asked, { readonly op: TOp }>['params']) => agent.request({ op, target, params } as Asked) as Promise<AgentPayloadOf<TOp>>
    const popup = inventoryWindow({ windowId: '1009', windowClass: '#32770', title: '提示', bounds: area(100, 640, 1_200, 240) as AgentWindow['bounds'] })
    const counts = new Map<string, number>()
    const wrong: string[] = []
    for (const window of ['1001', '1009']) {
      for (const around of ['付款单', '提交申请', '删除记录', 'Panel1', '确定', '取消订单', '']) {
        for (const kind of ['custom', 'container', 'button', 'list-item']) {
          for (const place of [area(110, 690, 1_000, 180), area(300, 740, 100, 40)]) {
            for (const [role, name] of [['text', '新增'], ['text', '816.00'], ['text', '提交'], ['text', '取消'], ['image', ''], ['custom', ''], ['container', '删除'], ['edit', '备注'], ['cell', '单价'], ['tree-item', '总部'], ['button', '导出']]) {
              const front = window === '1009' ? [{ id: 90, window, role: 'container', name: '提示', bounds: popup.bounds }, { id: 91, parent: 90, window, role: 'text', name: '确定要删除这 3 条记录吗？', bounds: area(120, 650, 300, 20) }] : []
              desk.change({
                ...(front.length > 0 ? { popup } : {}),
                controls: [...controls, ...front, { id: 40, parent: front.length > 0 ? 90 : 1, window, role: kind, name: around, bounds: place }, { id: 41, parent: 40, window, role, name, bounds: area(338, 750, 24, 20) }],
              })
              await request('begin', { pauseOnInput: true })
              const { snapshotId } = await request('capture_region', { maxEdge: 1_600 })
              const at = { snapshotId, x: 125, y: 340 }
              const { control, around: outer, aroundUnread, dialogText, dialogUnread, controlInDialog, controlInTitleBar }: AgentObservation = await request('observe', { at })
              const risk = classifyActionRisk({ type: 'click', count: 1, control, around: outer, aroundUnread, dialogText, dialogUnread, inDialog: controlInDialog, inTitleBar: controlInTitleBar })
              const button = outer && { role: outer.role, name: outer.name }
              const click = (confirmed: AgentConfirmation | null, expected = button): Promise<string> => request('click', { at, count: 1, expect: control && { role: control.role, name: control.name }, around: expected, confirmed }).then(() => 'done', codeOf)
              const expected = risk.level === 'plain' ? ['done'] : risk.level === 'confirm' ? ['needs_confirmation', 'done'] : ['blocked_payment']
              // With another button around it than the one that was judged here, nothing is clicked whatever the nod was for.
              for (const other of [{ role: 'button', name: `${outer?.name}！` } as const, ...(button ? [null] : [])]) {
                const answer = await click(risk.level === 'confirm' ? risk.kind : null, other)
                if (answer !== 'control_changed') wrong.push(`${window} ${kind} ${around} > ${role} ${name}, another button: ${answer}`)
              }
              const before = desk.journal().length
              const answers = [await click(null)]
              if (desk.journal().length !== before + (risk.level === 'plain' ? 1 : 0)) wrong.push(`${window} ${kind} ${around} > ${role} ${name}: ${desk.journal().at(-1)}`)
              if (risk.level === 'confirm') answers.push(await click(risk.kind))
              if (answers.join() !== expected.join()) wrong.push(`${window} ${kind} ${around} > ${role} ${name}: ${answers.join()}, expected ${expected.join()}`)
              counts.set(expected.join(), (counts.get(expected.join()) ?? 0) + 1)
            }
          }
        }
      }
    }
    expect(wrong).toEqual([])
    expect([...counts.values()].every((count) => count > 50), JSON.stringify([...counts])).toBe(true)
    await agent.close()
  })

  it('stops in the middle of a long text, and nothing comes after', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    const typing = tools.call('type', on(reply, '数量', { text: '字'.repeat(1_900) }))
    await until(() => desk.journal().at(-1)?.startsWith('type '), 'the first letters')
    session.press('stop')
    expect(await typing).toMatchObject({ failed: true })
    await allGone()
    const { length } = desk.journal().at(-1) ?? ''
    expect(length).toBeLessThan(1_900)
    await pause(100)
    expect(desk.journal().at(-1)).toHaveLength(length)
  })

  it('looks again after a pause and does not go on with the step that was cut short', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    const typing = tools.call('type', on(reply, '数量', { text: '字'.repeat(1_900) }))
    await until(() => desk.journal().at(-1)?.startsWith('type '), 'the first letters')
    session.press('pause')
    await pause(50)
    const { length } = desk.journal().at(-1) ?? ''
    session.press('resume')
    const answer = await typing
    expect(answer.text).toContain('出库单')
    expect(desk.journal().at(-1)).toHaveLength(length)
    expect(await tools.call('click', on(answer, '新增'))).not.toHaveProperty('failed')
    expect(desk.journal().at(-1)).toBe('click 新增')
  })

  it('does nothing when something came up in front, in between', async () => {
    const popup = inventoryWindow({ windowId: '1009', windowClass: '#32770', title: '提示', bounds: { x: 300, y: 300, width: 300, height: 200 } })
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    desk.change({ popup, controls: [...controls, { id: 9, window: '1009', role: 'container', name: '提示', bounds: area(300, 300, 300, 200) }] })
    const answer = await tools.call('click', on(reply, '新增'))
    expect(answer.text).toContain('前面弹出来一个小窗口')
    desk.change({ cover: [area(0, 0, 3_000, 3_000), { windowId: '7', processId: 7 }] })
    expect(await tools.call('click', on(await tools.call('look', {}), '新增'))).toMatchObject({ failed: true })
    expect(desk.journal()).toEqual([])
  })

  it('stops altogether when the helper no longer sees the mouse and the keyboard', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    desk.change({ deaf: true })
    expect(await tools.call('click', on(reply, '新增'))).toMatchObject({ failed: true })
    expect(await session.activity('stopped')).toMatchObject({ reason: 'failed' })
    await allGone()
  })

  it('hands over to the customer at a password and at paying, and stops at a web page before asking', async () => {
    const desk = createDesk()
    const session = createDeskSession(desk)
    const { tools, reply } = await session.begin()
    void tools.call('click', on(reply, '付款'))
    await session.shows('paused')
    expect(desk.journal()).toEqual([])
    session.press('stop')
    await session.activity('stopped')

    const locked = createDesk({ controls: [...controls, { id: 6, parent: 1, role: 'password', name: '密码', bounds: area(120, 300) }] })
    const second = createDeskSession(locked)
    void openApp(second, second.turn())
    await second.shows('paused')
    expect(locked.journal()).toEqual([])
    second.press('stop')
    await second.activity('stopped')

    const third = createDeskSession(createDesk({ page: true }))
    const web = third.turn()
    expect(await web.call('open', { app: await findAppId(web), task: '录入' })).toMatchObject({ failed: true })
    expect(third.activities.some(({ kind }) => kind === 'request')).toBe(false)
  })

  it('cannot begin when it was started for looking only', async () => {
    const desk = createDesk()
    const agents: AgentProcess[] = []
    for (const mode of ['look', 'operate'] as const) {
      agents.push(await startAgentProcess({ launch: () => launch(desk, mode), hostProcessId: process.pid, onCustomerInput: () => undefined, onGone: () => undefined }))
    }
    const begin = { op: 'begin', target, params: { pauseOnInput: true } } as const
    expect(codeOf(await agents[0].request(begin).catch((error: unknown) => error))).toBe('bad_request')
    await expect(agents[1].request(begin)).resolves.toBeDefined()
    await Promise.all(agents.map((agent) => agent.close()))
    await allGone()
  })

  type Show = (change?: Partial<AgentWindow>, more?: Record<string, unknown>) => void

  /** The real one is only ever run on a machine that is there for it. Here its notepad, its mouse and the person are made up. */
  async function rehearse({ there = false, elevated = false, asked, before = () => undefined }: { there?: boolean, elevated?: boolean, asked?: (what: string, show: Show, desk: Desk) => void, before?: BeforeWriting }) {
    const { runTrial } = createRequire(__filename)('../../native/xm-cu-agent/trial.cjs') as { runTrial(parts: Record<string, unknown>): Promise<boolean> }
    const desk = createDesk({ windows: [], controls: [] })
    const said: string[] = []
    const closed: number[] = []
    let title = ''
    const show: Show = (change = {}, more = {}) => desk.change({
      // Slow keys, so that there is an in-between to stop in.
      keyMs: 4,
      foreground: null,
      windows: [inventoryWindow({ executablePath: 'C:\\Windows\\System32\\notepad.exe', windowClass: 'Notepad', title, productName: '记事本', description: '记事本', elevated, ...change })],
      controls: [
        { id: 1, role: 'container', name: '记事本', bounds: area(100, 80, 1200, 800) },
        { id: 2, parent: 1, role: 'document', name: '文本编辑器', value: title, takesLines: true, bounds: area(100, 120, 1200, 700) },
        { id: 3, parent: 1, role: 'edit', name: '查找', value: '', bounds: area(900, 90, 200) },
      ],
      ...more,
    })
    const passed = await runTrial({
      startAgentProcess, buildProgramIdentity,
      launch: (mode: AgentMode) => interfere(launch(desk, mode, ['--tell-presses']), before),
      killRounds: 6,
      personMs: there ? 5_000 : 300,
      openNotepad(marker: string) {
        title = `${marker}.txt - 记事本`
        show()
      },
      closeNotepad: (processId: number) => closed.push(processId),
      async ask(what: string) {
        asked?.(what, show, desk)
        if (!there) return true
        if (what.includes('最小化')) {
          show({ bounds: { x: -32_000, y: -32_000, width: 160, height: 28 } }, { minimized: true, restoresTo: inventoryWindow().bounds })
        } else {
          desk.person(what.includes('Esc') ? 'escape' : 'mouse')
        }
        return true
      },
      say(line: string) {
        said.push(line)
        if (line === '>>> 停' || line.includes('客户动了鼠标就停') || line.includes('按 Esc 就')) desk.person('')
      },
    })
    const [good, untried, wrong] = ['好', '没试', '不对'].map((mark) => said.filter((line) => line.startsWith(`[${mark}]`)))
    expect(closed).toEqual([4200])
    await allGone()
    return { passed, said, good, untried, wrong, desk }
  }

  it.each([
    { who: 'somebody who does as asked', there: true, elevated: false },
    { who: 'nobody', there: false, elevated: false },
    { who: 'an administrator', there: false, elevated: true },
  ])('runs the script for the test machine from the first line to the last, with $who in front of it', async ({ there, elevated }) => {
    const { passed, said, good, untried, wrong, desk } = await rehearse({ there, elevated })
    if (elevated) {
      expect(wrong).toEqual([expect.stringContaining('普通账号')])
      expect(desk.journal()).toEqual([])
      return
    }
    expect(wrong).toEqual([])
    expect(passed).toBe(true)
    expect(good).toHaveLength(there ? 14 : 10)
    expect(untried).toHaveLength(there ? 0 : 4)
    expect(said.at(-1)).toBe(there ? '都对。' : '试过的都对，4 样没试。')
    expect(good.find((line) => line.includes('Ctrl 不会一直按着'))).toMatch(/按下 Ctrl、没按 A 5/)
    expect([...good, ...untried].find((line) => line.includes('点 200 下'))).toContain('点成 200')
  })

  it.each([
    { asking: '现在动一下鼠标', step: '客户动了鼠标就停' },
    { asking: '现在按一下 Esc', step: '按 Esc 就再也不动' },
  ])('does not put it down as not tried when the helper broke down while it waited: $asking', async ({ asking, step }) => {
    const { passed, said, untried, wrong } = await rehearse({ asked: (what) => { if (what.includes(asking)) children.at(-1)?.kill('SIGKILL') } })
    expect(passed).toBe(false)
    expect(untried.join()).not.toContain(step)
    expect(wrong.find((line) => line.includes(step))).toContain('助手自己没了')
    expect(said.at(-1)).toContain('不对')
  })

  it('takes presses that went astray for wrong when nobody was moving the mouse', async () => {
    // The first click of the two hundred is only half taken.
    const { passed, wrong } = await rehearse({ asked: (what, show) => show({}, what.includes('晃鼠标') ? { accepts: 1 } : {}) })
    expect(wrong).toEqual([expect.stringMatching(/点 200 下.*没看到有人晃.*1/)])
    expect(passed).toBe(false)
  })

  it('puts it down as not tried when somebody began to move the mouse too late', async () => {
    const { passed, untried, wrong } = await rehearse({ asked: (what, show, desk) => {
      // It may still be moving when the next thing is asked for, and then it has to be the window in front.
      show({}, what.includes('晃鼠标') ? { accepts: 1 } : { foreground: { windowId: '1001', processId: 4200 } })
      if (what.includes('晃鼠标')) setTimeout(() => desk.person('mouse'), 700)
    } })
    expect(wrong).toEqual([])
    expect(passed).toBe(true)
    expect(untried.find((line) => line.includes('点 200 下'))).toMatch(/晚了.*自己吞掉 [1-9]/)
  })

  it('does not take its own being busy for a helper that stops too slowly', async () => {
    let [last, stopped] = ['', 0]
    const { passed, wrong } = await rehearse({ before: (op) => {
      if (op === 'abort' && last === 'type_text') {
        stopped += 1
        // Right after the word is out. The helper has long answered when the script gets round to reading it.
        queueMicrotask(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300))
      }
      last = op
    } })
    expect(stopped).toBe(1)
    expect(wrong).toEqual([])
    expect(passed).toBe(true)
  })

  it('does not blame the next step for a helper that broke down in the one before', async () => {
    // One to look, one to operate, one that is broken off on purpose, and the one that comes after it.
    const { passed, good, wrong } = await rehearse({ before: (op, child) => { if (op === 'begin' && children.indexOf(child) === 3) child.kill('SIGKILL') } })
    expect(passed).toBe(false)
    expect(wrong).toEqual([expect.stringContaining('按到一半强行结束助手')])
    expect(good.some((line) => line.includes('管道一断'))).toBe(true)
  })

  it('quits when nobody listens any more, and when it is told nonsense', async () => {
    const losses: AgentLoss[] = []
    const talking = launch(createDesk(), 'operate')
    await startAgentProcess({ launch: () => talking, hostProcessId: process.pid, onCustomerInput: () => undefined, onGone: (loss) => losses.push(loss) })
    talking.stdin.write('{"seq":0}\n')
    await allGone()
    expect(losses).toHaveLength(1)

    // 中间这个程序扮主进程：起助手、报出它的进程号，然后被强行结束。
    const host = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const child = spawn(process.argv[1], [process.argv[2], '--operate'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      console.log(child.pid)
      setInterval(() => undefined, 1000)
    `, program, createDesk().file], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    children.push(host)
    const helperId = Number(await new Promise<string>((resolve) => host.stdout.once('data', (chunk: Buffer) => resolve(chunk.toString()))))
    const isAlive = (): boolean => {
      try {
        return process.kill(helperId, 0)
      } catch {
        return false
      }
    }
    expect(isAlive()).toBe(true)
    host.kill('SIGKILL')
    await until(() => !isAlive(), 'the helper to be gone')
  })
})
