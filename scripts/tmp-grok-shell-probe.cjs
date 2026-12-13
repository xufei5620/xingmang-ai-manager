// 临时：核 Grok 1.0.112 Windows 版跑钩子挑哪个 shell（和 1.0.104 对照），核完就删。
// Runs on a GitHub-hosted Windows runner only. Talks to a local fake relay and to the public
// xAI artifact bucket (download only). No secrets, nothing written anywhere but the runner.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { startFakeRelay } = require('./cli-config-smoke-relay.cjs')

const KEY = 'sk-xingmang-shell-probe-00000000000000000000'
const versions = ['1.0.104', '1.0.112']
const work = path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'grok-shell-probe')
const hookScript = path.resolve(__dirname, '..', 'bundled-catalog', 'cli-hooks', 'xingmang-hook.cjs')
const gitBash = path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe')

function psLiteral(value) { return `'${value.replace(/'/g, "''")}'` }
function shLiteral(value) { return `'${value.replace(/'/g, "'\\''")}'` }
function tomlString(value) { return JSON.stringify(value) }

// Same order as electron/cli-hooks.ts resolveGrokWindowsShell (GROK_SHELL unset here).
function predictShell(env) {
  const entries = (env.PATH || '').split(';').map((e) => e.trim().replace(/^"(.*)"$/, '$1')).filter((e) => e && path.win32.isAbsolute(e))
  if (entries.some((e) => fs.existsSync(path.win32.join(e, 'pwsh.exe')))) return 'powershell'
  const candidates = [
    env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    env['ProgramFiles(x86)'] && path.win32.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
  ].filter(Boolean)
  return candidates.some((c) => fs.existsSync(c)) ? 'bash' : 'powershell'
}

function hookCommand(shell, eventsDirectory) {
  if (shell === 'powershell') return `& ${psLiteral(process.execPath)} ${psLiteral(hookScript)} grok ${psLiteral(eventsDirectory)}`
  return `${shLiteral(process.execPath)} ${shLiteral(hookScript)} grok ${shLiteral(eventsDirectory)}`
}

function config(origin, shell, eventsDirectory) {
  const command = hookCommand(shell, eventsDirectory)
  const lines = [
    '[cli]', 'auto_update = false', '',
    '[models]', 'default = "grok"', 'session_summary = "grok"', 'image_description = "grok"', 'allowed_models = ["grok"]', '',
    '[model."grok"]', 'model = "relay-x"', `base_url = ${tomlString(origin + '/v1')}`, 'name = "relay-x"', `api_key = ${tomlString(KEY)}`,
    'api_backend = "responses"', 'context_window = 1000000', '',
    '[endpoints]', `xai_api_base_url = ${tomlString(origin + '/v1')}`, '',
    '[features]', 'video_gen = false', '',
    '[compat.claude]', 'hooks = false', '',
  ]
  for (const event of ['UserPromptSubmit', 'Stop', 'SessionEnd']) {
    lines.push(`[[hooks.${event}]]`, `[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${tomlString(command)}`, 'timeout = 10', '')
  }
  return lines.join('\n')
}

function run(file, argv, env, cwd) {
  return new Promise((resolve) => {
    const child = execFile(file, argv, { env, cwd, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : String(error.code || error.signal)) : 0, out: `${stdout}${stderr}` })
    })
    child.stdin.end()
  })
}

async function download(version) {
  const target = path.join(work, `grok-${version}.exe`)
  if (fs.existsSync(target)) return target
  const url = `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${version}-windows-x86_64.exe`
  const response = await fetch(url, { redirect: 'error' })
  if (!response.ok) throw new Error(`download ${url}: ${response.status}`)
  fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()))
  return target
}

function scenarioEnv(home, keepPwsh) {
  const pathEntries = process.env.PATH.split(';').filter((e) => keepPwsh || !fs.existsSync(path.win32.join(e.replace(/^"(.*)"$/, '$1'), 'pwsh.exe')))
  return {
    PATH: pathEntries.join(';'),
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    ProgramFiles: process.env.ProgramFiles,
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    ProgramData: process.env.ProgramData,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    USERPROFILE: home,
    HOME: home,
    TEMP: path.join(home, 'tmp'),
    TMP: path.join(home, 'tmp'),
  }
}

async function scenario(relay, version, exe, name, keepPwsh) {
  const home = path.join(work, `${version}-${name}`)
  fs.rmSync(home, { recursive: true, force: true })
  for (const dir of ['.grok', 'tmp', 'project', path.join('AppData', 'Local'), path.join('AppData', 'Roaming')]) fs.mkdirSync(path.join(home, dir), { recursive: true })
  const env = scenarioEnv(home, keepPwsh)
  const predicted = predictShell(env)
  const events = path.join(home, 'events')
  fs.writeFileSync(path.join(home, '.grok', 'config.toml'), config(relay.origin, predicted, events))
  const debugFile = path.join(home, 'debug.log')
  const result = await run(exe, ['--debug-file', debugFile, '-p', 'say hi'], env, path.join(home, 'project'))
  const debug = fs.existsSync(debugFile) ? fs.readFileSync(debugFile, 'utf8') : ''
  const shellLines = [...new Set(debug.split(/\r?\n/).filter((l) => /Windows shell|GROK_SHELL/.test(l)).map((l) => l.replace(/^.*?(Windows shell|GROK_SHELL)/, '$1').slice(0, 160)))]
  const hookLines = [...new Set(debug.split(/\r?\n/).filter((l) => /hook/i.test(l) && /(error|fail|exit code|non-zero|stderr)/i.test(l)).map((l) => l.slice(0, 240)))].slice(0, 6)
  let eventNames = []
  try {
    eventNames = fs.readdirSync(events).map((f) => JSON.parse(fs.readFileSync(path.join(events, f), 'utf8')).event).sort()
  } catch {}
  console.log(`\n### Grok ${version} / ${name}: pwsh on PATH=${keepPwsh}, Git Bash=${fs.existsSync(gitBash)}`)
  console.log(`  xingmang predicts: ${predicted}; exit=${result.code}; reply=${JSON.stringify(result.out.trim().split(/\r?\n/).slice(-1)[0] || '')}`)
  console.log(`  grok says: ${shellLines.length ? shellLines.join(' | ') : '(no "Windows shell" line in debug log)'}`)
  console.log(`  hook events written: ${eventNames.length ? eventNames.join(',') : 'NONE'}`)
  for (const line of hookLines) console.log(`  hook log: ${line}`)
}

async function main() {
  fs.mkdirSync(work, { recursive: true })
  const relay = await startFakeRelay({ key: KEY, replyText: 'probe-ok' })
  try {
    const exes = {}
    for (const v of versions) exes[v] = await download(v)
    for (const v of versions) console.log(`grok ${v}: ${(await run(exes[v], ['--version'], process.env, work)).out.trim()}`)
    for (const v of versions) {
      await scenario(relay, v, exes[v], 'pwsh+gitbash', true)
      await scenario(relay, v, exes[v], 'gitbash-only', false)
    }
    fs.renameSync(gitBash, `${gitBash}.probe-hidden`)
    try {
      for (const v of versions) {
        await scenario(relay, v, exes[v], 'pwsh-only', true)
        await scenario(relay, v, exes[v], 'neither', false)
      }
    } finally {
      fs.renameSync(`${gitBash}.probe-hidden`, gitBash)
    }
  } finally {
    await relay.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
