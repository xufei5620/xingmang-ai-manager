// One-off probe helper (delete after use). Reads what the Codex window shows over CDP.
// usage: node cdp.mjs <port> text <label> | node cdp.mjs <port> close
import { writeFileSync } from 'node:fs'

const [port, mode, label = 'run'] = process.argv.slice(2)
const base = `http://127.0.0.1:${port}`

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function json(path) {
  const response = await fetch(base + path)
  return response.json()
}

async function waitFor(fn, timeoutMs) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last } catch {}
    await sleep(1000)
  }
  return last
}

function session(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
  }
  const open = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  return {
    open,
    send(method, params = {}) {
      const current = ++id
      ws.send(JSON.stringify({ id: current, method, params }))
      return new Promise((resolve) => pending.set(current, resolve))
    },
    close() { ws.close() },
  }
}

if (mode === 'close') {
  const version = await waitFor(() => json('/json/version'), 10000)
  const browser = session(version.webSocketDebuggerUrl)
  await browser.open
  await browser.send('Browser.close')
  console.log('Browser.close sent')
  process.exit(0)
}

const page = await waitFor(async () => {
  const list = await json('/json/list')
  return list.find((target) => target.type === 'page' && !target.url.startsWith('devtools://'))
}, 90000)
if (!page) { console.log('no page target'); process.exit(1) }
console.log('targets:', JSON.stringify((await json('/json/list')).map((t) => [t.type, t.url.slice(0, 120)])))
const client = session(page.webSocketDebuggerUrl)
await client.open

async function read() {
  const result = await client.send('Runtime.evaluate', {
    expression: 'JSON.stringify({lang: document.documentElement.lang, href: location.href, text: (document.body && document.body.innerText || "").slice(0, 800)})',
    returnByValue: true,
  })
  return JSON.parse(result.result?.result?.value ?? '{}')
}

const first = await waitFor(async () => { const r = await read(); return (r.text || '').trim().length > 20 ? r : null }, 90000)
await sleep(20000)
const settled = await read()
const cjk = (settled.text || '').match(/[一-鿿]/g)?.length ?? 0
console.log(`RESULT ${label}: lang=${settled.lang} cjkChars=${cjk} href=${settled.href}`)
console.log(`TEXT ${label}: ${JSON.stringify((settled.text || '').replace(/\s+/g, ' ').slice(0, 400))}`)
if (!first) console.log(`note ${label}: page text never exceeded 20 chars within 90s`)
const shot = await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 40 })
if (shot.result?.data) writeFileSync(`shot-${label}.jpg`, Buffer.from(shot.result.data, 'base64'))
client.close()
process.exit(0)
