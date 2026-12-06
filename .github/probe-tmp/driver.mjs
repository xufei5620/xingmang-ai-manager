// 临时探测：连上刚打开的 Codex 桌面端（调试口），看界面是不是中文、停在哪一栏，打开设置数「云端对话」重连次数、
// 计时「配置」「个性化」，最后发一句话看本机假接口收没收到。Windows、Mac 共用。核完就删。
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const label = process.argv[2] ?? 'r1'
const port = Number(process.argv[3] ?? '9229')
// full：问卷→首页→设置计时→发一句；seed：问卷→尽量切到 Codex 栏→发一句→正常退出；check：看栏目和上一次那条对话还在不在→设置计时
const phase = process.argv[4] ?? 'full'
const logRoots = (process.env.PROBE_LOG_ROOTS ?? '').split('|').filter(Boolean)
setTimeout(() => { console.log('[driver] watchdog exit'); process.exit(0) }, 20 * 60 * 1000).unref()
const started = Date.now()
function t() { return ((Date.now() - started) / 1000).toFixed(1).padStart(6) }
function log(...args) { console.log(`[${label} ${t()}s]`, ...args) }
function squash(text, max = 500) { return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- Codex 自己的日志：数 durable 主机启动了几次（按文件内容累计，前后两次相减）
function logFiles() {
  const out = []
  const walk = (dir, depth) => {
    if (depth > 7) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const f = path.join(dir, e.name)
      if (e.isDirectory()) walk(f, depth + 1)
      else if (/\.log$/i.test(e.name)) {
        try { if (fs.statSync(f).mtimeMs >= started - 15 * 60 * 1000) out.push(f) } catch {}
      }
    }
  }
  for (const r of logRoots) walk(r, 0)
  return out
}
function countInLogs(needle) {
  let n = 0
  for (const f of logFiles()) {
    try { for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) if (line.includes(needle)) n += 1 } catch {}
  }
  return n
}
function durableTotal() { return countInLogs('hostId=durable') }
function logCounts() {
  return { durableLines: countInLogs('hostId=durable'), reconnectScheduled: countInLogs('reconnect_scheduled'), reconnectSkipped: countInLogs('Reconnect scheduling skipped'), needChatGpt: countInLogs('start a durable thread'), loginRequired: countInLogs('login-required') }
}

function cpu() {
  try {
    if (process.platform === 'win32') {
      return execFileSync('powershell', ['-NoProfile', '-Command', "Get-Process | Where-Object { $_.Path -like '*OpenAI.Codex*' } | Sort-Object CPU -Descending | Select-Object -First 6 Name,Id,@{n='CPU';e={[int]$_.CPU}},@{n='MB';e={[int]($_.WS/1MB)}} | Format-Table -HideTableHeaders | Out-String -Width 200"], { encoding: 'utf8', timeout: 20000 }).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ; ')
    }
    return execFileSync('ps', ['-Ao', 'pid,pcpu,rss,comm'], { encoding: 'utf8', timeout: 10000 }).split('\n').filter((l) => /codex|chatgpt/i.test(l)).sort((a, b) => Number(b.trim().split(/\s+/)[1]) - Number(a.trim().split(/\s+/)[1])).slice(0, 6).map((l) => squash(l, 160)).join(' ; ')
  } catch (error) { return `<<cpu failed ${squash(error.message, 120)}>>` }
}

async function waitForPort() {
  for (let i = 0; i < 150; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return await res.json()
    } catch {}
    await sleep(1000)
  }
  throw new Error('debug port never opened')
}

const version = await waitForPort()
log('debug port up', squash(JSON.stringify(version), 300))
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
let page = null
for (let i = 0; i < 90 && !page; i += 1) {
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      const url = p.url()
      if (!url.startsWith('devtools:') && !url.startsWith('about:')) page = p
    }
  }
  if (!page) await sleep(1000)
}
if (!page) throw new Error('no app page')
log('page', page.url())
page.on('console', (msg) => {
  const text = squash(msg.text(), 400)
  if (/statsig|i18n|locale|config|settings|timeout|failed|error|durable|work/i.test(text)) log('console', msg.type(), text)
})
page.on('pageerror', (err) => log('pageerror', squash(err.message, 300)))

async function bodyText(max = 2500) {
  try {
    return squash(await Promise.race([page.evaluate(() => document.body?.innerText ?? ''), sleep(20000).then(() => '<<bodyText timeout 20s>>')]), max)
  } catch (error) {
    return `<<evaluate failed: ${squash(error.message, 120)}>>`
  }
}
function language(text) {
  const cjk = (text.match(/[一-鿿]/g) ?? []).length
  const latin = (text.match(/[A-Za-z]/g) ?? []).length
  return `${cjk > 20 && cjk * 2 > latin / 3 ? 'ZH' : 'EN'} (cjk ${cjk}, latin ${latin})`
}
async function evalLatency() {
  const t0 = Date.now()
  const r = await Promise.race([page.evaluate(() => 1 + 1).then(() => 'ok'), sleep(15000).then(() => 'TIMEOUT>15s')]).catch((e) => `err ${squash(e.message, 80)}`)
  return `${r} ${Date.now() - t0}ms`
}
async function stage(name, ms) {
  const before = logCounts()
  const t0 = Date.now()
  await sleep(ms)
  const after = logCounts()
  const delta = Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]]))
  log('STAGE', name, JSON.stringify(delta), 'in', Math.round((Date.now() - t0) / 1000), 's | eval', await evalLatency(), '| cpu', cpu())
  return delta.durableLines
}

// ---- 先看它自己起来，最多 100 秒，界面稳定 10 秒就往下走
{
  let last = ''
  let stableSince = Date.now()
  const until = Date.now() + 100_000
  while (Date.now() < until) {
    const text = await bodyText()
    if (text !== last) {
      log('startup |', text.slice(0, 900))
      last = text
      stableSince = Date.now()
    }
    if (Date.now() - stableSince > 10_000 && text.length > 40) break
    await sleep(1000)
  }
}
log('url now', page.url())

async function clickables() {
  return await Promise.race([page.evaluate(() => [...document.querySelectorAll('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=radio],label')]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).slice(0, 140)), sleep(20000).then(() => ['<<clickables timeout>>'])]).catch(() => ['<<clickables failed>>'])
}
async function clickExact(source) {
  const marked = await page.evaluate((src) => {
    const re = new RegExp(src)
    document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
    const all = [...document.querySelectorAll('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=radio],label,li,span,div')]
    const hit = all.find((el) => el.getClientRects().length > 0 && re.test((el.textContent || '').replace(/\s+/g, ' ').trim()))
    if (!hit) return null
    const target = hit.closest('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=radio],label') || hit
    target.setAttribute('data-probe-target', '1')
    return (target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  }, source).catch(() => null)
  if (!marked) return null
  await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('click failed', squash(error.message, 200)))
  return marked
}
async function clickByAria(source) {
  const marked = await page.evaluate((src) => {
    const re = new RegExp(src, 'i')
    document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
    const hit = [...document.querySelectorAll('[aria-label]')].find((el) => el.getClientRects().length > 0 && re.test(el.getAttribute('aria-label')))
    if (!hit) return null
    hit.setAttribute('data-probe-target', '1')
    return hit.getAttribute('aria-label')
  }, source).catch(() => null)
  if (!marked) return null
  await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('click failed', squash(error.message, 200)))
  return marked
}

// ---- 新装第一次打开的问卷：先处理弹出的对话框（信任文件夹、跳过设置？），再选「工程」继续、能跳过就跳过
let pickedJob = false
async function atHome() {
  return await page.evaluate(() => {
    const text = document.body?.innerText ?? ''
    const composer = [...document.querySelectorAll('[contenteditable="true"],textarea')].some((e) => e.getClientRects().length > 0)
    const dialog = /信任此文件夹|Trust this folder|跳过设置？|Skip setup\?|选择您的工作类型|你从事什么工作/.test(text)
    return composer && /新聊天|New chat|新对话/.test(text) && !dialog
  }).catch(() => false)
}
let idleRounds = 0
for (let step = 0; step < 30; step += 1) {
  if (await atHome()) break
  const text = await bodyText()
  let hit = null
  if (/信任此文件夹|Trust this folder/.test(text)) hit = await clickExact('^(信任文件夹|Trust folder|Trust)$')
  if (!hit && /跳过设置？|Skip setup\?/.test(text)) hit = await clickExact('^(前往 ChatGPT|Go to ChatGPT)$')
  if (!hit && !pickedJob && /选择您的工作类型|你从事什么工作|What do you do|work type/i.test(text)) {
    const job = await clickExact('^(工程|Engineering)$')
    if (job) { pickedJob = true; await sleep(800); hit = `${job} + ${await clickExact('^(继续|Continue)$')}` }
  }
  if (!hit) hit = await clickExact('^(跳过|Skip|稍后|Not now|以后再说)$')
  if (!hit) hit = await clickExact('^(继续|Continue|下一步|Next|开始使用|Get started|完成|Done)$')
  if (!hit) {
    // 两屏之间常有「Thinking」过场，等一等再看，不当成已经到首页
    idleRounds += 1
    if (idleRounds > 8) break
    log('onboarding waiting |', text.slice(0, 200))
    await sleep(3000)
    continue
  }
  idleRounds = 0
  log('onboarding click', hit)
  await sleep(2500)
  log('onboarding now |', (await bodyText()).slice(0, 600))
}
const home = await bodyText(4000)
log('HOME language', language(home))
log('HOME text |', home.slice(0, 1500))
log('HOME mode hints', JSON.stringify({ work: /ChatGPT Work/.test(home), workWord: /\bWork\b/.test(home), codexWord: /\bCodex\b/.test(home), chat: /聊天|Chat\b/.test(home) }))
log('clickables at home', squash((await clickables()).join(' | '), 2500))


// ---- 左上角栏目切换（ChatGPT 工作 / Codex）：列出可选项，必要时切到 Codex
const modeLabel = /^(ChatGPT 工作|ChatGPT Work|Work|工作|Codex|聊天|Chat|ChatGPT)$/
async function modeButtons() {
  return await page.evaluate(() => [...document.querySelectorAll('button,[role=button],[aria-haspopup]')]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => ({ text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40), aria: el.getAttribute('aria-label'), popup: el.getAttribute('aria-haspopup'), x: Math.round(el.getBoundingClientRect().x), y: Math.round(el.getBoundingClientRect().y) }))
    .filter((b) => b.y < 160 && b.x < 420)).catch(() => [])
}
async function currentMode() {
  const text = await bodyText(600)
  if (/ChatGPT 工作|ChatGPT Work/.test(text)) return 'work'
  const buttons = await modeButtons()
  if (buttons.some((b) => /^Codex$/.test(b.text))) return 'codex'
  return 'unknown'
}
async function inspectAndMaybeSwitchMode(wantCodex) {
  log('MODE top-left buttons', JSON.stringify(await modeButtons()).slice(0, 1500))
  const before = await currentMode()
  log('MODE before', before)
  const opener = await clickExact('^(ChatGPT 工作|ChatGPT Work)$') ?? await clickByAria('切换模式|Switch mode|模式|mode|workspace|工作区')
  log('MODE opener ->', opener)
  if (!opener) return { before, options: [], after: before }
  await sleep(1500)
  const options = await page.evaluate(() => [...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=option],[role=radio],[role=menu] button,[role=listbox] *')]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => ({ role: el.getAttribute('role'), text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80), checked: el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected'), disabled: el.getAttribute('aria-disabled') }))
    .filter((o) => o.text)).catch(() => [])
  log('MODE options', JSON.stringify(options).slice(0, 2000))
  let after = before
  if (wantCodex) {
    const picked = await page.evaluate(() => {
      document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
      const items = [...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=option],[role=radio],[role=menu] button,[role=listbox] button')].filter((el) => el.getClientRects().length > 0)
      const hit = items.find((el) => /^Codex/.test((el.textContent || '').replace(/\s+/g, ' ').trim()))
      if (!hit) return null
      hit.setAttribute('data-probe-target', '1')
      return (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    }).catch(() => null)
    if (picked) await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('pick click failed', squash(error.message, 200)))
    log('MODE pick Codex ->', picked)
    await sleep(3000)
    after = await currentMode()
    log('MODE after pick', after, '|', (await bodyText(1200)).slice(0, 900))
  } else {
    await page.keyboard.press('Escape').catch(() => {})
    await sleep(800)
  }
  return { before, options: options.map((o) => `${o.text}${o.checked === 'true' ? '*' : ''}${o.disabled === 'true' ? '(disabled)' : ''}`), after }
}

// ---- 已经加载的界面脚本里找关键字（26.1201 界面不在 app.asar 里了，看它从哪来、开关还叫不叫这些名字）
async function scanLoadedScripts() {
  return await Promise.race([page.evaluate(async () => {
    const needles = ['72216192', 'enable_i18n', 'locale_source', 'codexLocalAccess', 'workCloudAccess', 'workLocalAccess', 'conversationDetailMode', 'STEPS_PROSE', 'composer-permission-mode-visibility', 'localeOverride', 'chatgpt_work', 'ab.chatgpt.com', 'zh-CN']
    const names = [...new Set([...performance.getEntriesByType('resource').map((e) => e.name), ...[...document.scripts].map((x) => x.src)])].filter(Boolean)
    const scripts = names.filter((u) => /\.js(\?|$)/.test(u))
    const counts = Object.fromEntries(needles.map((n) => [n, 0]))
    const snippets = {}
    for (const url of scripts.slice(0, 400)) {
      let text = ''
      try { text = await (await fetch(url)).text() } catch { continue }
      for (const n of needles) {
        let i = text.indexOf(n)
        if (i < 0) continue
        let c = 0
        while (i >= 0 && c < 1000) { c += 1; i = text.indexOf(n, i + n.length) }
        counts[n] += c
        if (!snippets[n]) { const j = text.indexOf(n); snippets[n] = `${url.split('/').slice(-2).join('/')} :: ${text.slice(Math.max(0, j - 220), j + 260)}` }
      }
    }
    return { origins: [...new Set(names.map((u) => { try { return new URL(u).origin } catch { return u.slice(0, 30) } }))], scriptCount: scripts.length, zhResources: names.filter((u) => /zh[-_]?cn|zh-hans|locale|i18n|messages/i.test(u)).slice(0, 20), counts, snippets }
  }), sleep(60000).then(() => ({ error: 'scan timeout 60s' }))]).catch((error) => ({ error: squash(error.message, 200) }))
}

async function sidebar() {
  const text = await bodyText(3000)
  return { probeThreadVisible: /probe hello from xingmang/.test(text), noProjects: /没有项目|No projects/.test(text), noChats: /无聊天|暂无聊天|No chats/.test(text), text: text.slice(0, 700) }
}

async function sendMessage(message) {
  await page.keyboard.press('Escape').catch(() => {})
  const composer = await page.evaluate(() => {
    document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
    const el = [...document.querySelectorAll('[contenteditable="true"],textarea')].find((e) => e.getClientRects().length > 0)
    if (!el) return null
    el.setAttribute('data-probe-target', '1')
    return el.tagName + ' ' + (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
  }).catch(() => null)
  log('composer ->', composer)
  if (!composer) return { composer: false, replied: false }
  await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('composer click failed', squash(error.message, 200)))
  await page.keyboard.type(message, { delay: 20 }).catch(() => {})
  await page.keyboard.press('Enter').catch(() => {})
  let replied = false
  for (let i = 0; i < 40 && !replied; i += 1) { await sleep(1000); replied = /PROBE_REPLY_OK/.test(await bodyText(6000)) }
  log('after send replied', replied, '|', (await bodyText()).slice(0, 1200))
  return { composer: true, replied }
}

const settingsNav = /^(配置|Configuration)$/
async function settingsOpen() {
  return (await clickables()).some((l) => settingsNav.test(l))
}
async function openSettings() {
  for (const opener of ['profile|个人资料|个人|account|账户|账号', '^(File|文件)$', 'shortcut']) {
    if (opener === 'shortcut') {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Comma' : 'Control+Comma').catch(() => {})
      await sleep(3000)
      log('settings via shortcut, open?', await settingsOpen())
      if (await settingsOpen()) return opener
      continue
    }
    const menu = opener.startsWith('^') ? await clickExact(opener) : await clickByAria(opener)
    log('menu opener', opener, '->', menu)
    await sleep(1500)
    log('menu items', squash((await clickables()).join(' | '), 1500))
    const hit = await clickExact('^(设置|Settings)(…|\\.\\.\\.)?\\s*(Ctrl.*|⌘.*)?$')
    log('settings item ->', hit)
    await sleep(2500)
    if (await settingsOpen()) return opener
    await page.keyboard.press('Escape').catch(() => {})
    await sleep(800)
  }
  return null
}
async function settingsTiming() {
  const how = await openSettings()
  log('settings opened via', how)
  const settingsStorm = await stage('settings general page', 30000)
  log('clickables in settings', squash((await clickables()).join(' | '), 2000))
  const loadingPattern = /Loading settings|正在加载设置|加载设置|加载中|Loading/
  const results = {}
  for (const [name, pattern] of [['config', '^(配置|Configuration)$'], ['personalization', '^(个性化|Personali[sz]ation)$']]) {
    const clickedAt = Date.now()
    const hit = await clickExact(pattern)
    if (!hit) { log(name, 'nav item not found'); results[name] = 'not found'; continue }
    let last = ''
    let doneAt = null
    while (Date.now() - clickedAt < 240_000) {
      const text = await bodyText()
      if (text !== last) { log(name, '|', text.slice(-600)); last = text }
      if (!(loadingPattern.test(text) || text.startsWith('<<')) && Date.now() - clickedAt > 3000) { doneAt = Date.now(); break }
      await sleep(1000)
    }
    results[name] = doneAt ? `loaded in ${doneAt - clickedAt} ms` : 'STILL LOADING after 240s'
    log(name, 'RESULT', results[name])
  }
  await stage('after settings pages', 20000)
  const settingsText = await bodyText(3000)
  log('SETTINGS language', language(settingsText))
  await page.keyboard.press('Escape').catch(() => {})
  await sleep(1500)
  log('back ->', await clickExact('^(返回应用|返回|Back to app|Back)$'))
  await sleep(2500)
  return { how, settingsStorm, ...results, settingsLanguage: language(settingsText) }
}

async function quitGracefully() {
  try {
    const session = await browser.newBrowserCDPSession()
    await session.send('Browser.close')
    log('Browser.close sent')
  } catch (error) { log('Browser.close failed', squash(error.message, 200)) }
  await sleep(8000)
}

const summary = { label, phase, homeLanguage: language(home) }
if (phase === 'seed') {
  summary.mode = await inspectAndMaybeSwitchMode(true)
  Object.assign(summary, await sendMessage('probe hello from xingmang'))
  await sleep(5000)
  summary.sidebar = await sidebar()
  log('SUMMARY', JSON.stringify(summary))
  await quitGracefully()
} else {
  if (phase === 'check') {
    summary.sidebarBefore = await sidebar()
    log('CHECK sidebar on arrival', JSON.stringify(summary.sidebarBefore))
  }
  summary.mode = await inspectAndMaybeSwitchMode(phase === 'check')
  if (phase === 'check') {
    summary.sidebarAfterSwitch = await sidebar()
    log('CHECK sidebar after switching', JSON.stringify(summary.sidebarAfterSwitch))
  }
  summary.scan = await scanLoadedScripts()
  log('SCAN', JSON.stringify(summary.scan).slice(0, 6000))
  await stage('home idle', 45000)
  Object.assign(summary, await settingsTiming())
  summary.scanAfterSettings = (await scanLoadedScripts()).counts
  log('SCAN after settings counts', JSON.stringify(summary.scanAfterSettings))
  Object.assign(summary, await sendMessage(phase === 'check' ? 'probe second launch' : 'probe hello from xingmang'))
  await stage('after send', 15000)
  delete summary.scan
  log('SUMMARY', JSON.stringify(summary))
}
await browser.close().catch(() => {})
log('driver done')
