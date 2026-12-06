// 临时：经调试口读 Codex 界面文字、截图，核完就删
const [port, label, shot] = process.argv.slice(2)
const deadline = Date.now() + 120_000
let target = null
while (Date.now() < deadline && !target) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    target = list.find((t) => t.type === 'page' && /^app:\/\//.test(t.url)) ?? null
  } catch {}
  if (!target) await new Promise((r) => setTimeout(r, 2000))
}
if (!target) { console.log(`CDP ${label}: no app page`); process.exit(0) }
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let id = 0
const pending = new Map()
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
}
function send(method, params = {}) {
  return new Promise((resolve) => { const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })) })
}
const text = await send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true, timeout: 15000 })
const body = text.result?.result?.value ?? JSON.stringify(text).slice(0, 500)
console.log(`UITEXT ${label} url=${target.url.slice(0, 80)}`)
console.log(String(body).slice(0, 3000).replace(/\n+/g, ' | '))
for (const name of ['XmProjAlpha', 'XmProjBeta', 'XmProjGamma']) console.log(`HAS ${label} ${name}=${String(body).includes(name)}`)
if (shot) {
  const img = await send('Page.captureScreenshot', { format: 'jpeg', quality: 45 })
  if (img.result?.data) {
    console.log(`SHOTBEGIN ${label}`)
    for (let i = 0; i < img.result.data.length; i += 200) console.log(img.result.data.slice(i, i + 200))
    console.log(`SHOTEND ${label}`)
  }
}
ws.close()
process.exit(0)
