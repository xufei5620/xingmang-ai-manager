// 临时：核 Antigravity（命令行 agy 和桌面端）读不读 ~/.gemini/config/config.json 顶层的 gateway / models，
// 不设环境变量、从开始菜单或程序坞那样打开时也走它，环境变量和文件同时有时听谁的。核完就删
// （docs/COLLABORATION.md「一次性探测工作流」）。只连本机假接口，不碰中转，不读任何密钥。
'use strict'

const { execFile, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const isWindows = process.platform === 'win32'
const work = path.join(os.tmpdir(), 'agy-config-probe')
const home = os.homedir()
const configPath = path.join(home, '.gemini', 'config', 'config.json')
const cliFeed = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/'
const desktopFeed = 'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/'

const keys = { file: 'probe-file-key-AAAA', env: 'probe-env-key-BBBB', file2: 'probe-file2-key-CCCC' }
const ports = { A: 18080, B: 18081 }
const requests = []

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function section(title) {
  console.log(`\n================ ${title} (${new Date().toISOString().slice(11, 19)}) ================`)
}

function keyLabel(value) {
  if (!value) return '(none)'
  for (const [label, key] of Object.entries(keys)) {
    if (value === `Bearer ${key}` || value === key) return label
  }
  return '(other)'
}

function startFake(label, port) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`)
      let thinking = null
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const config = (body.generationConfig || {}).thinkingConfig || {}
        thinking = config.thinkingLevel || config.thinkingBudget || null
      } catch { /* not JSON */ }
      const entry = {
        tag: currentTag,
        server: label,
        method: req.method,
        path: url.pathname,
        bearer: keyLabel(req.headers.authorization),
        googKey: keyLabel(req.headers['x-goog-api-key']),
        thinking,
      }
      requests.push(entry)
      const call = /\/models\/([^/:]+):(streamGenerateContent|generateContent|countTokens)$/.exec(url.pathname)
      if (call) {
        const candidate = {
          candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP', index: 0 }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
          modelVersion: call[1],
        }
        if (call[2] === 'countTokens') return send(res, 200, { totalTokens: 5 })
        if (call[2] === 'streamGenerateContent' && url.searchParams.has('alt')) {
          return send(res, 200, `data: ${JSON.stringify(candidate)}\r\n\r\n`, 'text/event-stream')
        }
        return send(res, 200, call[2] === 'streamGenerateContent' ? [candidate] : candidate)
      }
      if (url.pathname.replace(/\/$/, '').endsWith('/models')) {
        const names = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon-max', 'gemini-3.8-flash']
        return send(res, 200, {
          object: 'list',
          data: names.map((id) => ({ id, object: 'model', owned_by: 'relay' })),
          models: names.map((name) => ({ name: `models/${name}`, displayName: name, supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] })),
        })
      }
      return send(res, 404, { error: { code: 404, message: 'not found in fake', status: 'NOT_FOUND' } })
    })
  })
  server.listen(port, '127.0.0.1')
  return server
}

function send(res, status, payload, type = 'application/json') {
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': data.length })
  res.end(data)
}

let currentTag = 'start'

function summary(tag) {
  const seen = requests.filter((entry) => entry.tag === tag)
    .map((entry) => `${entry.server}:${entry.method} ${entry.path} bearer=${entry.bearer} goog=${entry.googKey}${entry.thinking ? ` [${entry.thinking}]` : ''}`)
  return seen.length ? [...new Set(seen)].join('\n    ') : '(nothing reached either fake endpoint)'
}

/** 网关那一段：wireProtocol 只写 genai。models 给了就写成菜单。 */
function gatewayConfig({ port, key, models, enabled = true, extra = {} }) {
  const gateway = { url: `http://127.0.0.1:${port}`, apiKey: key, wireProtocol: 'genai' }
  if (enabled !== null) gateway.enabled = enabled
  const config = { ...extra, gateway }
  if (models) config.models = { defaultModelId: models[0], list: models.map((modelId) => ({ modelId })) }
  return config
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  if (config === null) {
    fs.rmSync(configPath, { force: true })
    return
  }
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
}

function showConfig(label) {
  let text
  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch (error) {
    console.log(`config.json (${label}): unreadable: ${error.code}`)
    return
  }
  try {
    const parsed = JSON.parse(text)
    const masked = JSON.parse(JSON.stringify(parsed))
    if (masked.gateway && typeof masked.gateway.apiKey === 'string') masked.gateway.apiKey = keyLabel(masked.gateway.apiKey)
    console.log(`config.json (${label}): ${JSON.stringify(masked).slice(0, 1500)}`)
  } catch {
    console.log(`config.json (${label}) is not JSON: ${text.slice(0, 300)}`)
  }
}

function cleanEnv(extra = {}) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (/^AGY_/i.test(name) || /^GEMINI_/i.test(name) || /^GOOGLE_/i.test(name)) continue
    env[name] = value
  }
  return { ...env, ...extra }
}

function run(executable, argv, options = {}) {
  return new Promise((resolve) => {
    execFile(executable, argv, { timeout: options.timeoutMs ?? 90_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? error.signal ?? 'error') : 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

function oneLine(text, limit = 500) {
  return text.replace(/\s+/g, ' ').trim().slice(0, limit)
}

async function download(url, file) {
  const response = await fetch(url, { redirect: 'error' })
  if (!response.ok) throw new Error(`download ${url} -> ${response.status}`)
  const data = Buffer.from(await response.arrayBuffer())
  fs.writeFileSync(file, data)
  return data
}

function sha512(data, encoding) {
  return crypto.createHash('sha512').update(data).digest(encoding)
}

// ---------------------------------------------------------------- command line

async function prepareCli() {
  const platform = isWindows ? 'windows_amd64' : (process.arch === 'arm64' ? 'darwin_arm64' : 'darwin_amd64')
  const manifest = await (await fetch(cliFeed + platform + '.json')).json()
  console.log('cli manifest', JSON.stringify({ version: manifest.version, url: manifest.url }))
  const archive = path.join(work, isWindows ? 'agy.exe' : 'agy.tar.gz')
  const data = await download(manifest.url, archive)
  const expected = String(manifest.sha512 || '')
  if (sha512(data, 'hex') !== expected.toLowerCase() && sha512(data, 'base64') !== expected) throw new Error('cli sha512 mismatch')
  if (isWindows) return archive
  const dir = path.join(work, 'cli')
  fs.mkdirSync(dir, { recursive: true })
  await run('/usr/bin/tar', ['-xzf', archive, '-C', dir])
  const executable = path.join(dir, 'antigravity')
  fs.chmodSync(executable, 0o755)
  return executable
}

async function cliCase(agy, tag, config, env, note) {
  section(`cli ${tag}: ${note}`)
  writeConfig(config)
  showConfig('before')
  const ws = path.join(work, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  currentTag = `${tag}/models`
  const models = await run(agy, ['models'], { cwd: ws, env: cleanEnv(env), timeoutMs: 60_000 })
  console.log(`agy models -> code ${models.code}\n${(models.stdout + models.stderr).split(/\r?\n/).slice(0, 30).map((line) => line.slice(0, 200)).join('\n')}`)
  console.log(`  requests: ${summary(currentTag)}`)
  currentTag = `${tag}/prompt`
  const prompt = await run(agy, ['-p', 'Reply with the single word pong'], { cwd: ws, env: cleanEnv(env), timeoutMs: 90_000 })
  console.log(`agy -p -> code ${prompt.code}: ${oneLine(prompt.stdout + ' | ' + prompt.stderr)}`)
  console.log(`  requests: ${summary(currentTag)}`)
}

async function probeCli() {
  section('command line: download')
  const agy = await prepareCli()
  const version = await run(agy, ['--version'], { env: cleanEnv(), timeoutMs: 30_000 })
  console.log('agy --version:', oneLine(version.stdout + version.stderr))
  const menu = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator']
  const envB = {
    AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${ports.B}`,
    AGY_LLM_GATEWAY_API_KEY: keys.env,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: 'gemini-4-carbon',
  }
  await cliCase(agy, 'file-only', gatewayConfig({ port: ports.A, key: keys.file, models: menu, extra: { userSettings: { probe: 'kept' } } }), {}, 'gateway+models in config.json, no AGY_* env')
  await cliCase(agy, 'file-and-env', gatewayConfig({ port: ports.A, key: keys.file, models: menu }), envB, 'file -> A/file-key, env -> B/env-key/carbon (all four)')
  await cliCase(agy, 'file-and-env-url', gatewayConfig({ port: ports.A, key: keys.file, models: menu }), { AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${ports.B}` }, 'file -> A/file-key, env has only the URL -> B')
  await cliCase(agy, 'file-no-enabled', gatewayConfig({ port: ports.A, key: keys.file, models: menu, enabled: null }), {}, 'gateway without "enabled"')
  await cliCase(agy, 'file-no-models', gatewayConfig({ port: ports.A, key: keys.file, models: null }), {}, 'gateway without "models" (does agy list the gateway models?)')
  await cliCase(agy, 'official', { userSettings: { probe: 'kept' } }, {}, 'no gateway, no env (should go back to Google sign-in, nothing reaches the fakes)')
  showConfig('after cli cases')
}

// ---------------------------------------------------------------- desktop app

async function prepareDesktop() {
  const feedName = isWindows ? 'latest-x64-win.yml' : (process.arch === 'arm64' ? 'latest-arm64-mac.yml' : 'latest-x64-mac.yml')
  const feed = await (await fetch(desktopFeed + feedName)).text()
  console.log(feed.split(/\r?\n/).filter((line) => !/sha512/.test(line)).join('\n'))
  const url = /url:\s*(\S+)/.exec(feed)?.[1]
  const digest = /sha512:\s*(\S+)/.exec(feed)?.[1]
  if (!url || !digest || new URL(url).origin !== 'https://storage.googleapis.com') throw new Error('unexpected desktop feed')
  const file = path.join(work, path.basename(new URL(url).pathname))
  const data = await download(url, file)
  if (sha512(data, 'base64') !== digest) throw new Error('desktop sha512 mismatch')
  if (isWindows) {
    const installed = await run(file, ['/S'], { timeoutMs: 600_000 })
    console.log('installer exit', installed.code)
    const executable = path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe')
    console.log('installed exe exists', fs.existsSync(executable))
    const shortcut = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk')
    console.log('start menu shortcut exists', fs.existsSync(shortcut))
    return { executable, shortcut }
  }
  const dir = path.join(home, 'Applications')
  fs.mkdirSync(dir, { recursive: true })
  const unpacked = await run('/usr/bin/ditto', ['-x', '-k', file, dir], { timeoutMs: 600_000 })
  console.log('ditto exit', unpacked.code, unpacked.stderr.slice(0, 200))
  const bundle = path.join(dir, 'Antigravity.app')
  console.log('bundle exists', fs.existsSync(bundle))
  return { bundle }
}

async function installPlaywright() {
  const dir = path.join(work, 'pw')
  fs.mkdirSync(dir, { recursive: true })
  const npm = isWindows ? 'npm.cmd' : 'npm'
  const result = await new Promise((resolve) => {
    const child = spawn(npm, ['i', '--no-save', '--no-package-lock', '--registry=https://registry.npmjs.org/', 'playwright-core@1.62.0'], { cwd: dir, shell: isWindows, stdio: 'ignore' })
    child.on('exit', (code) => resolve(code))
  })
  console.log('playwright-core install exit', result)
  return require(path.join(dir, 'node_modules', 'playwright-core'))
}

function clean(text) {
  return String(text || '').replace(/#t=[^\s"']*/g, '#t=REDACTED').replace(/\n{3,}/g, '\n\n')
}

async function bodyText(page) {
  return clean(await page.evaluate(() => (document.body ? document.body.innerText : '')).catch((error) => `evaluate failed: ${error.message}`))
}

async function findEditor(page) {
  for (const selector of ['textarea', '[contenteditable="true"]', '[role="textbox"]']) {
    for (const handle of await page.$$(selector)) {
      if (await handle.isVisible().catch(() => false)) return handle
    }
  }
  return null
}

async function modelButton(page) {
  const found = await page.evaluateHandle(() => {
    const pattern = /(Gemini|gemini-|Orchestrat|Claude)/
    const all = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup], [role="combobox"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && pattern.test(el.innerText || el.getAttribute('aria-label') || '')
      })
      .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)
    return all[0] || null
  })
  return found.asElement()
}

async function connect(chromium, port) {
  for (let i = 0; i < 90; i += 1) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    } catch {
      await sleep(1000)
    }
  }
  return null
}

async function mainPage(browser) {
  for (let i = 0; i < 30; i += 1) {
    const pages = browser.contexts().flatMap((context) => context.pages())
    const page = pages.find((candidate) => candidate.url().startsWith('https://127.0.0.1')) || pages.find((candidate) => /workbench/.test(candidate.url())) || pages[0]
    if (page) return page
    await sleep(1000)
  }
  return null
}

async function reachEditor(page) {
  let editor = await findEditor(page)
  for (let step = 0; step < 10 && !editor; step += 1) {
    let clicked = false
    for (const button of await page.$$('button, [role="button"], a')) {
      const label = ((await button.innerText().catch(() => '')) || '').trim()
      if (/^(continue|next|skip|get started|start|accept|agree|i agree|done|ok|got it|let'?s go|finish|use default|dark|light)\b/i.test(label) && await button.isVisible().catch(() => false)) {
        console.log(`click: ${label.slice(0, 40)}`)
        await button.click().catch((error) => console.log('click failed', error.message))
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

async function dumpMenu(page) {
  const button = await modelButton(page)
  if (!button) {
    console.log('no model button found')
    return
  }
  console.log('model button text:', JSON.stringify(await button.innerText().catch(() => '')))
  const before = (await bodyText(page)).split('\n')
  await button.click().catch(() => {})
  await sleep(2000)
  const added = (await bodyText(page)).split('\n').filter((line) => !before.includes(line))
  console.log('--- menu rows:\n' + added.join('\n'))
  await page.keyboard.press('Escape').catch(() => {})
  await sleep(500)
}

async function sendPrompt(page, tag, waitMs = 45_000) {
  currentTag = tag
  const editor = await findEditor(page)
  if (!editor) {
    console.log('no chat editor found')
    return
  }
  await editor.click()
  await page.keyboard.type('Reply with the single word pong.')
  await page.keyboard.press('Enter')
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline && !requests.some((entry) => entry.tag === tag && /:streamGenerateContent|:generateContent/.test(entry.path))) {
    await sleep(1000)
  }
  await sleep(3000)
  console.log(`  requests (${tag}): ${summary(tag)}`)
}

async function killDesktop() {
  if (isWindows) {
    await run('C:\\Windows\\System32\\taskkill.exe', ['/IM', 'Antigravity.exe', '/F', '/T'])
    await run('C:\\Windows\\System32\\taskkill.exe', ['/IM', 'language_server_windows_x64.exe', '/F', '/T'])
  } else {
    await run('/usr/bin/pkill', ['-f', 'Antigravity.app'])
    await run('/usr/bin/pkill', ['-f', 'language_server'])
  }
  await sleep(4000)
}

function desktopLogs(tag) {
  const roots = isWindows
    ? [path.join(process.env.APPDATA || '', 'Antigravity', 'logs')]
    : [path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs')]
  const files = []
  function walk(dir, depth) {
    if (depth > 5) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (/language_server|main|renderer|exthost/i.test(entry.name) && entry.name.endsWith('.log')) files.push(full)
    }
  }
  for (const root of roots) walk(root, 0)
  console.log(`--- log lines mentioning the gateway (${tag}), ${files.length} log files`)
  const lines = new Set()
  for (const file of files) {
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (/gateway|config\.json|AGY_LLM|enterprise/i.test(line)) lines.add(line.replace(/probe-[a-z0-9-]+/gi, 'KEY').slice(0, 300))
    }
  }
  console.log([...lines].slice(-25).join('\n') || '(none)')
}

async function driveDesktop(chromium, port, tag, options = {}) {
  const browser = await connect(chromium, port)
  if (!browser) {
    console.log('CDP connect failed')
    return null
  }
  await sleep(10_000)
  const page = await mainPage(browser)
  if (!page) {
    console.log('no page')
    return browser
  }
  console.log('page url', clean(page.url()).slice(0, 100))
  const editor = await reachEditor(page)
  console.log('--- first look:\n' + (await bodyText(page)).slice(0, 1200))
  if (!editor) {
    console.log('no chat editor (likely asking for Google sign-in)')
    return browser
  }
  await dumpMenu(page)
  await sendPrompt(page, `${tag}/prompt`)
  if (options.changeTo) {
    section(`desktop ${tag}: rewrite config.json while it is running (${options.changeTo.note})`)
    writeConfig(options.changeTo.config)
    await sleep(8000)
    await dumpMenu(page)
    await sendPrompt(page, `${tag}/after-change`)
  }
  return browser
}

async function launchDirect(app, port, env) {
  if (isWindows) {
    const child = spawn(app.executable, [`--remote-debugging-port=${port}`], { env: cleanEnv(env), detached: true, stdio: 'ignore', cwd: home })
    child.unref()
    return
  }
  const executable = path.join(app.bundle, 'Contents', 'MacOS', 'Antigravity')
  const child = spawn(executable, [`--remote-debugging-port=${port}`], { env: cleanEnv(env), detached: true, stdio: 'ignore', cwd: home })
  child.unref()
}

async function probeStartMenu() {
  section('desktop: download and install')
  const app = await prepareDesktop()
  const { chromium } = await installPlaywright()
  const menu = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator']
  section('desktop start-menu-port: config.json only, a copy of the Start menu shortcut with a debug port, opened by Explorer')
  const env = await run('C:\\Windows\\System32\\reg.exe', ['query', 'HKCU\\Environment'])
  console.log('HKCU\\Environment has AGY_*:', /AGY_/i.test(env.stdout))
  console.log('this process has AGY_*:', Object.keys(process.env).some((name) => /^AGY_/i.test(name)))
  writeConfig(gatewayConfig({ port: ports.A, key: keys.file, models: menu }))
  const shortcut = path.join(work, 'Antigravity-port.lnk')
  const script = [
    '$shell = New-Object -ComObject WScript.Shell',
    `$source = $shell.CreateShortcut('${app.shortcut.replace(/'/g, "''")}')`,
    `$copy = $shell.CreateShortcut('${shortcut.replace(/'/g, "''")}')`,
    '$copy.TargetPath = $source.TargetPath',
    '$copy.WorkingDirectory = $source.WorkingDirectory',
    "$copy.Arguments = '--remote-debugging-port=9320'",
    '$copy.Save()',
    '"target=" + $source.TargetPath',
    '"workdir=" + $source.WorkingDirectory',
    '"args=" + $source.Arguments',
  ].join('; ')
  const made = await run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  console.log('shortcut copy:', oneLine(made.stdout + made.stderr))
  currentTag = 'start-menu-port/startup'
  const opened = await run('C:\\Windows\\explorer.exe', [shortcut], { timeoutMs: 30_000 })
  console.log('explorer exit', opened.code)
  const browser = await driveDesktop(chromium, 9320, 'start-menu-port')
  await browser?.close().catch(() => {})
  const parent = await run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Select-Object -First 1 | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter (\"ProcessId=\" + $_.ParentProcessId); 'parent=' + $p.Name }"])
  console.log('Antigravity parent process:', oneLine(parent.stdout + parent.stderr))
  await killDesktop()
}

async function probeDesktop() {
  section('desktop: download and install')
  const app = await prepareDesktop()
  const { chromium } = await installPlaywright()
  const menu = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator']
  const fileA = gatewayConfig({ port: ports.A, key: keys.file, models: menu, extra: { userSettings: { probe: 'kept' } } })
  const fileB = gatewayConfig({ port: ports.B, key: keys.file2, models: ['gemini-4-carbon', 'gemini-4-neon'], extra: { userSettings: { probe: 'kept' } } })

  if (isWindows) {
    section('desktop file-start-menu: config.json only, opened from the Start menu shortcut (no debug port)')
    writeConfig(fileA)
    currentTag = 'file-start-menu/startup'
    const opened = await run('C:\\Windows\\explorer.exe', [app.shortcut], { timeoutMs: 30_000 })
    console.log('explorer exit', opened.code)
    await sleep(60_000)
    console.log(`  requests (startup only): ${summary(currentTag)}`)
    desktopLogs('file-start-menu')
    const env = await run('C:\\Windows\\System32\\reg.exe', ['query', 'HKCU\\Environment'])
    console.log('HKCU\\Environment has AGY_*:', /AGY_/i.test(env.stdout))
    await killDesktop()
    showConfig('after start-menu run')
  } else {
    section('desktop file-dock: config.json only, opened through LaunchServices (open -a, like the Dock), with a debug port')
    const launchctl = await run('/bin/launchctl', ['getenv', 'AGY_LLM_GATEWAY_URL'])
    console.log('launchd AGY_LLM_GATEWAY_URL:', JSON.stringify(launchctl.stdout.trim()))
    writeConfig(fileA)
    currentTag = 'file-dock/startup'
    const opened = await run('/usr/bin/open', ['-a', app.bundle, '--args', '--remote-debugging-port=9311'], { env: cleanEnv(), timeoutMs: 30_000 })
    console.log('open exit', opened.code, opened.stderr.slice(0, 200))
    const browser = await driveDesktop(chromium, 9311, 'file-dock', { changeTo: { config: fileB, note: 'B / file2-key / carbon first' } })
    await browser?.close().catch(() => {})
    desktopLogs('file-dock')
    await killDesktop()
    showConfig('after dock run')
  }

  section('desktop file-direct: config.json only, started directly without AGY_* env, debug port')
  writeConfig(fileA)
  currentTag = 'file-direct/startup'
  await launchDirect(app, 9312, {})
  let browser = await driveDesktop(chromium, 9312, 'file-direct', isWindows ? { changeTo: { config: fileB, note: 'B / file2-key / carbon first' } } : {})
  await browser?.close().catch(() => {})
  await killDesktop()
  showConfig('after file-direct run')

  section('desktop file-and-env: config.json -> A/file-key, AGY_* env -> B/env-key/carbon')
  writeConfig(fileA)
  currentTag = 'file-and-env/startup'
  await launchDirect(app, 9313, {
    AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${ports.B}`,
    AGY_LLM_GATEWAY_API_KEY: keys.env,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: 'gemini-4-carbon',
  })
  browser = await driveDesktop(chromium, 9313, 'file-and-env')
  await browser?.close().catch(() => {})
  await killDesktop()

  section('desktop official: no gateway in config.json, no env (expect Google sign-in, nothing reaches the fakes)')
  writeConfig({ userSettings: { probe: 'kept' } })
  currentTag = 'official/startup'
  await launchDirect(app, 9314, {})
  browser = await driveDesktop(chromium, 9314, 'official')
  await browser?.close().catch(() => {})
  console.log(`  requests (official): ${summary('official/startup')}`)
  await killDesktop()
  showConfig('after official run')
}

async function main() {
  fs.mkdirSync(work, { recursive: true })
  console.log('platform', process.platform, process.arch, 'node', process.version)
  const servers = [startFake('A', ports.A), startFake('B', ports.B)]
  const target = process.argv[2]
  try {
    if (target === 'cli') await probeCli()
    else if (target === 'start-menu') await probeStartMenu()
    else await probeDesktop()
  } catch (error) {
    console.log('probe error:', error && error.stack ? error.stack : error)
  }
  section('every request the fakes saw')
  for (const entry of requests) console.log(JSON.stringify(entry))
  for (const server of servers) server.close()
  setTimeout(() => process.exit(0), 1000)
}

main()
