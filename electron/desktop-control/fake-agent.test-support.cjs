'use strict'

/**
 * 假助手：跟真助手讲同样的话，只在用例里用。它不看屏幕、不动鼠标键盘，窗口和控件都是编的。
 *
 * 两种用法：用例里 require 进来，跟主进程那一半接在内存里的管道上；或者当成真的程序起一个，
 * 验证起停、断管道、主进程没了这些事：`node fake-agent.test-support.cjs <怎么坏>`。
 *
 * 真助手动手前会自己再核一遍，它故意不核：主进程漏核了什么，用例里就真的“点”了出去，看得见。
 */

const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')

const sampleWindow = {
  windowId: '1001', processId: 4200, processStartedAt: '133700000000000000',
  executablePath: 'D:\\Inventory\\inventory.exe', bundleId: null, signer: 'CN=Sample Software Ltd', signatureTrusted: true, digest: null,
  originalName: 'inventory.exe', productName: '进销存', description: '进销存管理', companyName: '示例软件',
  windowClass: 'WindowsForms10.Window.8', title: '出库单 - 进销存', bounds: { x: 100, y: 80, width: 1200, height: 800 }, elevated: false,
}

function sampleControl(change) {
  return { ref: 'e1', depth: 1, role: 'button', name: '新增', value: null, enabled: true, focused: false, bounds: { x: 100, y: 100, width: 80, height: 30 }, ...change }
}

/** 用例直接改里面的东西，下一次问到就变了。 */
function createFakeWorld(change = {}) {
  return {
    hello: { protocol: 1, version: '0.1.0', elevated: false, permissions: null },
    windows: [sampleWindow],
    controls: [
      sampleControl({ ref: 'e1', name: '新增' }),
      sampleControl({ ref: 'e2', role: 'edit', name: '数量', value: '1', bounds: { x: 100, y: 200, width: 120, height: 28 } }),
      sampleControl({ ref: 'e3', name: '提交', bounds: { x: 300, y: 600, width: 80, height: 30 } }),
      sampleControl({ ref: 'e4', name: '付款', bounds: { x: 400, y: 600, width: 80, height: 30 } }),
      sampleControl({ ref: 'e5', name: '删除', bounds: { x: 500, y: 600, width: 80, height: 30 } }),
    ],
    /** 问客户之前那一眼：里面有没有网页。 */
    webPage: false,
    /** 盖在 observe 的回答上面的。 */
    seen: {},
    /** 收到过的每一条。 */
    requests: [],
    /** 真的“动了手”的：点、填、按键、滚动。 */
    actions: [],
    /** 收到一条、还没回之前叫，可以改上面这些、可以等；回一个原因就当没做成。 */
    before: null,
    /** 叫停以后，等它好了才回“停好了”。 */
    slowAbort: null,
    /** 收到了不回。 */
    ignore: () => false,
    ...change,
  }
}

const inputOperations = new Set(['click', 'type_text', 'hotkey', 'scroll'])

/** `onAnswered` 在一句回答整个进了管道以后叫，心跳不算。 */
function runFakeAgent({ input, output, world, exit, onAnswered, beatMs = 1_000 }) {
  let held = ''
  let snapshot = 0
  let latest = []
  let running = null
  const beat = beatMs > 0 ? setInterval(() => write({ event: 'beat' }), beatMs) : null

  function write(message) {
    if (!output.destroyed && output.writable) output.write(`${JSON.stringify(message)}\n`, message.seq === undefined ? undefined : onAnswered)
  }

  function describe(request) {
    const { op, target, params } = request
    if (op === 'hello') return { kind: 'hello', ...world.hello }
    if (op === 'list_windows') return { kind: 'windows', windows: world.windows }
    if (op === 'check_window') return { kind: 'window-check', webPage: world.webPage }
    if (op === 'inspect_tree') {
      latest = world.controls
      return { kind: 'tree', snapshotId: `s${snapshot += 1}`, nodes: latest, truncated: false }
    }
    if (op === 'capture_region') return { kind: 'image', snapshotId: `p${snapshot += 1}`, mimeType: 'image/png', width: 1200, height: 800, data: 'iVBORw0KGgoAAAAA' }
    if (op !== 'observe') return { kind: 'ack' }
    const window = world.windows.find(({ windowId }) => windowId === target.windowId) ?? world.windows[0]
    const owner = { windowId: window.windowId, processId: window.processId }
    const at = params.at
    return {
      kind: 'observation', window, popup: null, foreground: owner, owner: at ? owner : null, session: 'unlocked', passwordVisible: false, fileDialog: false,
      minimized: false, webAddress: null, control: at && at.ref ? world.controls.find(({ ref }) => ref === at.ref) ?? null : null, around: null, unnamedBetween: false, aroundUnread: false, row: null,
      rowDigest: world.seen.row ? createHash('sha256').update(world.seen.row).digest('hex').slice(0, 32) : null,
      focused: world.controls.find(({ focused }) => focused) ?? null, dialogText: null, dialogUnread: false, controlInDialog: false, focusedInDialog: false, controlInTitleBar: false, ...world.seen,
    }
  }

  async function answer(request) {
    const { seq, id, op } = request
    world.requests.push(request)
    if (world.ignore(request)) return
    if (op === 'abort') {
      if (running) running.aborted = true
      const interrupted = running
      if (interrupted) write({ seq: interrupted.seq, id: interrupted.id, ok: false, code: 'aborted' })
      running = null
      if (world.slowAbort) await world.slowAbort
      write({ seq, id, ok: true, payload: { kind: 'ack' } })
      return
    }
    const current = { seq, id, aborted: false }
    running = current
    const code = await world.before?.(request)
    if (current.aborted) return
    running = null
    if (code) {
      write({ seq, id, ok: false, code })
      return
    }
    if (inputOperations.has(op)) world.actions.push(request)
    write({ seq, id, ok: true, payload: describe(request) })
  }

  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    held += chunk
    const lines = held.split('\n')
    held = lines.pop() ?? ''
    for (const line of lines) void answer(JSON.parse(line))
  })
  // 管道断了就是主进程没了，不许自己留下来。
  input.on('end', () => {
    clearInterval(beat)
    exit()
  })
  return {
    customerInput: (escape = false) => write({ event: 'customer_input', escape }),
    raw: (text) => output.write(text),
    stop: () => clearInterval(beat),
  }
}

/** 接在内存管道上的那种，长得像 `child_process.spawn` 回来的东西。 */
function createFakeAgentChild(world, options = {}) {
  const child = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let exited = false
  function exit() {
    if (exited) return
    exited = true
    agent.stop()
    stdout.end()
    setImmediate(() => child.emit('exit'))
  }
  const agent = runFakeAgent({ input: stdin, output: stdout, world, exit, ...options })
  return Object.assign(child, {
    stdin, stdout, agent,
    hasExited: () => exited,
    /** 自己突然没了。 */
    die: exit,
    kill: () => { exit(); return true },
  })
}

module.exports = { createFakeWorld, createFakeAgentChild, runFakeAgent }

if (require.main === module) {
  const mode = process.argv[2] ?? 'normal'
  const world = createFakeWorld()
  if (mode === 'deaf') world.ignore = ({ op }) => op !== 'hello'
  if (mode === 'slow') world.before = ({ op }) => (op === 'observe' ? new Promise(() => undefined) : undefined)
  if (mode === 'dies') world.before = ({ op }) => { if (op === 'observe') process.exit(3) }
  // 主进程那一半忙着、读不了管道的时候，从它给的文件有多长看得出回答到了几句。
  const onAnswered = mode === 'counted' ? () => process.stderr.write('.') : undefined
  const agent = runFakeAgent({ input: process.stdin, output: process.stdout, world, exit: () => process.exit(0), onAnswered, beatMs: mode === 'quiet' ? 0 : 100 })
  if (mode === 'garbage') setTimeout(() => agent.raw('oops\n'), 200)
}
