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
    return squash(await page.evaluate(() => document.body?.innerText ?? ''), 900)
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
const labels = await page.evaluate(() => [...document.querySelectorAll('button,[role=button],a,[role=link],[role=tab],[role=menuitem]')]
  .map((el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())
  .filter(Boolean).slice(0, 80))
log('clickables', squash(labels.join(' | '), 1500))

async function openSettings() {
  await page.keyboard.press('Control+Comma')
  await new Promise((r) => setTimeout(r, 2000))
  let text = await bodyText()
  if (/个性化|Personali[sz]ation/.test(text)) return 'shortcut'
  const candidate = page.locator('button[aria-label*="设置"], button[aria-label*="Settings"], [role=button][aria-label*="设置"], [role=button][aria-label*="Settings"]').first()
  if (await candidate.count()) {
    await candidate.click({ timeout: 5000 }).catch(() => {})
    await new Promise((r) => setTimeout(r, 2000))
    text = await bodyText()
    if (/个性化|Personali[sz]ation/.test(text)) return 'aria'
  }
  const byText = page.getByText(/^(设置|Settings)$/).first()
  if (await byText.count()) {
    await byText.click({ timeout: 5000 }).catch(() => {})
    await new Promise((r) => setTimeout(r, 2000))
    text = await bodyText()
    if (/个性化|Personali[sz]ation/.test(text)) return 'text'
  }
  return null
}

const how = await openSettings()
log('settings opened via', how, 'url', page.url())
const loadingPattern = /Loading settings|正在加载设置|加载设置|加载中/

for (const [name, pattern] of [['config', /^(配置|Configuration|Config)$/], ['personalization', /^(个性化|Personali[sz]ation)$/]]) {
  const item = page.getByText(pattern).first()
  if (!(await item.count())) {
    log(name, 'nav item not found')
    continue
  }
  const clickedAt = Date.now()
  await item.click({ timeout: 5000 }).catch((error) => log(name, 'click failed', squash(error.message, 200)))
  let sawLoading = false
  const done = await watch(name, 240, (text) => {
    if (loadingPattern.test(text)) sawLoading = true
    return Date.now() - clickedAt > 3000 && !loadingPattern.test(text)
  })
  log(name, 'RESULT', done ? 'loaded' : 'STILL LOADING after 240s', 'sawLoading', sawLoading, 'ms', Date.now() - clickedAt)
}
await browser.close().catch(() => {})
log('driver done')
