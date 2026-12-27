// 在专门的测试机上拿真助手操作一个记事本：点得准不准、字填得对不对、停不停得住。它会真的动那台机器的鼠标键盘。
//
// 只操作它自己开的那个记事本；开之前要是已经有记事本开着，就不试。要什么样的机器、看什么，见 docs/1.0/20-desktop-control.md 第 11 节。
//
//   npx tsc -p tsconfig.electron.json
//   node native/xm-cu-agent/trial.cjs <xm-cu-agent.exe> --this-is-a-test-machine [--save-picture <图.png>]
'use strict'

const { spawn, spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')

function pause(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** 到点了还没有就给 `null`。 */
async function waitFor(read, ms) {
  for (const began = Date.now(); Date.now() - began < ms; await pause(100)) {
    const found = await read()
    if (found) return found
  }
  return null
}

async function until(read, ms, what) {
  const found = await waitFor(read, ms)
  check(found, `等了 ${ms / 1000} 秒：${what}`)
  return found
}

/** 等到不满一毫秒的地方。叫停要停在两下按键中间，差一毫秒就错过了。 */
async function pauseExactly(ms) {
  for (const began = performance.now(); performance.now() - began < ms;) await new Promise((resolve) => { setImmediate(resolve) })
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * 一样样试过去，一样不对接着试下一样，给回有没有全对。
 * `ask` 请旁边的人动一下手。知道没有人就给 `false`；给 `true` 的等 `personMs`，没看到有人动，那几样也记成没试，不算不对。
 * `launch` 起助手时，操作的那种要带上 `--tell-presses`，错误输出接成管道：叫停停在哪一下，只有助手自己数得出来。
 */
async function runTrial({ startAgentProcess, buildProgramIdentity, launch, openNotepad, closeNotepad, savePicture, ask, say, stopRounds = 300, killRounds = 30, personMs = 30_000 }) {
  const marker = `xm-trial-${randomBytes(4).toString('hex')}`
  const seen = { inputs: [], losses: [] }
  const children = []
  let failed = 0
  let skipped = 0
  let own = null

  /** 脚本分不清“没有人动”和“动了没看见”，所以写清楚，让动过手的人自己对一下。 */
  const nobody = (what) => ({ untried: `等了 ${personMs / 1000} 秒，没看到${what}。要是真的动过，就是不对，照实记下来` })

  async function step(name, run) {
    try {
      const note = await run()
      // 等不到人动手，也可能是助手早就崩了。它自己没了，这一样怎么都不算对。
      check(seen.losses.length === 0, `助手自己没了：${seen.losses.join('，')}`)
      const untried = note === false || note?.untried
      const detail = typeof note === 'string' ? note : note?.untried
      if (untried) skipped += 1
      say(`[${untried ? '没试' : '好'}] ${name}${detail ? `：${detail}` : ''}`)
      return true
    } catch (error) {
      failed += 1
      say(`[不对] ${name}：${error.code ?? error.message}`)
      return false
    }
  }
  /** `ends` 是故意要它没的。别的没了都是出了事。 */
  function start(mode, { ends = false } = {}) {
    return startAgentProcess({
      launch() {
        const child = launch(mode)
        children.push(child)
        return child
      },
      hostProcessId: process.pid, onCustomerInput: (escape) => seen.inputs.push(escape), onGone: (loss) => { if (!ends) seen.losses.push(loss) },
    })
  }
  const isNotepad = (window) => /\\notepad\.exe$/i.test(window.executablePath)
  const list = async (agent) => (await agent.request({ op: 'list_windows', params: {} })).windows.filter(isNotepad)

  async function findOwn() {
    const agent = await start('look')
    try {
      const others = await list(agent)
      check(others.length === 0, '已经有记事本开着，先自己存好关掉，这里不碰别人的')
      openNotepad(marker)
      own = await until(async () => (await list(agent)).find(({ title }) => title.includes(marker)), 15_000, '没有等到自己开的那个记事本')
      say(`记事本：${own.executablePath}，签名 ${own.signatureTrusted ? own.signer : '没有，认校验值'}，管理员权限 ${own.elevated === null ? '读不出来' : own.elevated ? '有' : '没有'}`)
      check(own.elevated === false, '不是用普通账号跑的，助手不会动手。换成普通账号，见做法页第 11 节')
      const identity = buildProgramIdentity({ platform: 'win32', ...own })
      check(identity, '认不出是哪个软件')
      const { program, signer, digest } = identity
      const target = { windowId: own.windowId, processId: own.processId, processStartedAt: own.processStartedAt, program, signer, digest }
      const { webPage } = await agent.request({ op: 'check_window', target, params: {} })
      check(webPage === false, `里面有没有网页：${webPage === null ? '看不清' : '有'}`)
      const refused = await agent.request({ op: 'begin', target, params: { pauseOnInput: true } }).then(() => null, (error) => error.code)
      check(refused === 'bad_request', '只能看的助手居然能开始')
      return target
    } finally {
      await agent.close()
    }
  }

  /** 助手每送一次，就在错误输出里说一声放过去了几下“按下”。 */
  function readPresses(child) {
    const told = []
    let rest = ''
    child.stderr?.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()
      for (const line of lines) {
        const [, pressed, presses] = /^pressed (\d+)\/(\d+)$/.exec(line.trim()) ?? []
        if (presses) told.push({ pressed: Number(pressed), presses: Number(presses) })
      }
    })
    return told
  }

  function drive(agent, target) {
    const request = (op, params) => agent.request({ op, target, params })
    const observe = (at = null) => request('observe', { at })
    const tree = () => request('inspect_tree', { maxNodes: 800, maxDepth: 40 })
    async function find(roles) {
      const { snapshotId, nodes } = await tree()
      const control = nodes.find(({ role, enabled }) => roles.includes(role) && enabled)
      check(control, `没有读到${roles.join('、')}`)
      return { control, at: { snapshotId, ref: control.ref }, expect: { role: control.role, name: control.name } }
    }
    /** 看好光标在哪，给回真正去按的那一步。 */
    async function prepareKeys(keys) {
      await tree()
      const { focused } = await observe()
      return () => request('hotkey', { keys, expect: focused && { role: focused.role, name: focused.name }, confirmed: null }).then(() => 'done', (error) => error.code)
    }
    const press = async (keys) => (await prepareKeys(keys))()
    return { request, observe, tree, find, prepareKeys, press }
  }

  async function operate(target) {
    const agent = await start('operate')
    const told = readPresses(children.at(-1))
    const { request, observe, tree, find, prepareKeys, press } = drive(agent, target)

    await step('最小化着也放得回来，不会藏没了', async () => {
      if (!await ask('把那个记事本最小化')) return false
      if (!await waitFor(async () => (await list(agent)).some(({ windowId, bounds }) => windowId === target.windowId && bounds.x < -10_000), personMs)) return nobody('它最小化')
      await request('begin', { pauseOnInput: false })
      const { window } = await until(async () => {
        const seen = await observe()
        return !seen.minimized && seen.foreground?.windowId === target.windowId ? seen : null
      }, 3_000, '它没有回到最前面。看看任务栏上还有没有它')
      check(window.bounds.x > -10_000 && window.bounds.width > 100, `放回来的位置不对：${JSON.stringify(window.bounds)}`)
    })
    await step('开始，窗口到了最前面', async () => {
      await request('begin', { pauseOnInput: true })
      await until(async () => (await observe()).foreground?.windowId === target.windowId, 20_000, '没到最前面。请点一下那个记事本')
    })
    await step('一次写进两行，前面的字还在', async () => {
      const { at, expect } = await find(['document'])
      await request('type_text', { at, text: '\n第二行，*试*\n第三行 😀', replace: false, expect, confirmed: null })
      const { control } = await find(['document'])
      for (const part of [marker, '第二行，*试*', '第三行 😀']) check(control.value?.includes(part), `读回来少了“${part}”：${control.value}`)
    })
    await step('照图里的位置点', async () => {
      const { control: { bounds } } = await find(['document'])
      const picture = await request('capture_region', { maxEdge: 1600 })
      savePicture?.(Buffer.from(picture.data, 'base64'))
      const { window } = await observe()
      const scale = picture.width / window.bounds.width
      const at = {
        snapshotId: picture.snapshotId,
        x: Math.round((bounds.x + bounds.width / 2 - window.bounds.x) * scale), y: Math.round((bounds.y + bounds.height / 2 - window.bounds.y) * scale),
      }
      const { control, around } = await observe(at)
      check(control?.role === 'document', `图里那个位置读到的是 ${control?.role ?? '没有东西'}`)
      await request('click', { at, count: 1, expect: { role: control.role, name: control.name }, around: around && { role: around.role, name: around.name }, confirmed: null })
      return `图 ${picture.width}×${picture.height}，窗口 ${window.bounds.width}×${window.bounds.height}`
    })
    await step('全选，再换成别的字', async () => {
      await tree()
      const { focused } = await observe()
      await request('hotkey', { keys: 'ctrl+a', expect: focused && { role: focused.role, name: focused.name }, confirmed: null })
      const { at, expect } = await find(['document'])
      await request('type_text', { at, text: `${marker} 换过了`, replace: true, expect, confirmed: null })
      const { control } = await find(['document'])
      check(control.value?.trim() === `${marker} 换过了`, `读回来是：${control.value}`)
    })
    await step('一个字一个字敲到一半叫停', async () => {
      await tree()
      const { focused } = await observe()
      await request('hotkey', { keys: 'ctrl+f', expect: focused && { role: focused.role, name: focused.name }, confirmed: null })
      const { at, expect } = await until(() => find(['edit']).catch(() => null), 5_000, '没有读到查找的框')
      const typing = request('type_text', { at, text: Array.from({ length: 480 }, (_, index) => String(index).padStart(4, '0')).join(''), replace: true, expect, confirmed: null }).then(() => 'done', (error) => error.code)
      await pause(400)
      const began = Date.now()
      await agent.abort()
      const took = Date.now() - began
      check(await typing === 'aborted', '没有停在半路')
      await pause(100)
      const right = (await find(['edit'])).control.value
      await pause(500)
      const later = (await find(['edit'])).control.value
      check(right && right === later, `停了以后还在变：${right} → ${later}`)
      // 0.1 秒没回的已经被强行结束，上面那一眼就看不成。花了多久只写出来：脚本自己忙住的那一会儿也数在里面。
      return `停下来花了 ${took} 毫秒，最后写到 ${right.slice(-8)}`
    })
    await step('按 Ctrl+A 按到一半叫停，Ctrl 不会一直按着', async () => {
      const places = { 还没走到按键: 0, '走到了，一下没按': 0, '按下 Ctrl、没按 A': 0, 两下都按了: 0, 数不出来: 0 }
      const middle = '按下 Ctrl、没按 A'
      // 围着“刚好在按”的那一刻来回挪：停早了就晚一点，停晚了就早一点，越挪越细。
      let [wait, move, early] = [0, 8, true]
      let rounds = 0
      for (; rounds < stopRounds && places[middle] < 5; rounds += 1) {
        // 这里只看键，不让旁边的人碰一下鼠标就停。做满 200 步助手会停下来等主进程再说一次开始。
        if (rounds % 80 === 0) await request('begin', { pauseOnInput: false })
        const pressKeys = await prepareKeys('ctrl+a')
        told.length = 0
        const pressing = pressKeys()
        await pauseExactly(wait)
        await agent.abort()
        const answer = await pressing
        // Ctrl、Shift、鼠标左右键有一个按着的时候，助手自己就不肯再按。
        const after = await press('end')
        check(after === 'done', `第 ${rounds + 1} 次以后再按别的键：${after}`)
        // 后面那个 End 只有一下，等它也说了，前面那一次的就到齐了。
        const complete = await waitFor(() => told.some(({ presses }) => presses === 1), 1_000)
        const sent = told.find(({ presses }) => presses === 2)
        const place = !complete ? '数不出来' : !sent ? '还没走到按键' : ['走到了，一下没按', middle, '两下都按了'][sent.pressed]
        check(sent?.pressed === 2 || answer === 'aborted', `第 ${rounds + 1} 次停在“${place}”，回的却是：${answer}`)
        places[place] += 1
        const tooEarly = !sent || sent.pressed === 0
        if (tooEarly !== early) move = Math.max(move / 2, 0.05)
        early = tooEarly
        wait = Math.max(0, wait + (tooEarly ? move : -move))
      }
      const counts = `${rounds} 次里：${Object.entries(places).filter(([, count]) => count).map(([place, count]) => `${place} ${count}`).join('，')}`
      return places[middle] ? counts : { untried: `${counts}。一次都没停在两下中间，不算验过` }
    })
    await step('一边晃鼠标一边点 200 下，不会点到别处', async () => {
      // 助手只在“客户一动就停”的时候才报有人动了。前后各看一眼，确实有人一直在晃，中间那 200 下才算数。
      const isShaking = async (ms) => {
        await request('begin', { pauseOnInput: true })
        seen.inputs.length = 0
        const moved = await waitFor(() => seen.inputs.includes(false), ms)
        await request('begin', { pauseOnInput: false })
        return moved
      }
      if (!await ask('一直轻轻晃鼠标，晃到说“停”为止')) return false
      const shaken = await isShaking(personMs)
      const answers = {}
      for (let count = 0; count < 200; count += 1) {
        const { at, expect } = await find(['document'])
        const code = await request('click', { at, count: 1, expect, around: null, confirmed: null }).then(() => '点成', (error) => error.code)
        answers[code] = (answers[code] ?? 0) + 1
        check(['点成', 'input_rejected', 'customer_input'].includes(code), `第 ${count + 1} 下：${code}`)
      }
      const strange = (answers.input_rejected ?? 0) + (answers.customer_input ?? 0)
      // 前面没看到有人晃，也可能是晃得晚了。最后再看一眼：有人在晃的，那几下就是他挪的，不能算助手不对。
      const stillShaken = (shaken || strange > 0) && await isShaking(3_000)
      say('>>> 停')
      // 听到“停”手才停下来。等一等，别把这一阵晃的算进下一样。
      if (stillShaken) await pause(1_000)
      check(answers['点成'], '一下都没点成')
      check(shaken || !strange || stillShaken, `没看到有人晃鼠标，却有 ${strange} 下没点成，像是中间被人挪走、手上按着键：${JSON.stringify(answers)}`)
      const { window, popup } = await observe()
      check(popup === null && window.windowId === target.windowId, '点着点着冒出来别的窗口')
      // `input_rejected` 就是“挪”和“按下”之间真的插进来过别人的，被自己吞掉了。
      const counts = `点成 ${answers['点成']}，中间被人挪走、自己吞掉 ${answers.input_rejected ?? 0}，手上按着键 ${answers.customer_input ?? 0}`
      if (shaken && stillShaken) return counts
      return { untried: `${shaken ? '没有一直晃到说“停”' : stillShaken ? '开始晃得晚了' : '没看到有人晃鼠标'}，不算验过。${counts}` }
    })
    await step('客户动了鼠标就停', async () => {
      await request('begin', { pauseOnInput: true })
      seen.inputs.length = 0
      if (!await ask('现在动一下鼠标')) return false
      if (!await waitFor(() => seen.inputs.includes(false), personMs)) return nobody('有人动鼠标')
      const { at, expect } = await find(['edit', 'document'])
      const code = await request('type_text', { at, text: '不该写进去', replace: false, expect, confirmed: null }).then(() => 'done', (error) => error.code)
      check(code === 'customer_input', `还接着做：${code}`)
      await observe()
    })
    await step('按 Esc 就再也不动', async () => {
      if (!await ask('现在按一下 Esc')) return false
      if (!await waitFor(() => seen.inputs.includes(true), personMs)) return nobody('有人按 Esc')
      const code = await observe().then(() => 'done', (error) => error.code)
      check(code === 'aborted', `还接着做：${code}`)
    })
    await step('从头到尾，助手没有自己退掉', () => pause(500))
    await agent.close()
    // 往下换新的助手，各算各的。
    seen.losses.length = 0
  }

  /** 助手被强行结束时，自己什么都来不及做。换一个新的来看有没有键还按着。一次只留一个：两个会互相吞掉对方的按键。 */
  async function killHalfway(target) {
    await step('按到一半强行结束助手，Ctrl、Shift、鼠标左键都不会一直按着', async () => {
      const kinds = ['ctrl+a', 'shift+end', '点一下']
      for (let round = 0; round < killRounds; round += 1) {
        const kind = kinds[round % kinds.length]
        const victim = await start('operate', { ends: true })
        const child = children.at(-1)
        const { request, find, prepareKeys } = drive(victim, target)
        await request('begin', { pauseOnInput: false })
        const prepare = async () => {
          if (kind !== '点一下') return prepareKeys(kind)
          const { at, expect } = await find(['document'])
          return () => request('click', { at, count: 1, expect, around: null, confirmed: null }).then(() => 'done', (error) => error.code)
        }
        // 先完整做一遍，量出要多久，再围着快做完的那一段下手。
        const act = await prepare()
        const began = performance.now()
        check(await act() === 'done', `第 ${round + 1} 次，${kind} 本来就做不成`)
        const took = performance.now() - began
        const again = await prepare()
        const acting = again()
        await pauseExactly(took * (0.6 + 0.5 * round / killRounds))
        child.kill('SIGKILL')
        await acting
        await until(() => child.exitCode !== null || child.signalCode !== null, 2_000, '强行结束以后它还在')
        await victim.close()

        const next = await start('operate')
        try {
          const { request: ask, press } = drive(next, target)
          await ask('begin', { pauseOnInput: false })
          const after = await press('end')
          check(after === 'done', after === 'customer_input' ? `第 ${round + 1} 次（${kind}）以后，有键或者鼠标键一直按着。每个都按一下再放开` : `第 ${round + 1} 次（${kind}）以后再按别的键：${after}`)
        } finally {
          await next.close()
        }
      }
      return `${killRounds} 次都没有。停在哪一下数不出来，人再按一下字母键、动一下鼠标看看`
    })
    // 换上来看按键的那个要是没了，上面已经算过不对，不带到下一样去。
    seen.losses.length = 0
  }

  let target = null
  await step('只看：认出自己开的记事本，里面没有网页', async () => { target = await findOwn() })
  if (target) {
    await operate(target)
    await killHalfway(target)
  }
  await step('管道一断，助手自己就退', async () => {
    const agent = await start('operate', { ends: true })
    const child = children.at(-1)
    child.stdin.end()
    await until(() => child.exitCode !== null || child.signalCode !== null, 2_000, '它还在')
    await agent.close()
  })
  if (own) closeNotepad(own.processId)
  const missing = skipped === 0 ? '' : `${skipped} 样没试。`
  say(failed > 0 ? `${failed} 样不对。${missing}` : missing ? `试过的都对，${missing}` : '都对。')
  return failed === 0
}

module.exports = { runTrial }

async function main([program, permission, pictureOption, pictureFile]) {
  if (process.platform !== 'win32' || !program || permission !== '--this-is-a-test-machine') {
    console.error('这会真的动鼠标键盘，只在专门的测试机上跑。写法见文件开头。')
    process.exitCode = 2
    return
  }
  const compiled = path.join(__dirname, '..', '..', 'dist-electron', 'desktop-control')
  const { startAgentProcess } = require(path.join(compiled, 'agent-process.js'))
  const { buildProgramIdentity } = require(path.join(compiled, 'program-identity.js'))
  const folder = mkdtempSync(path.join(tmpdir(), 'xm-cu-trial-'))
  try {
    const passed = await runTrial({
      startAgentProcess, buildProgramIdentity,
      launch: (mode) => spawn(path.resolve(program), mode === 'operate' ? ['--operate', '--tell-presses'] : [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: path.dirname(path.resolve(program)) }),
      openNotepad(marker) {
        const file = path.join(folder, `${marker}.txt`)
        writeFileSync(file, marker)
        spawn(path.join(process.env.SystemRoot, 'System32', 'notepad.exe'), [file], { stdio: 'ignore', detached: true }).unref()
      },
      // 只关自己开的那一个：开始之前核过没有别的记事本。
      closeNotepad: (processId) => spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(processId), '/F'], { stdio: 'ignore' }),
      savePicture: pictureOption === '--save-picture' && pictureFile ? (picture) => writeFileSync(pictureFile, picture) : undefined,
      async ask(what) {
        console.log(`>>> ${what}，30 秒以内`)
        return true
      },
      say: console.log,
    })
    process.exitCode = passed ? 0 : 1
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

if (require.main === module) void main(process.argv.slice(2))
