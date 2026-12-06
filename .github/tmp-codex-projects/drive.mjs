// 临时：经调试口点掉 Codex 首次问卷、点「信任文件夹」，核完就删
const [port, action] = process.argv.slice(2)
async function connect() {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const target = list.find((t) => t.type === 'page' && /^app:\/\//.test(t.url))
      if (target) {
        const ws = new WebSocket(target.webSocketDebuggerUrl)
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
        return ws
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 2000))
  }
  return null
}
const ws = await connect()
if (!ws) { console.log(`DRIVE ${action}: no page`); process.exit(0) }
let id = 0
const pending = new Map()
ws.onmessage = (event) => { const m = JSON.parse(event.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
function evaluate(expression) {
  return new Promise((resolve) => { const n = ++id; pending.set(n, (m) => resolve(m.result?.result?.value)); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true, timeout: 15000 } })) })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const helpers = `
  function visible(el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  function clickables() { return [...document.querySelectorAll('button, [role=button], [role=option], [role=radio], [role=checkbox], [role=menuitem], label, a')].filter(visible) }
  function label(el) { return (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ') }
`
async function buttons() { return evaluate(`(() => { ${helpers} return clickables().map(label).filter(Boolean).slice(0, 60) })()`) }
async function click(texts) {
  return evaluate(`(() => { ${helpers} const want = ${JSON.stringify(texts)}; for (const t of want) { const el = clickables().find((e) => label(e) === t); if (el && !el.disabled && el.getAttribute('aria-disabled') !== 'true') { el.click(); return t } } return null })()`)
}
async function bodyText() { return evaluate('document.body ? document.body.innerText.slice(0, 600).replace(/\\n+/g, " | ") : ""') }
if (action === 'onboard') {
  for (let i = 0; i < 15; i++) {
    const text = await bodyText()
    const list = await buttons()
    console.log(`DRIVE onboard#${i} text=${text.slice(0, 200)}`)
    console.log(`DRIVE onboard#${i} buttons=${JSON.stringify(list)}`)
    let clicked = null
    if (/describes your work/i.test(text)) { clicked = await click(['Engineering']); await sleep(800) }
    const next = await click(['Continue', 'Skip', 'Skip for now', 'Not now', 'Maybe later', 'Next', 'Done', 'Get started', 'Start building', "Let's go", 'Got it', 'Close'])
    console.log(`DRIVE onboard#${i} clicked=${clicked} next=${next}`)
    if (!clicked && !next) break
    await sleep(2500)
  }
} else if (action === 'trust') {
  for (let i = 0; i < 5; i++) {
    const done = await click(['Trust folder', 'Trust'])
    console.log(`DRIVE trust#${i} clicked=${done}`)
    if (done) break
    await sleep(2000)
  }
  await sleep(3000)
}
ws.close()
process.exit(0)
