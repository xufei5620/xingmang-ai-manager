// 临时：在 GitHub 的 Windows 临时机器上真装谷歌眼下最新的 Antigravity 桌面端，按 0.2.27 的写法写设置文件、
// 像星芒那样带调试口直接起它并送中文换字脚本，再看：接网关还走不走、菜单几行、内置生图、界面还剩多少英文。
// 只连本机假网关，不碰中转。核完就删（docs/COLLABORATION.md「一次性探测工作流」）。
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installAntigravityDesktopWindows } from '../electron/antigravity-desktop-windows'
import { buildAntigravityModelMenu, type AntigravityGatewayEnvironment } from '../electron/antigravity-gateway'
import { antigravityConfigFilePath, planAntigravityConfigWrite } from '../electron/antigravity-config-file'
import {
  buildAntigravityChineseDictionary,
  buildAntigravityChineseInjection,
  readBundledAntigravityChinesePack,
  resolveBundledAntigravityChinesePackPath,
} from '../electron/antigravity-desktop-chinese'
import {
  buildAntigravityDesktopDebugArguments,
  isAntigravityDebugPortOpen,
  isAntigravityInterfacePage,
  pickAntigravityDebugPort,
  resolveWindowsAntigravityDebugPortListeners,
  watchAntigravityDesktopChinese,
} from '../electron/antigravity-desktop-cdp'
import { groupModels, startFakeGateway, summarize } from './fake-gateway'

const gatewayPort = 18080

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function section(title: string): void {
  console.log(`\n================ ${title} (${new Date().toISOString().slice(11, 19)}) ================`)
}

// playwright-core 只装在临时目录，只用来看画面上的字、点菜单、发一句话。
interface PwLocator { isVisible(): Promise<boolean>, innerText(): Promise<string>, click(): Promise<void> }
interface PwPage {
  url(): string
  evaluate<T>(fn: () => T): Promise<T>
  $$(selector: string): Promise<PwLocator[]>
  keyboard: { type(text: string): Promise<void>, press(key: string): Promise<void> }
  evaluateHandle(fn: () => unknown): Promise<{ asElement(): PwLocator | null }>
}
interface PwBrowser { contexts(): Array<{ pages(): PwPage[] }>, close(): Promise<void> }
interface PwChromium { connectOverCDP(endpoint: string): Promise<PwBrowser> }

function installPlaywright(): PwChromium {
  const dir = path.join(os.tmpdir(), 'pw-core')
  fs.mkdirSync(dir, { recursive: true })
  const result = spawnSync('npm.cmd', ['i', '--no-save', '--no-package-lock', '--registry=https://registry.npmjs.org/', 'playwright-core@1.62.0'], { cwd: dir, shell: true, stdio: 'ignore' })
  console.log('playwright-core install exit', result.status)
  // 打成 CommonJS 跑，临时目录里的包用 require 读。
  const loaded = require(path.join(dir, 'node_modules', 'playwright-core')) as { chromium: PwChromium }
  return loaded.chromium
}

async function pageStats(page: PwPage): Promise<{ han: number, latin: number, english: string[], all: string[] }> {
  const text = await page.evaluate(() => (document.body ? document.body.innerText : ''))
  const lines = [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]
  const han = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const latin = (text.match(/[A-Za-z]/g) ?? []).length
  // 有两个以上英文单词、一个汉字都没有的行，多半是没翻到的界面字（型号名、文件名也会混进来，看的时候人工分）。
  const english = lines.filter((line) => !/[\u4e00-\u9fff]/.test(line) && /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(line))
  return { han, latin, english, all: lines }
}

async function show(page: PwPage, label: string): Promise<void> {
  const stats = await pageStats(page)
  console.log(`--- ${label}: han=${stats.han} latin=${stats.latin} lines=${stats.all.length} english-only lines=${stats.english.length}`)
  console.log('    first lines: ' + stats.all.slice(0, 40).map((line) => line.slice(0, 80)).join(' / '))
  console.log('    english-only: ' + stats.english.slice(0, 80).map((line) => line.slice(0, 100)).join(' / '))
}

async function findEditor(page: PwPage): Promise<PwLocator | null> {
  for (const selector of ['textarea', '[contenteditable="true"]', '[role="textbox"]']) {
    for (const handle of await page.$$(selector)) {
      if (await handle.isVisible().catch(() => false)) return handle
    }
  }
  return null
}

async function reachEditor(page: PwPage): Promise<PwLocator | null> {
  let editor = await findEditor(page)
  for (let step = 0; step < 10 && !editor; step += 1) {
    let clicked = false
    for (const button of await page.$$('button, [role="button"], a')) {
      const label = ((await button.innerText().catch(() => '')) || '').trim()
      if (/^(continue|next|skip|get started|start|accept|agree|i agree|done|ok|got it|let'?s go|finish|use default|继续|下一步|跳过|开始|接受|同意|完成|确定|知道了)/i.test(label) && await button.isVisible().catch(() => false)) {
        console.log(`click: ${label.slice(0, 40)}`)
        await button.click().catch((error: unknown) => console.log('click failed', String(error)))
        clicked = true
        break
      }
    }
    await sleep(3000)
    editor = await findEditor(page)
    if (!clicked) break
  }
  return editor
}

async function dumpMenu(page: PwPage): Promise<void> {
  const handle = await page.evaluateHandle(() => {
    const pattern = /(Gemini|gemini-|Orchestrat|编排|Claude)/
    const all = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup], [role="combobox"]'))
      .filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && pattern.test((el as HTMLElement).innerText || el.getAttribute('aria-label') || '')
      })
      .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)
    return all[0] ?? null
  })
  const button = handle.asElement()
  if (!button) {
    console.log('no model button found')
    return
  }
  console.log('model button text:', JSON.stringify(await button.innerText().catch(() => '')))
  const before = (await pageStats(page)).all
  await button.click().catch(() => undefined)
  await sleep(2000)
  const after = (await pageStats(page)).all
  console.log('--- menu rows:\n' + after.filter((line) => !before.includes(line)).join('\n'))
  await page.keyboard.press('Escape').catch(() => undefined)
  await sleep(500)
}

async function sendPrompt(page: PwPage, text: string, waitMs: number, done: () => boolean): Promise<void> {
  const editor = await findEditor(page)
  if (!editor) {
    console.log('no chat editor found')
    return
  }
  await editor.click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline && !done()) await sleep(1000)
  await sleep(4000)
}

function acceptsLoopbackHttp(info: { targetId: string, type: string, url: string }): boolean {
  if (isAntigravityInterfacePage(info)) return true
  if (info.type !== 'page') return false
  try {
    const url = new URL(info.url)
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' && !url.username && !url.password
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Windows only')
  const fake = startFakeGateway(gatewayPort)

  section('install the newest desktop app the way 0.2.27 does (bucket first, then Google)')
  const installed = await installAntigravityDesktopWindows({
    executionMode: 'same-user',
    bucket: { onFallback: (detail) => console.log('bucket fallback:', detail.slice(0, 200)) },
    onProgress: (progress) => { if (progress.phase !== 'downloading' || progress.percent === 0 || progress.percent === 100) console.log('install progress', JSON.stringify(progress)) },
  })
  console.log('installed version', installed.version)

  section('write config.json the way 0.2.27 does')
  const menu = buildAntigravityModelMenu(groupModels)
  const environment: AntigravityGatewayEnvironment = {
    AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}`,
    AGY_LLM_GATEWAY_API_KEY: 'probe-fake-key-12345678',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: menu.join(','),
  }
  const configPath = antigravityConfigFilePath(os.homedir(), 'win32')
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, planAntigravityConfigWrite(null, environment) ?? '')
  console.log('menu:', menu.join(', '))

  section('open it the way 0.2.27 does: direct start with a debug port, Chinese script over CDP')
  const pack = await readBundledAntigravityChinesePack(resolveBundledAntigravityChinesePackPath(process.cwd()))
  console.log('word list version', pack.version, 'rejected', pack.rejected)
  const injection = buildAntigravityChineseInjection(buildAntigravityChineseDictionary(pack, 'deep'))
  const port = await pickAntigravityDebugPort()
  fake.setTag('startup')
  // 星芒把同一份设置也放进环境交给它（antigravity-service.ts withAntigravityEnvironment）。
  const child = spawn(installed.executablePath, buildAntigravityDesktopDebugArguments(port), {
    cwd: os.homedir(),
    env: { ...process.env, ...environment },
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const watch = watchAntigravityDesktopChinese({
    port,
    processId: child.pid ?? 0,
    injection,
    resolveListeners: (listenPort) => resolveWindowsAntigravityDebugPortListeners(listenPort, { env: process.env, netstatExecutable: 'C:\\Windows\\System32\\netstat.exe' }),
    portOpen: isAntigravityDebugPortOpen,
    // 第一轮（run 50017141782）2.41.1 的主界面是 http://127.0.0.1:口/，0.2.27 只认 https，一页都没送。
    // 这一轮按「本机 http 页面也认」试一次，看换上以后还剩多少英文。
    ...(process.env.PROBE_ACCEPT_HTTP === '1' ? { acceptsPage: acceptsLoopbackHttp } : {}),
    log: (level, event, message, detail) => console.log(`[chinese] ${level} ${event} ${message} ${detail ? JSON.stringify(detail) : ''}`),
  })
  const outcome = await Promise.race([watch.settled, sleep(180_000).then(() => 'timeout')])
  console.log('chinese outcome', JSON.stringify(outcome))
  console.log(`  startup requests: ${summarize(fake.records, 'startup')}`)

  const chromium = installPlaywright()
  let browser: PwBrowser | null = null
  for (let i = 0; i < 60 && !browser; i += 1) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null)
    if (!browser) await sleep(1000)
  }
  if (!browser) throw new Error('CDP connect failed')
  await sleep(10_000)
  const pages = browser.contexts().flatMap((context) => context.pages())
  console.log('pages', JSON.stringify(pages.map((page) => page.url().replace(/#.*/, '').slice(0, 100))))
  const page = pages.find((candidate) => /^https?:\/\/127\.0\.0\.1:/.test(candidate.url())) ?? pages.find((candidate) => /workbench/.test(candidate.url())) ?? pages[0]
  if (!page) throw new Error('no page')
  await show(page, 'first screen')
  const editor = await reachEditor(page)
  await show(page, 'after onboarding clicks')
  if (!editor) console.log('no chat editor (asking for Google sign-in?)')

  if (editor) {
    section('model menu')
    await dumpMenu(page)
    await show(page, 'main screen')

    section('chat: one plain message')
    fake.setTag('chat')
    await sendPrompt(page, 'Reply with the single word pong.', 60_000, () => fake.records.some((record) => record.tag === 'chat' && /GenerateContent/i.test(record.action ?? '')))
    console.log(`  requests: ${summarize(fake.records, 'chat')}`)
    await show(page, 'after chat')

    section('built-in image generation')
    fake.setTag('image')
    await sendPrompt(page, '用内置生图生成一张红苹果的图片', 120_000, () => fake.records.some((record) => record.tag === 'image' && /image/.test(record.model ?? '')))
    console.log(`  requests: ${summarize(fake.records, 'image')}`)
    await show(page, 'after image')

    section('settings page')
    await page.keyboard.press('Control+Comma').catch(() => undefined)
    await sleep(4000)
    await show(page, 'settings (Ctrl+,)')
  }

  section('config.json after the run (the app rewrites it with its own keys)')
  console.log(fs.readFileSync(configPath, 'utf8').replace(/probe-fake-key-12345678/g, '<fake>').slice(0, 2500))

  await browser.close().catch(() => undefined)
  watch.stop()
  spawnSync('C:\\Windows\\System32\\taskkill.exe', ['/IM', 'Antigravity.exe', '/F', '/T'], { encoding: 'utf8' })
  section('every request')
  for (const record of fake.records) console.log(JSON.stringify(record))
  fake.close()
}

main().then(() => setTimeout(() => process.exit(0), 1000), (error: unknown) => {
  console.error('probe failed', error)
  process.exit(1)
})
