// 临时：在 GitHub 的 Windows 临时机器上真装 Antigravity 桌面端，用这次改过的主进程代码从星芒的路子打开它，
// 看界面换没换成中文。核完就删（docs/COLLABORATION.md「一次性探测工作流」）。不碰账号、不连星芒的站。
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { createAntigravityService } from '../electron/antigravity-service'
import { installAntigravityDesktopWindows } from '../electron/antigravity-desktop-windows'
import { resolveBundledAntigravityChinesePackPath } from '../electron/antigravity-desktop-chinese'
import { parseWindowsAntigravityDebugPortListeners } from '../electron/antigravity-desktop-cdp'

interface Logged { level: string, event: string, message: string, detail?: Record<string, unknown> }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(events: Logged[], names: string[], timeoutMs: number): Promise<Logged | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = events.find((entry) => names.includes(entry.event))
    if (hit) return hit
    await sleep(500)
  }
  return null
}

async function evaluateOnPage(wsUrl: string, expression: string): Promise<unknown> {
  const Constructor = (globalThis as unknown as { WebSocket: new (url: string) => WebSocket }).WebSocket
  const socket = new Constructor(wsUrl)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve())
    socket.addEventListener('error', () => reject(new Error('page socket failed')))
  })
  const answer = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('evaluate timeout')), 10_000)
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number, result?: { result?: { value?: unknown } } }
      if (message.id === 1) {
        clearTimeout(timer)
        resolve(message.result?.result?.value)
      }
    })
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
  })
  socket.close()
  return answer
}

async function reloadPage(wsUrl: string): Promise<void> {
  const Constructor = (globalThis as unknown as { WebSocket: new (url: string) => WebSocket }).WebSocket
  const socket = new Constructor(wsUrl)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve())
    socket.addEventListener('error', () => reject(new Error('page socket failed')))
  })
  socket.send(JSON.stringify({ id: 1, method: 'Page.reload', params: {} }))
  await sleep(500)
  socket.close()
}

async function listPages(port: number): Promise<Array<{ type: string, url: string, webSocketDebuggerUrl?: string }>> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  return await response.json() as Array<{ type: string, url: string, webSocketDebuggerUrl?: string }>
}

const pageText = `(() => { const text = (document.body ? document.body.innerText : ''); const han = (text.match(/[\\u4e00-\\u9fff]/g) || []).length; const latin = (text.match(/[A-Za-z]/g) || []).length; return JSON.stringify({ title: document.title, han, latin, sample: text.replace(/\\s+/g, ' ').slice(0, 600) }) })()`

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('probe loaded (not Windows, nothing to do)')
    return
  }
  console.log('== install')
  const installed = await installAntigravityDesktopWindows({
    executionMode: 'same-user',
    onProgress: (progress) => { if (progress.phase !== 'downloading' || progress.percent === 0 || progress.percent === 99) console.log('install progress', progress) },
  })
  console.log('installed version', installed.version)

  const events: Logged[] = []
  const service = createAntigravityService({
    platform: 'win32',
    architecture: process.arch,
    env: process.env,
    userHome: os.homedir(),
    executionMode: 'same-user',
    enqueue: (_key, task) => task(),
    serializeSettingsWrite: (operation) => operation(),
    gatewayBaseUrl: () => { throw new Error('probe: relay not used') },
    accountSource: () => 'official',
    terminalEnvironment: (env) => env,
    fetch,
    desktopChinesePackPath: resolveBundledAntigravityChinesePackPath(process.cwd()),
    log: (level, event, message, detail) => {
      events.push({ level, event, message, ...(detail ? { detail } : {}) })
      console.log(`[log] ${level} ${event} ${message} ${detail ? JSON.stringify(detail) : ''}`)
    },
  })

  console.log('== first open (not running)')
  const first = await service.openDesktop(() => Promise.reject(new Error('probe: no key')))
  console.log('open result', first)
  const outcome = await waitFor(events, ['antigravity.desktop.chinese.applied', 'antigravity.desktop.chinese.skipped'], 150_000)
  console.log('chinese outcome', outcome ? outcome.event : 'none in 150s')
  const port = Number(outcome?.detail?.port)
  if (outcome?.event !== 'antigravity.desktop.chinese.applied' || !Number.isInteger(port)) {
    process.exitCode = 1
  }
  if (Number.isInteger(port) && port > 0) {
    const netstat = spawnSync('C:\\Windows\\System32\\netstat.exe', ['-a', '-n', '-o'], { encoding: 'utf8' })
    console.log('netstat listeners on port', JSON.stringify(parseWindowsAntigravityDebugPortListeners(netstat.stdout, port)))
    await sleep(5_000)
    const pages = await listPages(port)
    console.log('targets', JSON.stringify(pages.map((page) => ({ type: page.type, url: page.url.slice(0, 120) }))))
    for (const page of pages.filter((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl)) {
      console.log('page text before reload', page.url.slice(0, 80), await evaluateOnPage(page.webSocketDebuggerUrl ?? '', pageText))
    }
    const first = pages.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl && /^https:\/\/127\.0\.0\.1:|^vscode-file:/.test(entry.url))
    if (first?.webSocketDebuggerUrl) {
      await reloadPage(first.webSocketDebuggerUrl)
      await sleep(8_000)
      const after = (await listPages(port)).find((entry) => entry.type === 'page' && entry.url === first.url)
      if (after?.webSocketDebuggerUrl) console.log('page text after reload', await evaluateOnPage(after.webSocketDebuggerUrl, pageText))
    }
  }

  console.log('== second open (running)')
  const before = events.length
  const second = await service.openDesktop(() => Promise.reject(new Error('probe: no key')))
  console.log('open result', second)
  await sleep(5_000)
  console.log('events after second open', JSON.stringify(events.slice(before).map((entry) => entry.event)))
  const processes = spawnSync('C:\\Windows\\System32\\tasklist.exe', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
  console.log('Antigravity processes', processes.stdout.split(/\r?\n/).filter(Boolean).length)

  spawnSync('C:\\Windows\\System32\\taskkill.exe', ['/IM', 'Antigravity.exe', '/F', '/T'], { encoding: 'utf8' })
  console.log('== done')
  setTimeout(() => process.exit(), 1_000)
}

main().catch((error: unknown) => {
  console.error('probe failed', error)
  process.exit(1)
})
