// 临时探测：连上刚打开的 Codex 桌面端（调试口），打开设置里的「配置」「个性化」，记下多久能读出来。核完就删。
import { chromium } from 'playwright-core'

const round = process.argv[2] ?? '1'
const port = Number(process.argv[3] ?? '9229')
const started = Date.now()
function t() {
  return ((Date.now() - started) / 1000).toFixed(1).padStart(6)
}
function log(...args) {
  console.log(`[r${round} ${t()}s]`, ...args)
}
function squash(text, max = 500) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}
async function waitForPort() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return await res.json()
    } catch {}
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('debug port never opened')
}

const version = await waitForPort()
log('debug port up', squash(JSON.stringify(version), 300))
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
let page = null
for (let i = 0; i < 60 && !page; i += 1) {
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      const url = p.url()
      if (!url.startsWith('devtools:') && !url.startsWith('about:')) page = p
    }
  }
  if (!page) await new Promise((r) => setTimeout(r, 1000))
}
if (!page) throw new Error('no app page')
log('page', page.url())
page.on('console', (msg) => {
  const text = squash(msg.text(), 400)
  if (/queue|config|settings|timeout|timed out|failed|error|warn|mcp|requirement/i.test(text)) log('console', msg.type(), text)
})
page.on('pageerror', (err) => log('pageerror', squash(err.message, 300)))

async function bodyText() {
  try {
    return squash(await page.evaluate(() => document.body?.innerText ?? ''), 2500)
  } catch (error) {
    return `<<evaluate failed: ${squash(error.message, 120)}>>`
  }
}
async function watch(label, seconds, stopWhen) {
  let last = ''
  const until = Date.now() + seconds * 1000
  while (Date.now() < until) {
    const text = await bodyText()
    if (text !== last) {
      log(label, '|', text)
      last = text
    }
    if (stopWhen && stopWhen(text)) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

// 先看它自己起来，最多 90 秒，界面稳定 10 秒就往下走
{
  let last = ''
  let stableSince = Date.now()
  const until = Date.now() + 90_000
  while (Date.now() < until) {
    const text = await bodyText()
    if (text !== last) {
      log('startup |', text)
      last = text
      stableSince = Date.now()
    }
    if (Date.now() - stableSince > 10_000 && text.length > 40) break
    await new Promise((r) => setTimeout(r, 1000))
  }
}
log('url now', page.url())

async function clickables() {
  return await page.evaluate(() => [...document.querySelectorAll('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=option],[role=radio],label')]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).slice(0, 120))
}
// 在看得见的元素里找自己那段字正好是 pattern 的那一个，点它
async function clickExact(source) {
  const marked = await page.evaluate((src) => {
    const re = new RegExp(src)
    document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
    const all = [...document.querySelectorAll('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=option],[role=radio],label,li,span,div')]
    const hit = all.find((el) => el.getClientRects().length > 0 && re.test((el.textContent || '').replace(/\s+/g, ' ').trim()))
    if (!hit) return null
    const target = hit.closest('button,[role=button],a,[role=link],[role=tab],[role=menuitem],[role=option],[role=radio],label') || hit
    target.setAttribute('data-probe-target', '1')
    return (target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  }, source)
  if (!marked) return null
  await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('click failed', squash(error.message, 200)))
  return marked
}

// 新装第一次打开有一套问卷：能跳过就跳过，不能就选一项再继续，最多 12 步
for (let step = 0; step < 12; step += 1) {
  const text = await bodyText()
  const hit = await clickExact('^(前往 ChatGPT|Go to ChatGPT|Take me to ChatGPT)$')
    ?? await clickExact('^(跳过|Skip|稍后|Not now|以后再说)$')
    ?? ((/工程|Engineering/.test(text) ? (await clickExact('^(工程|Engineering)$'), await clickExact('^(继续|Continue)$')) : null))
    ?? await clickExact('^(继续|Continue|下一步|Next|开始使用|Get started|完成|Done)$')
  if (!hit) break
  log('onboarding click', hit)
  await new Promise((r) => setTimeout(r, 2500))
  log('onboarding now |', await bodyText())
}
log('clickables before settings', squash((await clickables()).join(' | '), 1500))

const settingsNav = /^(配置|Configuration)$/
async function settingsOpen() {
  return (await clickables()).some((label) => settingsNav.test(label))
}
async function clickByAria(source) {
  const marked = await page.evaluate((src) => {
    const re = new RegExp(src, 'i')
    document.querySelectorAll('[data-probe-target]').forEach((el) => el.removeAttribute('data-probe-target'))
    const hit = [...document.querySelectorAll('[aria-label]')].find((el) => el.getClientRects().length > 0 && re.test(el.getAttribute('aria-label')))
    if (!hit) return null
    hit.setAttribute('data-probe-target', '1')
    return hit.getAttribute('aria-label')
  }, source)
  if (!marked) return null
  await page.locator('[data-probe-target="1"]').first().click({ timeout: 5000 }).catch((error) => log('click failed', squash(error.message, 200)))
  return marked
}
async function openSettings() {
  for (const opener of ['profile|个人资料|个人', '^(File|文件)$']) {
    const menu = opener.startsWith('^') ? await clickExact(opener) : await clickByAria(opener)
    log('menu opener', opener, '->', menu)
    await new Promise((r) => setTimeout(r, 1500))
    log('menu items', squash((await clickables()).join(' | '), 1500))
    const hit = await clickExact('^(设置|Settings)(…|\\.\\.\\.)?\\s*(Ctrl.*)?$')
    log('settings item ->', hit)
    await new Promise((r) => setTimeout(r, 2500))
    if (await settingsOpen()) return opener
    await page.keyboard.press('Escape')
    await new Promise((r) => setTimeout(r, 800))
  }
  return null
}

const how = await openSettings()
log('settings opened via', how, 'url', page.url())
log('clickables in settings', squash((await clickables()).join(' | '), 2000))
const loadingPattern = /Loading settings|正在加载设置|加载设置|加载中|Loading/

for (const [name, pattern] of [['config', '^(配置|Configuration)$'], ['personalization', '^(个性化|Personali[sz]ation)$']]) {
  const clickedAt = Date.now()
  const hit = await clickExact(pattern)
  if (!hit) {
    log(name, 'nav item not found')
    continue
  }
  let sawLoading = false
  let last = ''
  let doneAt = null
  while (Date.now() - clickedAt < 240_000) {
    const text = await bodyText()
    if (text !== last) {
      log(name, '|', text)
      last = text
    }
    if (loadingPattern.test(text)) sawLoading = true
    else if (Date.now() - clickedAt > 3000) { doneAt = Date.now(); break }
    await new Promise((r) => setTimeout(r, 1000))
  }
  log(name, 'RESULT', doneAt ? 'loaded' : 'STILL LOADING after 240s', 'sawLoading', sawLoading, 'ms', (doneAt ?? Date.now()) - clickedAt)
}
await browser.close().catch(() => {})
log('driver done')
