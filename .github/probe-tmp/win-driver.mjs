// 临时探测：连上刚打开的 Codex 桌面端（调试口），打开设置里的「配置」「个性化」，记下多久能读出来。核完就删。
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const round = process.argv[2] ?? '1'
setTimeout(() => { console.log('[driver] watchdog exit'); process.exit(0) }, 17 * 60 * 1000).unref()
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


// 浏览器那一层的跟踪：取样在别的线程，界面主线程卡死也录得到
const bcdp = await browser.newBrowserCDPSession()
let tracingOn = false
let tracingStartedAt = 0
async function startTracing() {
  try {
    await bcdp.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { recordMode: 'recordContinuously', includedCategories: ['disabled-by-default-v8.cpu_profiler', 'toplevel', 'v8.execute'] } })
    tracingOn = true
    tracingStartedAt = Date.now()
    log('tracing started')
  } catch (error) { log('tracing start failed', squash(error.message, 200)) }
}
async function stopTracingAndSummarize() {
  if (!tracingOn) return
  tracingOn = false
  try {
    const complete = new Promise((res) => bcdp.once('Tracing.tracingComplete', res))
    await bcdp.send('Tracing.end')
    const { stream } = await complete
    const parts = []
    for (;;) {
      const r = await bcdp.send('IO.read', { handle: stream, size: 4 << 20 })
      parts.push(r.base64Encoded ? Buffer.from(r.data, 'base64').toString('utf8') : r.data)
      if (r.eof) break
    }
    await bcdp.send('IO.close', { handle: stream }).catch(() => {})
    const raw = parts.join('')
    log('trace bytes', raw.length)
    const parsed = JSON.parse(raw)
    const events = Array.isArray(parsed) ? parsed : parsed.traceEvents
    const names = new Map()
    for (const ev of events) if (ev.name === 'process_name' || ev.name === 'thread_name') names.set(`${ev.pid}:${ev.name === 'thread_name' ? ev.tid : ''}`, ev.args?.name)
    // top-level task time per pid/thread
    const busy = new Map()
    const byName = new Map()
    for (const ev of events) {
      if (ev.ph !== 'X' || typeof ev.dur !== 'number') continue
      if (ev.name === 'ThreadControllerImpl::RunTask' || ev.name === 'RunTask') {
        const k = `${ev.pid}:${ev.tid}`
        busy.set(k, (busy.get(k) ?? 0) + ev.dur)
      }
      if (['FunctionCall', 'EvaluateScript', 'v8.run', 'Layout', 'UpdateLayoutTree', 'Paint', 'PrePaint', 'Layerize', 'ParseHTML', 'MinorGC', 'MajorGC', 'V8.GC_SCAVENGER', 'V8.GC_MARK_COMPACTOR', 'TimerFire', 'EventDispatch', 'FireAnimationFrame', 'v8.callFunction', 'V8.Execute'].includes(ev.name)) {
        const k = `${ev.pid} ${ev.name}`
        byName.set(k, (byName.get(k) ?? 0) + ev.dur)
      }
    }
    for (const [k, v] of [...busy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) log('TRACE busy', k, names.get(`${k.split(':')[0]}:`) ?? '', names.get(k) ?? '', Math.round(v / 1000), 'ms')
    for (const [k, v] of [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)) log('TRACE kind', k, Math.round(v / 1000), 'ms')
    // CPU samples
    const nodes = new Map()
    const counts = new Map()
    for (const ev of events) {
      if (ev.name !== 'ProfileChunk') continue
      const prof = ev.args?.data?.cpuProfile
      if (!prof) continue
      const base = `${ev.pid}:${ev.id}`
      for (const n of prof.nodes ?? []) nodes.set(`${base}:${n.id}`, { cf: n.callFrame, parent: n.parent == null ? null : `${base}:${n.parent}`, pid: ev.pid })
      for (const sid of prof.samples ?? []) { const key = `${base}:${sid}`; counts.set(key, (counts.get(key) ?? 0) + 1) }
    }
    const perPid = new Map()
    for (const [k, c] of counts) { const pid = k.split(':')[0]; perPid.set(pid, (perPid.get(pid) ?? 0) + c) }
    log('TRACE samples per pid', JSON.stringify([...perPid.entries()]))
    const top = [...perPid.entries()].sort((a, b) => b[1] - a[1])[0]
    if (!top) return
    const [pid, total] = top
    const self = new Map()
    const incl = new Map()
    const label = (cf) => `${cf.functionName || '(anon)'} ${String(cf.url || '').split('/').pop()}:${cf.lineNumber}:${cf.columnNumber}`
    for (const [k, c] of counts) {
      if (!k.startsWith(`${pid}:`)) continue
      const n = nodes.get(k)
      if (!n) continue
      self.set(label(n.cf), (self.get(label(n.cf)) ?? 0) + c)
      const seen = new Set()
      let cur = n
      let depth = 0
      while (cur && depth < 200) {
        const l = label(cur.cf)
        if (!seen.has(l)) { seen.add(l); incl.set(l, (incl.get(l) ?? 0) + c) }
        cur = cur.parent ? nodes.get(cur.parent) : null
        depth += 1
      }
    }
    for (const [k, v] of [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) log('TRACE self', pid, `${(100 * v / total).toFixed(1)}%`, k)
    for (const [k, v] of [...incl.entries()].sort((a, b) => b[1] - a[1]).slice(0, 45)) log('TRACE incl', pid, `${(100 * v / total).toFixed(1)}%`, k)
  } catch (error) { log('tracing summarize failed', squash(error.message, 300)) }
}

function durableStarts(t0, t1) {
  try {
    const pk = path.join(process.env.LOCALAPPDATA, 'Packages')
    let n = 0
    for (const d of fs.readdirSync(pk).filter((x) => x.startsWith('OpenAI.Codex'))) {
      const root = path.join(pk, d, 'LocalCache', 'Local', 'Codex', 'Logs')
      const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) { if (!line.includes('Starting app-server connection hostId=durable')) continue; const t = Date.parse(line.slice(0, 24)); if (t >= t0 && t <= t1) n += 1 } } }
      if (fs.existsSync(root)) walk(root)
    }
    return n
  } catch (error) { return `err ${error.message}` }
}
async function stage(label, ms) {
  const t0 = Date.now()
  await new Promise((r) => setTimeout(r, ms))
  const t1 = Date.now()
  log('STAGE', label, 'durableStarts', durableStarts(t0, t1), 'in', Math.round((t1 - t0) / 1000), 's | eval', await evalLatency(), '| cpu', cpu())
}
await stage('home idle', 45000)
if (process.env.PROBE_DROP_DURABLE === '1') {
  log('bridge', await page.evaluate(() => {
    const d = Object.getOwnPropertyDescriptor(window, 'electronBridge')
    const b = window.electronBridge
    return JSON.stringify({ keys: b ? Object.keys(b) : null, writable: d?.writable, configurable: d?.configurable, frozen: b ? Object.isFrozen(b) : null })
  }).catch((error) => `<<${error.message}>>`))
  log('drop install', await page.evaluate(() => {
    const st = globalThis.__probeDrop = { portSeen: 0, portDropped: 0, bridgeSeen: 0, bridgeDropped: 0, samples: [], bridgeWrapped: [] }
    const text = (value) => { try { return typeof value === 'string' ? value : JSON.stringify(value) } catch { return '' } }
    const origPost = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (message, ...rest) {
      st.portSeen += 1
      const t = text(message)
      if (st.samples.length < 10) st.samples.push('port ' + String(t).slice(0, 260))
      if (t && t.includes('"durable"')) { st.portDropped += 1; return }
      return origPost.call(this, message, ...rest)
    }
    const b = window.electronBridge
    if (b) {
      for (const key of Object.keys(b)) {
        const fn = b[key]
        if (typeof fn !== 'function') continue
        try {
          b[key] = function (...args) {
            st.bridgeSeen += 1
            const t = text(args)
            if (st.samples.length < 20) st.samples.push('bridge ' + key + ' ' + String(t).slice(0, 260))
            if (t && t.includes('"durable"')) { st.bridgeDropped += 1; return undefined }
            return fn.apply(this, args)
          }
          if (b[key] !== fn) st.bridgeWrapped.push(key)
        } catch (error) { st.samples.push('wrap failed ' + key + ' ' + error.message) }
      }
    }
    return 'installed'
  }).catch((error) => `<<${error.message}>>`))
  await new Promise((r) => setTimeout(r, 8000))
  log('drop stats home', await page.evaluate(() => JSON.stringify(globalThis.__probeDrop)).catch((error) => `<<${error.message}>>`))
}
const how = await openSettings()
await stage('settings general page', 30000)
if (process.env.PROBE_DROP_DURABLE === '1') log('drop stats settings', await Promise.race([page.evaluate(() => JSON.stringify({ ...globalThis.__probeDrop, samples: globalThis.__probeDrop?.samples?.slice(-12) })), new Promise((res) => setTimeout(() => res('<<timeout>>'), 15000))]).catch((error) => `<<${error.message}>>`))
log('settings opened via', how, 'url', page.url())
log('clickables in settings', squash((await clickables()).join(' | '), 2000))
const loadingPattern = /Loading settings|正在加载设置|加载设置|加载中|Loading/

function codexLogTail(maxLines) {
  try {
    const pk = path.join(process.env.LOCALAPPDATA, 'Packages')
    const files = []
    for (const d of fs.readdirSync(pk).filter((n) => n.startsWith('OpenAI.Codex'))) {
      const root = path.join(pk, d, 'LocalCache', 'Local', 'Codex', 'Logs')
      const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else files.push(f) } }
      if (fs.existsSync(root)) walk(root)
    }
    const lines = []
    for (const f of files) {
      for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) if (line) lines.push(line)
    }
    lines.sort()
    return lines.filter((l) => !/hostId=durable|remote_connections\.manager_state_set|windows_core_runtime_component/.test(l)).slice(-maxLines)
  } catch (error) {
    return [`<<log read failed ${error.message}>>`]
  }
}
async function evalLatency() {
  const t0 = Date.now()
  const r = await Promise.race([page.evaluate(() => 1 + 1).then(() => 'ok'), new Promise((res) => setTimeout(() => res('TIMEOUT>15s'), 15000))])
  return `${r} ${Date.now() - t0}ms`
}
async function profileRenderer(seconds) {
  try {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.start')
    await new Promise((r) => setTimeout(r, seconds * 1000))
    const { profile } = await cdp.send('Profiler.stop')
    const total = profile.samples.length || 1
    const agg = new Map()
    for (const n of profile.nodes) {
      const cf = n.callFrame
      const key = `${cf.functionName || '(anon)'} ${cf.url.split('/').pop()}:${cf.lineNumber}:${cf.columnNumber}`
      agg.set(key, (agg.get(key) ?? 0) + (n.hitCount ?? 0))
    }
    const top = [...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${(100 * v / total).toFixed(1)}% ${k}`)
    await cdp.detach().catch(() => {})
    return top
  } catch (error) {
    return [`<<profile failed ${squash(error.message, 200)}>>`]
  }
}
function cpu() {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', "Get-Process | Where-Object { $_.Path -like '*OpenAI.Codex*' } | Sort-Object CPU -Descending | Select-Object -First 8 Name,Id,@{n='CPU';e={[int]$_.CPU}},@{n='MB';e={[int]($_.WS/1MB)}} | Format-Table -HideTableHeaders | Out-String -Width 200"], { encoding: 'utf8', timeout: 20000 }).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ; ')
  } catch (error) {
    return `<<cpu failed ${error.message}>>`
  }
}
async function diagnose(label) {
  log('DIAG', label, 'eval', await evalLatency())
  log('DIAG', label, 'cpu', cpu())
  for (const line of codexLogTail(40)) log('DIAG', label, 'log', squash(line, 420))
}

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
  const diagAt = [30_000, 100_000]
  while (Date.now() - clickedAt < 150_000) {
    const text = await Promise.race([bodyText(), new Promise((res) => setTimeout(() => res('<<bodyText timeout 20s>>'), 20000))])
    if (text !== last) {
      log(name, '|', text.slice(-700))
      last = text
    }
    if (loadingPattern.test(text) || text.startsWith('<<')) sawLoading = true
    else if (Date.now() - clickedAt > 3000) { doneAt = Date.now(); break }
    if (tracingOn && Date.now() - tracingStartedAt > 120_000) await stopTracingAndSummarize()
    if (diagAt.length && Date.now() - clickedAt > diagAt[0]) {
      diagAt.shift()
      await diagnose(`${name}@${Math.round((Date.now() - clickedAt) / 1000)}s`)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  log(name, 'RESULT', doneAt ? 'loaded' : 'STILL LOADING after 150s', 'sawLoading', sawLoading, 'ms', (doneAt ?? Date.now()) - clickedAt)
  if (!doneAt) {
    log('retry: click 常规 then', name, 'again')
    await clickExact('^(常规|General)$')
    await new Promise((r) => setTimeout(r, 3000))
    await clickExact(pattern)
    await new Promise((r) => setTimeout(r, 8000))
    log(name, 'after retry |', (await bodyText()).slice(-700))
  }
}
for (const [name, pattern] of [['connections', '^(连接|Connections)$'], ['environments', '^(环境|Environments)$']]) {
  const hit = await clickExact(pattern)
  await new Promise((r) => setTimeout(r, 4000))
  const text = await Promise.race([bodyText(), new Promise((res) => setTimeout(() => res('<<bodyText timeout 20s>>'), 20000))])
  log(name, hit ? 'opened' : 'not found', '|', text.slice(-900))
}
await stage('after pages', 20000)
await browser.close().catch(() => {})
log('driver done')
