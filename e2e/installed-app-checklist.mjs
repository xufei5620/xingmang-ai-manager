// 拿装好的那份程序代码照装机单子点一遍，专挑容易出事的：装工具装到一半断网和取消、写一半的字、
// 画布强行结束和换回备份、坏图片、提示里点名的页和按钮。平常那条路在 installed-app-walk.mjs。
//
//   node e2e/installed-app-checklist.mjs --resources <装好的 resources 目录> --tools <装着真 codex、claude 的目录> \
//     [--only install,drafts,canvas,files,prompts] [--out output/installed-app/checklist]
//
// 账号站和模型都是假的（verify-app-fixture.cjs）。只有「装工具」那一段真连 npm 官方源和几个下载地址，
// 所以那一段不放进随合并必过的检查里，只在手动点的那一次跑。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { greeting, openApplication, prepareSandbox, projectRoot, signIn, waitVisible } from './installed-app-session.mjs'
import { createSmokeRuntime } from './smoke-runtime.mjs'

const require = createRequire(import.meta.url)
const { parseOptions } = require('../scripts/installed-app-support.cjs')
const { buildImageAnswer } = require('./verify-app-fixture.cjs')

const options = parseOptions(process.argv.slice(2), ['--resources', '--tools', '--only', '--out'])
if (!options['--resources'] || !options['--tools']) throw new Error('用法：--resources <装好的 resources 目录> --tools <目录> [--only 段,段] [--out 目录]')
const tools = path.resolve(options['--tools'])
const out = path.resolve(options['--out'] ?? path.join(projectRoot, 'output/installed-app/checklist'))
const only = options['--only']?.split(',')
const chatAnswer = '你好，我可以帮你写代码、改文件、整理资料。'

const runtime = createSmokeRuntime({ name: 'installed-app-checklist', totalBudgetMs: 28 * 60_000 })
const { stepBudgetMs, progress, withDeadline, run } = runtime
const results = []
const appRoot = path.join(path.resolve(options['--resources']), 'app.asar')
let shots = 0
let current = null

/** 一条过没过都接着走下一条；`note` 是给人看的那句，写清看到了什么。 */
async function check(name, body) {
  progress(name)
  try {
    results.push({ name, passed: true, note: await body() })
  } catch (error) {
    if (current) {
      await capture(current, `没过-${name}`)
      await describeScreen(current)
      // 没过的那一步可能留着菜单、弹窗，别挡住下一步。
      await current.keyboard.press('Escape').catch(() => undefined)
      await current.keyboard.press('Escape').catch(() => undefined)
    }
    results.push({ name, passed: false, note: error.message.split('\n').slice(0, 6).join(' ') })
    process.stderr.write(`${error.stack}\n`)
  }
}

async function capture(page, name) {
  shots += 1
  const file = path.join(out, `${String(shots).padStart(2, '0')}-${name}.png`)
  await withDeadline(`screenshot ${name}`, stepBudgetMs, () => page.screenshot({ path: file, animations: 'disabled' })).catch(() => undefined)
}

/** 没过的时候把屏幕上的字和几家工具的状态写进日志：截图要另外下载，日志当场就看得到。 */
async function describeScreen(page) {
  await withDeadline('describe', 30_000, async () => {
    process.stderr.write(`屏幕上：${oneLine(await page.evaluate(() => document.body.innerText)).slice(0, 700)}\n`)
    const answer = await page.evaluate(() => window.xingmangUi.chat.listProviders())
    process.stderr.write(`工具状态：${answer.ok ? answer.data.providers.map(({ id, availability, unavailableReason }) => `${id} ${availability} ${unavailableReason ?? ''}`).join('；') : JSON.stringify(answer.error)}\n`)
  }).catch((error) => process.stderr.write(`看不到屏幕：${error.message}\n`))
}

/** 运行日志本来就脱敏；只挑出错和装工具的几行。 */
async function printLog(file) {
  const lines = (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter((line) => /"level":"(error|warn)"|cli\.install|cli\.execution-mode|agents\.|first_run|native-chat/.test(line))
  for (const line of lines.slice(-60)) process.stderr.write(`日志 ${line.slice(0, 420)}\n`)
}

/** 一段用一台「新电脑」：自己的用户目录和数据目录，用完就删。 */
async function withComputer(section, launch, body) {
  if (only && !only.includes(section)) return
  const profile = await prepareSandbox()
  const resultsBefore = results.length
  await fs.mkdir(path.join(profile.userHome, 'Documents'))
  await fs.mkdir(path.join(profile.userHome, 'Pictures'))
  const computer = {
    profile,
    session: null,
    get page() { return this.session.page },
    async open(fixture = {}) {
      this.session = await openApplication(profile, { appRoot, ...launch, fixture: { chatAnswer, packagedOutput: true, ...launch.fixture, ...fixture } }, runtime)
      current = this.session.page
      return current
    },
    async reopenAfterKill() {
      await this.session.kill()
      await this.open()
      assert.ok(await waitVisible(this.page.getByText(greeting), 60_000), '强行结束以后再打开，没到首页')
      await this.page.waitForTimeout(2_000)
    },
  }
  try {
    await computer.open()
    await waitVisible(computer.page.getByRole('region', { name: '账号登录' }), 60_000)
    await signIn(computer.page)
    await computer.page.waitForTimeout(2_000)
    await body(computer)
  } catch (error) {
    results.push({ name: `${section}：没走下去`, passed: false, note: error.message.split('\n')[0] })
    process.stderr.write(`${error.stack}\n`)
    if (computer.session) await capture(computer.page, `${section}-没走下去`)
  } finally {
    await computer.session?.close().catch(() => undefined)
    if (results.slice(resultsBefore).some(({ passed }) => !passed)) await printLog(path.join(profile.userData, 'logs', 'runtime.jsonl'))
    await fs.copyFile(path.join(profile.userData, 'logs', 'runtime.jsonl'), path.join(out, `${section}-runtime.jsonl`)).catch(() => undefined)
    await fs.rm(profile.sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined)
  }
}

async function openPage(page, name) {
  await page.getByRole('button', { name, exact: true }).first().click()
  await page.waitForTimeout(700)
}

function oneLine(text) {
  return text.replace(/\s*\n+\s*/g, ' ').trim()
}

/** 几秒内冒出来过的提示，一条不漏。 */
async function collectToasts(page, forMs = 5_000) {
  const seen = new Set()
  const until = Date.now() + forMs
  while (Date.now() < until) {
    for (const text of await page.locator('.xm-toast').allInnerTexts()) seen.add(oneLine(text))
    await page.waitForTimeout(150)
  }
  return [...seen]
}

// ── 装工具 ────────────────────────────────────────────────────────────────

/** npm 自己连网，断开星芒的网它不知道。让它走这个只放行、能一把掐断的本机代理。 */
async function startCuttableProxy() {
  const outer = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null
  const open = new Set()
  let cut = false
  let used = 0
  const server = http.createServer((_request, response) => { response.writeHead(405).end() })
  server.on('connect', (request, client, head) => {
    client.on('error', () => undefined)
    used += 1
    if (cut) return client.destroy()
    const [host, port] = request.url.split(':')
    const upstream = outer ? net.connect(Number(outer.port), outer.hostname) : net.connect(Number(port), host)
    for (const socket of [client, upstream]) {
      open.add(socket)
      socket.on('close', () => { open.delete(socket); client.destroy(); upstream.destroy() })
    }
    upstream.on('error', () => client.destroy())
    upstream.once('connect', () => {
      if (outer) upstream.write(`CONNECT ${request.url} HTTP/1.1\r\nHost: ${request.url}\r\n\r\n`)
      else client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      client.pipe(upstream)
      upstream.pipe(client)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    address: `127.0.0.1:${server.address().port}`,
    used: () => used,
    setCut(value) {
      cut = value
      if (cut) for (const socket of [...open]) socket.destroy()
    },
    close() { for (const socket of open) socket.destroy(); server.close() },
  }
}

function agentCard(page, name) {
  return page.getByRole('article', { name, exact: true })
}

/** 「AI 智能体」那一页上这一家写着什么。 */
async function readAgent(page, name) {
  await openPage(page, 'AI 智能体')
  return oneLine(await agentCard(page, name).innerText()).replace(name, '').trim()
}

/** 首页选着这一家时，菜单和底边那一条写着什么。 */
async function readHome(page, name) {
  await openPage(page, '首页')
  await page.locator('.composer button.provider').first().click()
  const row = page.getByRole('menuitemradio', { name })
  const menu = oneLine(await row.innerText())
  // 已经选着、又没装好的这一家点不动，关掉菜单就行。
  if (await row.isEnabled()) await row.click()
  else await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  return { menu, bar: oneLine(await page.locator('.composer').first().innerText()) }
}

/** 盯着卡片上的字，变一次记一次，直到 `done`。 */
async function watchAgent(page, name, done, budgetMs) {
  const seen = []
  const until = Date.now() + budgetMs
  while (Date.now() < until) {
    const text = oneLine(await agentCard(page, name).innerText()).replace(name, '').trim()
    if (text !== seen.at(-1)) seen.push(text)
    if (done(text)) return seen
    await page.waitForTimeout(60)
  }
  throw new Error(`等了 ${budgetMs / 1000} 秒没等到：${seen.join(' → ')}`)
}

const busy = /正在|等待|排队/

async function installSection() {
  const proxy = await startCuttableProxy()
  try {
    proxy.setCut(true)
    await withComputer('install', { fixture: { toolDownloads: false, downloadProxy: proxy.address, press: ['继续安装'] } }, async (computer) => {
      const { page, session } = computer
      const install = (name) => agentCard(page, name).getByRole('button', { name: /^(安装|重试)/ }).first().click()
      const describe = async (name) => {
        const agent = await readAgent(page, name)
        const home = await readHome(page, name)
        return { agent, home, text: `「AI 智能体」写“${agent}”，首页菜单写“${home.menu}”，首页底边写“${home.bar}”` }
      }
      // 第一次登录会自己开始装，这时网是断的，等它停下来再一条条走。
      await check('装工具：刚登录就断着网，自动安装停下以后两页都说没装', async () => {
        await openPage(page, 'AI 智能体')
        await watchAgent(page, 'Codex', (text) => !busy.test(text), 180_000)
        // 以管理员身份开着的，要点过一次「安装」、在系统的框里点「继续安装」才开始。
        if (/^安装/.test(await readAgent(page, 'Codex'))) {
          await install('Codex')
          await page.waitForTimeout(3_000)
          await watchAgent(page, 'Codex', (text) => !busy.test(text), 180_000)
        }
        const state = await describe('Codex')
        const dialogs = await session.dialogs()
        if (dialogs.length > 0) state.text += `；系统的框：${dialogs.join('；')}`
        await capture(page, '没装过-首页')
        assert.match(state.agent, /安装|重试/, state.text)
        assert.match(`${state.home.menu} ${state.home.bar}`, /安装/, state.text)
        return state.text
      })
      await session.setFixture({ toolDownloads: true })
      proxy.setCut(false)

      await check('装工具：装到一半断网，两页写的一样，能重试', async () => {
        await openPage(page, 'AI 智能体')
        await install('Codex')
        await watchAgent(page, 'Codex', (text) => /正在安装|正在下载/.test(text), 60_000)
        await page.waitForTimeout(1_500)
        await session.setFixture({ offline: true })
        proxy.setCut(true)
        const during = await describe('Codex')
        await openPage(page, 'AI 智能体')
        const seen = await watchAgent(page, 'Codex', (text) => !busy.test(text), 180_000)
        await capture(page, '断网-智能体')
        const after = await describe('Codex')
        await capture(page, '断网-首页')
        assert.match(after.agent, /重试/, after.text)
        assert.doesNotMatch(after.home.bar, busy, after.text)
        // 没装成就是没装：首页也得说没装、能装，不能说成装好了但没有模型。
        assert.match(`${after.home.menu} ${after.home.bar}`, /安装/, `两页写的不一样。${after.text}`)
        return `npm 经过代理 ${proxy.used()} 次。断网时：${during.text}；停下以后：${seen.at(-1)}；${after.text}`
      })
      await session.setFixture({ offline: false })
      proxy.setCut(false)

      await check('装工具：装到一半点「取消」，两页都回到没装', async () => {
        await openPage(page, 'AI 智能体')
        await install('Codex')
        const cancel = page.getByRole('button', { name: '取消安装 Codex' })
        assert.ok(await waitVisible(cancel, 60_000), '没有「取消」可点')
        await page.waitForTimeout(800)
        const during = await describe('Codex')
        await openPage(page, 'AI 智能体')
        await cancel.click()
        await watchAgent(page, 'Codex', (text) => !busy.test(text), 90_000)
        const after = await describe('Codex')
        await capture(page, '取消-首页')
        assert.match(after.agent, /^(安装|重试)/, after.text)
        assert.match(after.home.menu, /未安装/, after.text)
        assert.doesNotMatch(after.home.bar, busy, after.text)
        return `装着时：${during.text}；取消以后：${after.text}`
      })

      for (const name of ['Codex', 'Claude Code']) {
        await check(`装工具：${name} 装完直接变成「开始使用」`, async () => {
          const before = await readAgent(page, name)
          if (/开始使用/.test(before)) return `这台机器上本来就有，没装：${before}`
          await install(name)
          const seen = await watchAgent(page, name, (text) => /开始使用/.test(text) || (/重试/.test(text) && !busy.test(text)), 240_000)
          await capture(page, `装完-${name}`)
          assert.match(seen.at(-1), /开始使用/, seen.join(' → '))
          const started = seen.findIndex((text) => busy.test(text))
          assert.ok(!seen.slice(started).some((text) => /^安装/.test(text)), `中间闪回了「安装」：${seen.join(' → ')}`)
          const after = await describe(name)
          await capture(page, `装完-${name}-首页`)
          assert.doesNotMatch(`${after.home.menu} ${after.home.bar}`, /未安装|安装/, after.text)
          return `${seen.join(' → ')}；${after.text}`
        })
      }
    })
  } finally {
    proxy.close()
  }
}

// ── 没发出去的字 ──────────────────────────────────────────────────────────

const homeInput = (page) => page.locator('.composer textarea').first()
const talkInput = (page) => page.locator('.conversation-composer textarea').first()

async function openLatestTalk(page) {
  await openPage(page, '历史对话')
  await page.locator('.history-open').first().click()
  await talkInput(page).waitFor({ timeout: 20_000 })
  await page.waitForTimeout(1_200)
}

/** 刚打开时工具还在查版本，这一家先是灰的；最多等两分钟。 */
async function pickProvider(page, name) {
  const startedAt = Date.now()
  for (;;) {
    await page.locator('.composer button.provider').first().click()
    const row = page.getByRole('menuitemradio', { name })
    await row.waitFor()
    if (await row.isEnabled()) {
      await row.click()
      progress(`选上 ${name}，等了 ${Math.round((Date.now() - startedAt) / 1000)} 秒`)
      return
    }
    const words = oneLine(await row.innerText())
    await page.keyboard.press('Escape')
    assert.ok(Date.now() - startedAt < 120_000, `两分钟了，首页还选不上 ${name}：${words}`)
    await page.waitForTimeout(2_000)
  }
}

/** 像 WPS、杀毒软件那样占着文件：Windows 上别的程序读不了也换不掉；Mac 上给文件加锁定，同样换不掉。 */
async function holdFiles(directory) {
  if (process.platform === 'darwin') {
    const files = (await fs.readdir(directory)).map((name) => path.join(directory, name))
    const setLocked = (locked) => { execFileSync('/usr/bin/chflags', [locked ? 'uchg' : 'nouchg', ...files]) }
    setLocked(true)
    return async () => setLocked(false)
  }
  if (process.platform !== 'win32') return async () => undefined
  const command = `$held = Get-ChildItem -LiteralPath '${directory.replaceAll("'", "''")}' -File | ForEach-Object { [IO.File]::Open($_.FullName, 'Open', 'Read', 'None') }; Write-Output 'held'; Start-Sleep -Seconds 300`
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const holder = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: ['ignore', 'pipe', 'inherit'] })
  await withDeadline('hold files', 30_000, () => new Promise((resolve) => holder.stdout.once('data', resolve)))
  return async () => { holder.kill() }
}

async function draftsSection() {
  await withComputer('drafts', { tools }, async (computer) => {
    const draftsDirectory = path.join(computer.profile.userData, 'native-chat', 'v1', 'xm', 'user-7', 'drafts')
    await check('写一半的字：首页和对话里的，强行结束三次都在', async () => {
      await openPage(computer.page, '首页')
      await homeInput(computer.page).fill('先问一句')
      await pickProvider(computer.page, 'Codex')
      await computer.page.locator('.composer-send').first().click()
      assert.ok(await waitVisible(computer.page.getByText('写代码、改文件'), 90_000), '第一句没收到回答')
      await talkInput(computer.page).fill('对话里写了一半')
      await computer.page.waitForTimeout(1_500)
      await openPage(computer.page, '首页')
      assert.equal(await homeInput(computer.page).inputValue(), '', '发过的又出现在首页输入框里')
      await homeInput(computer.page).fill('首页写了一半')
      await computer.page.waitForTimeout(1_500)
      for (let round = 1; round <= 3; round += 1) {
        await computer.reopenAfterKill()
        assert.equal(await homeInput(computer.page).inputValue(), '首页写了一半', `第 ${round} 次强行结束以后，首页那句`)
        await openLatestTalk(computer.page)
        assert.equal(await talkInput(computer.page).inputValue(), '对话里写了一半', `第 ${round} 次强行结束以后，对话里那句`)
      }
      await capture(computer.page, '强行结束三次以后')
      return '三次都在，一个字不少'
    })
    await check('写一半的字：文件被占着时关掉，再打开还在', async () => {
      await openPage(computer.page, '首页')
      const release = await holdFiles(draftsDirectory)
      let told = []
      try {
        await homeInput(computer.page).fill('首页写了一半，占着时又加的')
        told = await collectToasts(computer.page, 4_000)
        const closing = computer.session.close()
        await new Promise((resolve) => setTimeout(resolve, 4_000))
        await release()
        await closing
      } finally {
        await release()
      }
      await computer.open()
      assert.ok(await waitVisible(computer.page.getByText(greeting), 60_000), '再打开没到首页')
      await computer.page.waitForTimeout(2_000)
      const left = await homeInput(computer.page).inputValue()
      await capture(computer.page, '占着时关掉以后')
      if (left === '首页写了一半，占着时又加的') return '占着时新加的也在'
      // 一直占到关掉的存不下来，那就得在关之前说清楚，原来那份也不能少。
      assert.equal(left, '首页写了一半')
      assert.match(told.join('；'), /不会保留/, '新加的没存下，关之前也没说')
      return `占着以前写的在，占着时新加的没存下；关之前说了：“${told.join('；')}”`
    })
    await check('写一半的字：清空过的、发过的，强行结束以后不再冒出来', async () => {
      await openPage(computer.page, '首页')
      await homeInput(computer.page).fill('')
      await computer.page.waitForTimeout(1_500)
      await computer.reopenAfterKill()
      assert.equal(await homeInput(computer.page).inputValue(), '', '清空过的又回来了')
      await openLatestTalk(computer.page)
      assert.equal(await talkInput(computer.page).inputValue(), '对话里写了一半')
      await computer.page.locator('.conversation-composer .composer-send').first().click()
      await computer.page.waitForTimeout(1_000)
      assert.equal(await talkInput(computer.page).inputValue(), '', '发出去以后输入框没空')
      await computer.reopenAfterKill()
      await openLatestTalk(computer.page)
      const left = await talkInput(computer.page).inputValue()
      const times = await computer.page.locator('.conversation-page, .conversation').first().getByText('对话里写了一半', { exact: true }).count()
      await capture(computer.page, '发过以后')
      assert.equal(left, '', '发过的又回到输入框')
      assert.ok(times <= 1, `发过的那句在对话里出现了 ${times} 次`)
      return `都没回来；发过那句在对话里 ${times} 次`
    })
  })
}

// ── 画布 ──────────────────────────────────────────────────────────────────

const boards = (page) => page.locator('.canvas-board-card')
const readBoard = async (page) => (await page.locator('[data-node]').allInnerTexts()).map(oneLine)

async function newBoard(page) {
  await openPage(page, '无限画布')
  if (!await page.getByRole('button', { name: '新建画布' }).isVisible()) await page.getByRole('button', { name: '全部画布' }).first().click()
  await page.getByRole('button', { name: '新建画布' }).click()
  await page.getByRole('toolbar', { name: '画布工具' }).waitFor({ timeout: 20_000 })
  await page.waitForTimeout(700)
}

async function writeOnBoard(page, text) {
  await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '文字' }).click()
  await page.locator('[data-node]').last().locator('textarea, [contenteditable]').first().fill(text)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
}

/** 软件自己挑的位置：Windows 上可能是别的盘，不一定在用户目录里。 */
async function findMediaFolder(profile) {
  const registry = JSON.parse(await fs.readFile(path.join(profile.userData, 'media-roots', 'v1', 'xm-account', 'user-7', 'roots.json'), 'utf8'))
  const { pathHint } = registry.locations.find(({ rootId }) => rootId === registry.activeRootId)
  const found = []
  for (const drive of process.platform === 'win32' ? ['C:\\', 'D:\\', 'E:\\'] : ['/']) {
    const folder = path.join(drive, pathHint)
    const stats = await fs.stat(folder).catch(() => null)
    if (stats) found.push({ folder, made: stats.birthtimeMs })
  }
  assert.ok(found.length > 0, `找不到素材文件夹：${pathHint}`)
  return found.sort((left, right) => right.made - left.made)[0].folder
}

/** 素材文件夹里每张图的内容，换来换去以后一张都不能少、不能变。 */
async function listPictures(folder) {
  const names = await fs.readdir(folder, { recursive: true })
  const hashes = []
  for (const name of names.filter((entry) => /\.(png|jpe?g|webp)$/i.test(entry))) hashes.push(createHash('sha256').update(await fs.readFile(path.join(folder, name))).digest('hex'))
  return hashes.sort()
}

/** 这张画布上真画得出来的图有几张：只有框、读不出图的不算。 */
const countShownPictures = (page) => page.locator('[data-node] img').evaluateAll((images) => images.filter((image) => image.complete && image.naturalWidth > 0).length)

const countImageCalls = async (session) => (await session.calls()).filter(({ route }) => route.startsWith('/v1/images/')).length

async function canvasSection() {
  await withComputer('canvas', { tools, fixture: { imageAnswer: true } }, async (computer) => {
    await check('画布：做图做到一半强行结束，再打开写「结果待核对」，点生成先问', async () => {
      let { page } = computer
      await newBoard(page)
      await computer.session.setFixture({ imageDelayMs: 120_000 })
      await page.getByPlaceholder('描述你想生成的图片').fill('一只折纸小鸟')
      await page.getByRole('button', { name: '生成', exact: true }).click()
      const deadline = Date.now() + 30_000
      while (await countImageCalls(computer.session) === 0) {
        assert.ok(Date.now() < deadline, '点了生成，没有发出去')
        await page.waitForTimeout(250)
      }
      await computer.reopenAfterKill()
      page = computer.page
      await openPage(page, '无限画布')
      assert.ok(await waitVisible(boards(page), 60_000), '等了一分钟，一张画布都没列出来')
      await boards(page).first().click()
      assert.ok(await waitVisible(page.locator('[data-node]').getByText('结果待核对')), `那一格写着：${(await readBoard(page)).join('；')}`)
      await capture(page, '结果待核对')
      await page.locator('[data-node]').first().click({ position: { x: 20, y: 20 } })
      await page.getByRole('textbox').last().fill('再来一次')
      await page.getByRole('button', { name: '生成', exact: true }).click()
      const question = page.getByRole('dialog').or(page.getByRole('alertdialog'))
      assert.ok(await waitVisible(question), '点生成没有先问')
      const asked = oneLine(await question.first().innerText())
      assert.equal(await countImageCalls(computer.session), 0, '还没点头就又发了一次')
      await capture(page, '再生成先问')
      await page.getByRole('button', { name: '先不生成' }).click()
      return `问的是“${asked}”`
    })
    await check('画布：换回备份的素材文件夹，两份都在', async () => {
      const { page, profile, session } = computer
      await openPage(page, '无限画布')
      await page.getByRole('button', { name: '全部画布' }).first().click()
      assert.ok(await waitVisible(boards(page), 60_000), '等了一分钟，一张画布都没列出来')
      const existing = await boards(page).count()
      await newBoard(page)
      const picture = path.join(profile.userHome, 'Pictures', '小鸟.png')
      await fs.writeFile(picture, Buffer.from(buildImageAnswer('/v1/images/generations').payload.data[0].b64_json, 'base64'))
      await session.setFixture({ chooseFile: picture })
      await page.locator('main').last().getByRole('button', { name: /添加|参考/ }).last().click()
      assert.ok(await waitVisible(page.locator('[data-node] img'), 30_000), '图片没放上画布')
      await writeOnBoard(page, '备份那天写的')
      await page.waitForTimeout(4_000)
      const folder = await findMediaFolder(profile)
      const pictures = await listPictures(folder)
      assert.ok(pictures.length > 0, '素材文件夹里没有刚放的图')
      const backup = path.join(profile.userHome, '备份的素材')
      await fs.cp(folder, backup, { recursive: true })
      await writeOnBoard(page, '备份以后写的')
      await page.waitForTimeout(4_000)
      await fs.rename(folder, `${folder}-拿走了`)
      await writeOnBoard(page, '拿走以后写的')
      const failed = page.locator('.canvas-save-failed')
      assert.ok(await waitVisible(failed, 30_000), '素材文件夹没了，画布没说存不上')
      const firstWords = oneLine(await failed.innerText())
      await failed.click()
      const find = page.getByRole('button', { name: '找回原文件夹' }).first()
      const change = page.getByRole('button', { name: /^更换/ }).first()
      assert.ok(await waitVisible(find.or(change), 30_000), '素材文件夹没了，那一页上没有地方能换')
      const lost = oneLine(await page.locator('main').last().innerText())
      await capture(page, '素材文件夹不在了')
      await session.setFixture({ chooseFolder: backup })
      const direct = await find.isVisible()
      if (!direct) await change.click()
      await find.click()
      await page.getByRole('button', { name: '使用此文件夹' }).click()
      assert.ok(await waitVisible(page.getByRole('toolbar', { name: '画布工具' }), 30_000), '换好以后没回到画布')
      assert.ok(await waitVisible(failed.filter({ hasText: '另一份' })), `换好以后标题旁边写着：${(await failed.allInnerTexts()).join('')}`)
      const secondWords = oneLine(await failed.innerText())
      await page.getByRole('button', { name: '全部画布' }).first().click()
      await page.waitForTimeout(1_500)
      const listed = (await boards(page).allInnerTexts()).map(oneLine)
      assert.match(listed[0], /还没存上/, listed.join('；'))
      await capture(page, '还没存上')
      await boards(page).first().click()
      // 从「全部画布」点开这一张就会另存一份，标题旁边那句跟着没了；还在才去点它。
      const saved = await failed.waitFor({ state: 'detached', timeout: 5_000 }).then(() => true, () => false)
      if (!saved) await failed.click()
      await failed.waitFor({ state: 'detached', timeout: 15_000 })
      await writeOnBoard(page, '换好以后接着写')
      await page.waitForTimeout(3_000)
      await computer.reopenAfterKill()
      const after = computer.page
      await openPage(after, '无限画布')
      assert.ok(await waitVisible(boards(after), 60_000), `等了一分钟，一张画布都没列出来：${oneLine(await after.evaluate(() => document.body.innerText))}`)
      const kept = []
      const total = await boards(after).count()
      for (let index = 0; index < total; index += 1) {
        const name = oneLine(await boards(after).nth(index).innerText())
        await boards(after).nth(index).click()
        await after.waitForTimeout(1_500)
        kept.push(`${name}：${(await readBoard(after)).join('、')}（图 ${await countShownPictures(after)} 张）`)
        await after.getByRole('button', { name: '全部画布' }).first().click()
        await after.waitForTimeout(700)
      }
      await capture(after, '两份都在')
      const all = kept.join('；')
      assert.ok(kept.some((text) => ['备份那天写的', '备份以后写的', '拿走以后写的', '换好以后接着写'].every((words) => text.includes(words))), `手上那份没存全：${all}`)
      assert.ok(kept.some((text) => text.includes('备份那天写的') && !text.includes('备份以后写的')), `备份里那份不见了：${all}`)
      assert.ok(total >= existing + 2, `原来 ${existing} 张画布，加上两份应有 ${existing + 2} 张，只剩 ${total} 张：${all}`)
      for (const text of kept.filter((entry) => entry.includes('备份那天写的'))) assert.match(text, /图 1 张/, `画布上的图没了：${all}`)
      for (const [name, place] of [['拿走的那份', `${folder}-拿走了`], ['备份', backup]]) {
        const left = await listPictures(place)
        for (const hash of pictures) assert.ok(left.includes(hash), `${name}里少了原来的图`)
      }
      return `先写“${firstWords}”，${direct ? '直接能找回' : '「找回原文件夹」要先点「更换」才看得到'}，换好以后写“${secondWords}”；强行结束再打开：${all}。那一页写的是：${lost}`
    })
  })
}

// ── 坏图片 ────────────────────────────────────────────────────────────────

async function filesSection() {
  await withComputer('files', { tools, fixture: { imageAnswer: true } }, async (computer) => {
    const { page, profile, session } = computer
    const directory = path.join(profile.userHome, 'Pictures')
    const good = Buffer.from(buildImageAnswer('/v1/images/generations').payload.data[0].b64_json, 'base64')
    const pictures = { '空的.png': Buffer.alloc(0), '太大.png': Buffer.concat([good, Buffer.alloc(21 * 1024 * 1024)]), '改了后缀.png': Buffer.from('其实是一段文字'), '好的.png': good }
    for (const [name, bytes] of Object.entries(pictures)) await fs.writeFile(path.join(directory, name), bytes)
    const bad = ['空的.png', '太大.png', '改了后缀.png']
    const places = {
      首页: {
        async open() {
          await openPage(page, '首页')
          await pickProvider(page, 'Codex')
        },
        async add() {
          await page.locator('.composer-add').first().click()
          await page.getByRole('menuitem', { name: /上传图片/ }).click()
        },
        added: () => page.locator('.composer').first().getByText('好的.png').count(),
      },
      群聊: {
        open: () => openPage(page, 'AI 群聊'),
        add: () => page.getByRole('button', { name: '添加附件' }).first().click(),
        added: () => page.locator('main').last().getByText(/^图片 \d+$/).count(),
      },
      画布: {
        open: () => newBoard(page),
        add: () => page.locator('main').last().getByRole('button', { name: /添加|参考/ }).last().click(),
        added: () => page.locator('[data-node] img').count(),
      },
    }
    for (const [place, { open, add, added }] of Object.entries(places)) {
      await check(`坏图片：在${place}选`, async () => {
        await open()
        const said = []
        const problems = []
        for (const name of bad) {
          const before = await added()
          await session.setFixture({ chooseFile: path.join(directory, name) })
          await add()
          const words = (await collectToasts(page)).join('；')
          const taken = await added() > before
          said.push(`${name}：${taken ? '加进去了' : words || '什么都没说'}`)
          // 画布收 64 MB 以内的图，这张 21 MB 的加得上才对；首页和群聊最多 20 MB。
          const fits = place === '画布' && name === '太大.png'
          if (fits ? !taken : taken || !words.includes(name)) problems.push(name)
        }
        await capture(page, `坏图片-${place}`)
        const before = await added()
        await session.setFixture({ chooseFile: path.join(directory, '好的.png') })
        await add()
        const words = (await collectToasts(page)).join('；')
        const taken = await added() > before
        said.push(`好的.png：${taken ? '加得上' : `没加上，${words || '什么都没说'}`}`)
        await capture(page, `好图片-${place}`)
        assert.ok(taken, said.join('；'))
        assert.deepEqual(problems, [], `没点名是哪个文件：${said.join('；')}`)
        return said.join('；')
      })
    }
  })
}

// ── 提示里的页名 ──────────────────────────────────────────────────────────

async function promptsSection() {
  await withComputer('prompts', { tools }, async (computer) => {
    const { page, session } = computer
    const send = async (words) => {
      await openPage(page, '首页')
      await pickProvider(page, 'Codex')
      await homeInput(page).fill(words)
      await page.locator('.composer-send').first().click()
    }
    const wholePage = async () => oneLine(await page.evaluate(() => document.body.innerText))
    /** 提示里用引号点名的页和按钮，界面上得找得到。 */
    const findMissing = async (words) => {
      const missing = []
      for (const [, name] of words.matchAll(/[“「]([^”」]{1,14})[”」]/g)) {
        if (name === '写代码' || await page.getByText(name).count() || await page.getByRole('button', { name }).count()) continue
        missing.push(name)
      }
      return missing
    }
    await check('提示：断网时发一句', async () => {
      // 先等 Codex 能用了再断：刚登录、密钥还没配好就断，走的是另一条路。
      await openPage(page, '首页')
      await pickProvider(page, 'Codex')
      await session.setFixture({ offline: true })
      let words
      let missing
      try {
        await send('断网时问一句')
        const toasts = await collectToasts(page, 45_000)
        words = `${toasts.join('；')} 页面：${await wholePage()}`
        await capture(page, '断网时发一句')
        missing = await findMissing(words)
      } finally {
        await session.setFixture({ offline: false })
      }
      assert.deepEqual(missing, [], `点名了找不到的：${missing}；${words}`)
      return words
    })
    await check('提示：密钥过期', async () => {
      await session.setFixture({ chatError: { status: 401, message: 'Invalid token' } })
      await send('密钥过期时问一句')
      const toasts = await collectToasts(page, 45_000)
      const words = `${toasts.join('；')} 页面：${await wholePage()}`
      await capture(page, '密钥过期')
      const missing = await findMissing(words)
      assert.deepEqual(missing, [], `点名了找不到的：${missing}；${words}`)
      const configure = page.getByRole('button', { name: '配置', exact: true })
      assert.ok(await configure.isVisible(), words)
      await configure.click()
      await page.waitForTimeout(1_500)
      await capture(page, '密钥过期-点配置')
      return `${words}；点「配置」以后：${await wholePage()}`
    })
    await check('关着的入口没露出来', async () => {
      const seen = []
      for (const name of ['首页', '应用中心', '无限画布']) {
        await openPage(page, name)
        const words = await wholePage()
        for (const closed of ['电脑操控', '语音听写', '语音输入', '手机遥控', '生成视频']) if (words.includes(closed)) seen.push(`${name} 上有「${closed}」`)
      }
      assert.deepEqual(seen, [])
      return '首页、应用中心、无限画布都没有电脑操控、语音听写、手机遥控、生成视频'
    })
  })
}

/** 排在最前面：Windows 上以管理员身份装的工具放在公共位置，装过以后这台机器就不再是没装过的电脑了。 */
async function withoutToolsSection() {
  await withComputer('prompts-empty', {}, async ({ page }) => {
    await check('提示：工具没装时，首页带去的地方真的有', async () => {
      await openPage(page, '首页')
      await pickProvider(page, 'Codex')
      await homeInput(page).fill('没装工具时问一句')
      await page.waitForTimeout(500)
      const words = oneLine(await page.locator('.composer').first().innerText())
      await capture(page, '没装工具')
      assert.match(words, /安装/, words)
      return words
    })
  })
}

async function main() {
  await fs.mkdir(out, { recursive: true })
  if (!only || only.includes('prompts')) await withoutToolsSection()
  if (!only || only.includes('install')) await installSection()
  await draftsSection()
  await canvasSection()
  await filesSection()
  if (!only || only.includes('prompts')) await promptsSection()
  const lines = results.map(({ name, passed, note }) => `- ${passed ? '过了' : '**没过**'}　${name}\n  ${note}`)
  const report = `# 照单子走一遍（${process.platform}）\n\n${lines.join('\n')}\n`
  await fs.writeFile(path.join(out, 'report.md'), report)
  process.stdout.write(`${report}\n`)
  assert.deepEqual(results.filter(({ passed }) => !passed).map(({ name }) => name), [], '有没过的')
  return { passed: true, out }
}

await run(main)
