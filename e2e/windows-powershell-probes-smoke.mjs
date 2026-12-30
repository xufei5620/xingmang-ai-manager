import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

// The PowerShell probes the main process runs, executed for real, once per CI
// run. They used to live in the vitest shards (codex-desktop-service,
// external-client-runtime), where a cold PowerShell start on a busy runner
// would sometimes eat the whole budget, hand back empty output and turn an
// unrelated PR red. The unit tests now check the generated scripts and the
// parsers without starting a process; this step is the one place that proves
// the scripts still run and still say what the parsers expect. It runs after
// `npm run compile`, so it drives the same compiled modules the app ships.
if (process.platform !== 'win32') {
  console.log('SKIP: the PowerShell probe smoke needs Windows PowerShell')
  process.exit(0)
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
function compiled(name) {
  return require(path.join(repo, 'dist-electron', `${name}.js`))
}
const { encodeWindowsPowerShellCommand, resolveWindowsPowerShellExecutable } = compiled('windows-elevation')
const { trustedCommandEnvironment, windowsSystemExecutable } = compiled('command-runner')

// One budget per probe, not per step: the first call also pays the cold start,
// and its duration is printed so a slow runner is visible in the log instead of
// being guessed at from a timeout.
const probeBudgetMs = 90_000
const powershell = resolveWindowsPowerShellExecutable()

// Where an application-control policy is enforced, every -Command string runs
// in ConstrainedLanguage. Switching the session there first stands in for it;
// how close that comes is written beside the checks that use it.
const constrainedWrapper = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\nInvoke-Expression $env:XINGMANG_CONSTRAINED_SCRIPT"
const unelevatedUninstallCheck = 'unelevated npm uninstall verifies the selected prefix in FullLanguage and ConstrainedLanguage'
if (process.argv[2] === '--only-unelevated-uninstall') {
  await checkUnelevatedNpmUninstall()
  console.log(`ok   ${unelevatedUninstallCheck}`)
  process.exit(0)
}

const {
  buildCodexDesktopCombinedProbeScript,
  buildCodexDesktopProcessProbeScript,
  buildCodexDesktopSessionProcessProbeScript,
  codexDesktopCombinedProbeModules,
  codexDesktopCombinedProbeTimeoutMs,
  parseCodexDesktopCombinedProbeJson,
  parseCodexDesktopSessionProcessIds,
} = compiled('codex-desktop-service')
const { parseCodexDesktopPackageProbeJson, parseWindowsProcessesJson } = compiled('codex-desktop')
const { buildAntigravityDesktopWindowsProcessScript, buildAntigravityWindowsInstallProcessScript, parseAntigravityDesktopWindowsProcesses } = compiled('antigravity-service')
const { windowsExternalClientInventoryScript } = compiled('external-client-runtime')
const { applyWindowsRootHardening } = compiled('trusted-temp')
const {
  buildWindowsStoreAvailabilityScript,
  inspectWindowsStoreAvailability,
  parseWindowsStoreAvailability,
} = compiled('windows-store-availability')

function runPowerShell(argv, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', ...argv], {
      env, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, timeout: probeBudgetMs,
    }, (error, stdout, stderr) => {
      // What the script had printed before it was killed tells a script that
      // never got to its output from one that printed it and then did not exit.
      if (error) reject(new Error(`${error.message}${error.killed ? ` (killed after ${probeBudgetMs}ms)` : ''}\n${stderr}${error.killed ? `\nstdout before the kill: ${stdout ? stdout.slice(0, 2000) : '(nothing)'}` : ''}`))
      else resolve(stdout)
    })
    // Nothing is piped in; a console host waiting on stdin must not hold the probe.
    child.stdin?.end()
  })
}

function runScript(script) {
  return runPowerShell(['-Command', script])
}

function runEncoded(script) {
  return runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(script)])
}

function runConstrained(script) {
  return runPowerShell(['-Command', constrainedWrapper], { ...trustedCommandEnvironment(), XINGMANG_CONSTRAINED_SCRIPT: script })
}

// No Explorer, visible shell or installation. Only our temporary npm shim and
// a copy of this runner's node.exe are on PATH. The fake npm records its argv
// and moves a fixture. Replace whoami's answer so even an elevated runner tests
// both sides of the hand-off without changing its own token or any file ACL.
async function checkUnelevatedNpmUninstall() {
  const { buildUnelevatedCommandScript, decodeWindowsPowerShellCommand, powerShellLiteral } = compiled('windows-elevation')
  const text = { title: 'Test', running: 'Start', succeeded: 'Done', failed: 'Failed {code}' }
  const packageName = '@anthropic-ai/claude-code'
  const whoami = `& ${powerShellLiteral(windowsSystemExecutable('whoami.exe'))} /groups /fo csv /nh`
  const read = 'Get-Item -LiteralPath $current -Force -ErrorAction Stop'
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-uninstall-')))
  try {
    const fakeCli = path.join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    fs.mkdirSync(path.dirname(fakeCli), { recursive: true })
    fs.copyFileSync(process.execPath, path.join(root, 'node.exe'))
    fs.writeFileSync(path.join(root, 'npm.cmd'), '@exit /b 99')
    fs.writeFileSync(fakeCli, [
      "const fs = require('node:fs')",
      'const { SAMPLE, MODE, RECORD } = process.env',
      'fs.writeFileSync(RECORD, JSON.stringify(process.argv.slice(2)))',
      "if (MODE === 'kept') process.exit(0)",
      "fs.renameSync(SAMPLE, SAMPLE + '-moved')",
      "if (MODE === 'redirected') fs.symlinkSync(SAMPLE + '-moved', SAMPLE, 'junction')",
      "if (MODE === 'failed') process.exit(17)",
    ].join('\n'))
    for (const language of ['FullLanguage', 'ConstrainedLanguage']) {
      for (const mode of ['moved', 'kept', 'failed', 'redirected', 'denied', 'linked', 'elevated', 'unknown', 'multiple']) {
        const label = `${language} ${mode}`
        const prefix = path.join(root, "中文 [1] O’Brien's tool", label)
        const packageRoot = path.join(prefix, 'node_modules', packageName)
        const record = path.join(root, label + '.json')
        fs.mkdirSync(packageRoot, { recursive: true })
        if (mode === 'linked') {
          fs.renameSync(prefix, prefix + '-moved')
          fs.symlinkSync(prefix + '-moved', prefix, 'junction')
        }
        const cmd = buildUnelevatedCommandScript({ prefix, packageRoot, packageName }, text, windowsSystemExecutable('chcp.com'))
        const program = decodeWindowsPowerShellCommand(cmd.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)[1])
        assert.ok(program.includes(whoami) && program.includes(read), label)
        const groups = mode === 'elevated' ? '"S-1-16-12288"' : mode === 'unknown' ? '"unavailable"'
          : mode === 'multiple' ? '"S-1-16-8192","S-1-16-12288"' : '"S-1-16-8192"'
        let script = program.replace(whoami, '$env:GROUPS; $LASTEXITCODE = 0')
        if (mode === 'denied') {
          script = script.replace(read, `if ($current -eq $root -and (Get-Item -LiteralPath ($root + '-moved') -ErrorAction SilentlyContinue)) { throw 'mock denied' } else { ${read} }`)
        }
        const constrained = language === 'ConstrainedLanguage'
        const { error, stderr } = await runPowerShellCollecting(constrained ? constrainedWrapper : script, {
          ...trustedCommandEnvironment(), PATH: root, PATHEXT: '.EXE;.CMD', SAMPLE: packageRoot, RECORD: record,
          GROUPS: groups, MODE: mode, XINGMANG_CONSTRAINED_SCRIPT: script,
        }, !constrained)
        assert.equal(error?.code ?? 0, mode === 'moved' ? 0 : mode === 'failed' ? 17 : 1, `${label}: ${stderr}`)
        if (['linked', 'elevated', 'unknown', 'multiple'].includes(mode)) {
          assert.equal(fs.existsSync(record), false, label)
        } else {
          assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), [
            'uninstall', '--global', `--prefix=${prefix}`, '--ignore-scripts', '--no-audit', '--no-fund', packageName,
          ], label)
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// Installation needs an explicit empty list. A failed query must never look
// empty, and a package helper or a copy outside the expected folder can still
// be using the files. Functions shadow both cmdlets after Import-Module too.
async function checkWorkbenchInstallProcessProbes() {
  const mocks = String.raw`
function Get-Process {
  [CmdletBinding()] param()
  if ($scenario -eq 'failed') { Write-Error 'mock process listing failed' }
  if ($scenario -eq 'running') {
    @{ Id = 301; ProcessName = 'AGY'; Path = $null }
    @{ Id = 302; ProcessName = 'Antigravity'; Path = 'D:\Elsewhere\Antigravity.exe' }
    @{ Id = 303; ProcessName = 'antigravity'; Path = $null }
    @{ Id = 304; ProcessName = 'AntigravityHelper' }
  }
}
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName, [string]$Filter)
  if ($ClassName -ne 'Win32_Process') { throw 'unexpected query' }
  if ($Filter -eq "ProcessId=$PID") { return @{ SessionId = 27 } }
  if ($Filter -notmatch '^SessionId=(\d+)$') { throw 'expected a session filter' }
  $session = [int]$Matches[1]
  if ($scenario -eq 'failed') { Write-Error 'mock process listing failed' }
  if ($scenario -eq 'unknown') { return @{ ProcessId = 405; SessionId = $session; Name = 'ChatGPT.exe' } }
  if ($scenario -eq 'running') {
    $app = 'C:\模拟\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\app\'
    @{ ProcessId = 401; SessionId = $session; Name = 'ChatGPT.exe'; CommandLine = ('"' + $app + 'ChatGPT.exe" --type=renderer') }
    @{ ProcessId = 402; SessionId = $session; ExecutablePath = ($app + 'resources\rg.exe') }
    @{ ProcessId = 403; SessionId = ($session + 1); ExecutablePath = ($app + 'ChatGPT.exe') }
    @{ ProcessId = 404; SessionId = $session; ExecutablePath = 'C:\Other\unrelated.exe' }
  }
}
`
  const app = 'C:\\模拟\\WindowsApps\\OpenAI.Codex_26.715.0.0_x64__id\\app\\'
  for (const [name, probe, running] of [
    ['agy', buildAntigravityWindowsInstallProcessScript('cli'), [301]],
    ['Antigravity', buildAntigravityWindowsInstallProcessScript('desktop'), [302, 303]],
    ['Codex', buildCodexDesktopSessionProcessProbeScript('workbench'), [
      { ProcessId: 401, ExecutablePath: app + 'ChatGPT.exe' },
      { ProcessId: 402, ExecutablePath: app + 'resources\\rg.exe' },
    ]],
  ]) {
    const codex = name === 'Codex'
    const script = `${mocks}
      foreach ($scenario in @('empty', 'running', 'failed'${codex ? ", 'unknown'" : ''})) {
        try { & { ${probe} } } catch { 'refused: ' + $_.Exception.Message }
      }
    `
    for (const mode of ['FullLanguage', 'ConstrainedLanguage']) {
      const label = `${name} in ${mode}`
      const output = mode === 'ConstrainedLanguage'
        ? await runConstrained(script)
        : await runPowerShell(codex ? ['-Command', script] : ['-EncodedCommand', encodeWindowsPowerShellCommand(script)], trustedCommandEnvironment())
      if (mode === 'ConstrainedLanguage') assert.match(output, /^[\x00-\x7F]+$/, label)
      const [empty, found, ...errors] = output.trim().split(/\r?\n/)
      assert.deepEqual(JSON.parse(empty), [], label)
      assert.deepEqual(JSON.parse(found), running, label)
      const refused = ['refused: mock process listing failed']
      if (codex) refused.push('refused: Codex desktop install probe: missing executable path')
      assert.deepEqual(errors, refused, label)
    }
  }
}

const codexProcessMocks = String.raw`
  $script:ownerCalls = 0
  function Get-CimInstance {
    param($ClassName, $Filter)
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    @(
      [pscustomobject]@{ ProcessId = 101; ParentProcessId = 0; Name = 'ChatGPT.exe'; SessionId = $session; ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\ChatGPT.exe' }
      [pscustomobject]@{ ProcessId = 102; ParentProcessId = 101; Name = 'ChatGPT.exe'; SessionId = $session; ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\ChatGPT.exe' }
      [pscustomobject]@{ ProcessId = 103; ParentProcessId = 101; Name = 'ChatGPT.exe'; SessionId = $session; ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\ChatGPT.exe' }
      [pscustomobject]@{ ProcessId = 104; ParentProcessId = 102; Name = 'rg.exe'; SessionId = $session; ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\app\resources\rg.exe' }
      [pscustomobject]@{ ProcessId = 105; ParentProcessId = 102; Name = 'git.exe'; SessionId = $session; ExecutablePath = 'C:\Program Files\Git\cmd\git.exe' }
    )
  }
  function Invoke-CimMethod {
    [CmdletBinding()]
    param($InputObject, $MethodName, $OperationTimeoutSec)
    $script:ownerCalls += 1
    $sid = if ($InputObject.ProcessId -eq 103) { 'S-1-5-21-9999' } else { [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    [pscustomobject]@{ ReturnValue = 0; Sid = $sid }
  }
`

async function runMockedCodexProcessProbe(scope) {
  const output = await runScript(`${codexProcessMocks}
    ${buildCodexDesktopProcessProbeScript(scope)}
    Write-Output ('CALLS=' + $script:ownerCalls)
  `)
  const lines = output.trim().split(/\r?\n/)
  const calls = Number(lines.pop()?.replace('CALLS=', ''))
  return { calls, processIds: parseWindowsProcessesJson(lines.join('\n')).map((entry) => entry.processId) }
}

// Three uninstall roots holding one key each whose Get-ItemProperty fails the
// way a malformed value makes it fail; the key's own GetValue answers with
// `values`, a PowerShell body over $name. The current-user Claude AppX package
// is there, so the verified result is seen to survive either way.
function malformedUninstallKeyMocks(values) {
  return String.raw`
function Test-Path { param([string]$LiteralPath) return $true }
function Get-ChildItem {
  param([string]$LiteralPath)
  $key = [pscustomobject]@{ PSPath='malformed-key'; PSChildName='nbi-nb-all-8.0.2.0' }
  $key | Add-Member -MemberType ScriptMethod -Name GetValue -Value { param($name) ${values} }
  $key
}
function Get-ItemProperty { param([string]$LiteralPath) throw [System.InvalidCastException]::new('Specified cast is not valid.') }
function Get-Process { @() }
function Get-AppxPackage {
  [pscustomobject]@{ PackageFamilyName='Claude_pzs8sxrjxfjjc'; InstallLocation='C:\Program Files\WindowsApps\Claude_2.110.1.0_x64__pzs8sxrjxfjjc'; Version='2.110.1.0'; Publisher='CN="Anthropic, PBC", O="Anthropic, PBC", C=US' }
}
`
}

const externalClientSubjects = {
  workbuddy: 'CN=Tencent Technology (Shenzhen) Company Limited, O=Tencent Technology (Shenzhen) Company Limited, C=CN',
  opencode: 'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
}

// The script is private to the host. Let the compiled host build it for
// the requested processes and capture the exact invocation, without running the
// short production timeout or dispatching taskkill on the smoke runner.
async function captureCodexhostProbe(records) {
  const { createCodexhostHost } = compiled('codexhost-host')
  const worker = new EventEmitter()
  worker.postMessage = ({ type, id }) => {
    if (type === 'ping') worker.emit('message', { type: 'pong', id })
    if (type === 'shutdown') worker.emit('exit', 0)
  }
  const appRoot = path.join(scratch, 'codexhost')
  fs.mkdirSync(path.join(appRoot, 'dist-codexhost'), { recursive: true })
  fs.writeFileSync(path.join(appRoot, 'dist-codexhost', 'worker.cjs'), '// fixture')
  const host = createCodexhostHost({
    appRoot,
    stateDir: path.join(appRoot, 'state'),
    windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
    forkWorker() {
      queueMicrotask(() => worker.emit('message', { type: 'ready' }))
      return worker
    },
  })

  const childProcess = require('node:child_process')
  const original = childProcess.execFile
  const calls = []
  try {
    await host.ping()
    for (const record of records) worker.emit('message', record)
    childProcess.execFile = (file, args, options, callback) => {
      calls.push({ file, args, options })
      callback(null, JSON.stringify(records.map(({ pid }) => ({ pid, exists: false }))), '')
      return {}
    }
    await host.forceTerminateSession('probe')
  } finally {
    try { await host.dispose() } finally { childProcess.execFile = original }
  }
  assert.equal(calls.length, 1)
  const [{ file, args, options }] = calls
  assert.equal(file.toLowerCase(), powershell.toLowerCase())
  assert.equal(args.at(-2), '-Command')
  return { file, args, options }
}

async function checkCodexhostProbe(count) {
  const { matchesTrackedChildIdentity } = compiled('codexhost-host')
  const children = []
  try {
    const spawned = []
    for (let index = 0; index < 2; index++) {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)'], {
        stdio: 'ignore', windowsHide: true, env: trustedCommandEnvironment(),
      })
      children.push(child)
      spawned.push({
        type: 'childProcess', phase: 'spawned', sessionId: 'probe', engine: 'claude',
        pid: child.pid, command: process.execPath, startedAtMs: Date.now(),
      })
      await once(child, 'spawn')
    }
    const [other, target] = children
    // Keep a live neighbour even when only the target was requested.
    const records = spawned.slice(-count)
    const { file, args, options } = await captureCodexhostProbe(records)
    const blocked = "$PSModuleAutoLoadingPreference = 'None'\nfunction Import-Module { throw 'modules unavailable' }\n"
    const deadline = AbortSignal.timeout(probeBudgetMs)
    await new Promise((resolve, reject) => {
      let approved = false
      const probe = execFile(file, [...args.slice(0, -1), blocked + args.at(-1)], {
        ...options, timeout: probeBudgetMs,
      }, (error, _stdout, stderr) => {
        if (error || stderr.trim()) reject(error ?? new Error(stderr))
        else if (!approved) reject(new Error('CodexHost returned no complete process snapshot'))
        else resolve()
      })
      probe.stdin.on('error', reject)
      // The host waits for a complete snapshot before sending any PID.
      createInterface({ input: probe.stdout }).once('line', line => {
        try {
          const snapshot = JSON.parse(line)
          assert.ok(Array.isArray(snapshot))
          assert.equal(snapshot.length, records.length)
          for (const record of records) {
            const identity = snapshot.find(item => item.pid === record.pid)
            assert.equal(identity?.exists, true)
            assert.equal(matchesTrackedChildIdentity(record, identity), true, line)
            assert.equal(process.kill(record.pid, 0), true)
          }
          approved = true
          probe.stdin.end(target.pid + '\n')
        } catch (error) {
          probe.stdin.end()
          reject(error)
        }
      })
    })
    if (target.exitCode === null && target.signalCode === null) {
      await once(target, 'exit', { signal: deadline })
    }
    assert.notEqual(target.exitCode ?? target.signalCode, null)
    assert.equal(process.kill(other.pid, 0), true)
    assert.equal(other.exitCode ?? other.signalCode, null)
  } finally {
    await Promise.all(children.map(async child => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(probeBudgetMs) })
      child.kill()
      await exited
    }))
  }
}

const checks = [
  [unelevatedUninstallCheck, checkUnelevatedNpmUninstall],
  ['CodexHost inspects two Windows children without modules and stops only the approved one', () => checkCodexhostProbe(2)],
  ['CodexHost inspects and stops a single Windows child without including its neighbour', () => checkCodexhostProbe(1)],
  ['workbench installation distinguishes empty, running and failed process listings in both language modes', checkWorkbenchInstallProcessProbes],
  ['Codex process probe reads this session and emits bounded JSON', async () => {
    const output = await runScript(buildCodexDesktopProcessProbeScript())
    if (output.trim()) assert.doesNotThrow(() => JSON.parse(output))
  }],
  ['Codex merged probe answers all three segments', async () => {
    const output = await runScript(buildCodexDesktopCombinedProbeScript())
    const parsed = JSON.parse(output.trim())
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'startApps'))
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'processes'))
    assert.ok(parsed.package)
    // Appx 段在任何账户下都必须给出结论：要么有包、要么确认没有、要么报错。
    const probe = parseCodexDesktopCombinedProbeJson(output)
    assert.ok(probe.packageProbe.value !== null || probe.packageProbe.confirmedAbsent === true || probe.packageProbe.error !== null)
  }],
  // Where an application-control policy is enforced, every -Command string
  // runs in ConstrainedLanguage; a customer's Codex desktop card read 「检测失败」
  // on every scan because the merged probe was refused as a whole (2026-11-10).
  // Switching the session to ConstrainedLanguage first is at least as strict
  // for these two scripts as the real lockdown: on this runner under
  // __PSLockdownPolicy=4 both gave the same package conclusion, and the start
  // menu segment, which the lockdown lets through, fails here instead. The
  // failing Get-AppxPackage sends the Chinese message through the \uXXXX
  // escaping, which has to come back ASCII-only and read as the same text; the
  // stand-in for an installed Codex is built from Select-Object alone, which
  // ConstrainedLanguage allows, so the version still reaches the parser.
  //
  // Each segment is its own powershell.exe and prints its own time. Twice
  // (#1897, #2000) this check ran out the 90 s budget and the log could not say
  // which of the five had hung (#2041); a segment that fails now names itself
  // and the ones before it.
  ['Codex merged and package probes still answer in ConstrainedLanguage', async () => {
    const failingAppx = "function Get-AppxPackage { throw 'The AppX Deployment Service is not running.' }\n"
    const installedAppx = String.raw`function Get-AppxPackage { 'x' | Select-Object @{n='Name';e={'OpenAI.Codex'}}, @{n='Version';e={'26.1103.4239.0'}}, @{n='PackageFullName';e={'OpenAI.Codex_26.1103.4239.0_x64__2p2nqsd0c76g0'}}, @{n='PackageFamilyName';e={'OpenAI.Codex_2p2nqsd0c76g0'}}, @{n='InstallLocation';e={'C:\Program Files\WindowsApps\OpenAI.Codex_26.1103.4239.0_x64__2p2nqsd0c76g0'}} }
`
    const timings = []
    for (const [label, script, combined, expect] of [
      ['merged', buildCodexDesktopCombinedProbeScript(), true, 'conclusion'],
      ['package', buildCodexDesktopPackageProbeScript(), false, 'conclusion'],
      ['merged with a failing Appx query', failingAppx + buildCodexDesktopCombinedProbeScript(), true, 'error'],
      ['merged with Codex installed', installedAppx + buildCodexDesktopCombinedProbeScript(), true, 'installed'],
      ['package with Codex installed', installedAppx + buildCodexDesktopPackageProbeScript(), false, 'installed'],
    ]) {
      const startedAt = Date.now()
      const output = await runConstrained(script).catch((error) => {
        throw new Error(`segment "${label}" failed after ${Date.now() - startedAt}ms (before it: ${timings.join(', ') || 'none'}): ${error?.message ?? error}`)
      })
      timings.push(`${label} ${Date.now() - startedAt}ms`)
      assert.match(output.trim(), /^[\x00-\x7F]+$/, `${label}: ${output}`)
      const probe = combined ? parseCodexDesktopCombinedProbeJson(output).packageProbe : parseCodexDesktopPackageProbeJson(output)
      if (expect === 'error') {
        assert.equal(probe.confirmedAbsent, false, label)
        assert.match(String(probe.error), /^无法读取本机 Codex 桌面端的安装信息/, label)
      } else if (expect === 'installed') {
        assert.equal(probe.value?.version, '26.1103.4239.0', `${label}: ${output}`)
        assert.equal(probe.value?.packageFamilyName, 'OpenAI.Codex_2p2nqsd0c76g0', label)
      } else {
        assert.ok(probe.value !== null || probe.confirmedAbsent === true || probe.error !== null, `${label}: ${output}`)
      }
    }
    console.log(`info Codex merged and package probes in ConstrainedLanguage, per segment: ${timings.join(', ')}`)
  }],
  // The process segment names this user and session with two .NET calls that
  // ConstrainedLanguage refuses, so it failed whole there and the home page
  // could never say 「正在运行」 (2026-11-10). Now it asks WMI about its own
  // PowerShell process instead. The stand-in window is node.exe copied under a
  // WindowsApps-shaped folder as Codex.exe: the real query, WMI owner check
  // included, has to find it from both language modes as the same entry, the
  // parser has to keep it, and the close path's probe and the one 打开 waits on
  // have to see it too.
  ['Codex process probes find a running window in ConstrainedLanguage as in FullLanguage', async () => {
    const standInRoot = path.join(scratch, 'running-codex')
    const appDir = path.join(standInRoot, 'WindowsApps', 'OpenAI.Codex_26.1103.4239.0_x64__2p2nqsd0c76g0', 'app')
    fs.mkdirSync(appDir, { recursive: true })
    const exe = path.join(appDir, 'Codex.exe')
    fs.copyFileSync(process.execPath, exe)
    const standIn = spawn(exe, ['-e', 'setTimeout(() => {}, 300000)'], { stdio: 'ignore', windowsHide: true })
    const gone = new Promise((resolve) => {
      standIn.once('exit', resolve)
      standIn.once('error', resolve)
    })
    try {
      const script = buildCodexDesktopCombinedProbeScript()
      const full = await runPowerShell(['-Command', script], trustedCommandEnvironment())
      const constrained = await runConstrained(script)
      assert.match(constrained.trim(), /^[\x00-\x7F]+$/, constrained)
      const constrainedRecord = JSON.parse(constrained.trim())
      assert.equal(constrainedRecord.processesError, null, constrained)
      assert.deepEqual(constrainedRecord.processes, JSON.parse(full.trim()).processes, `${full}\n${constrained}`)
      for (const output of [full, constrained]) {
        const found = parseCodexDesktopCombinedProbeJson(output).processes
        assert.deepEqual(found.map((entry) => [entry.processId, entry.packageFamilyName]), [[standIn.pid, 'OpenAI.Codex_2p2nqsd0c76g0']], output)
      }
      const closing = await runConstrained(buildCodexDesktopProcessProbeScript('all'))
      assert.deepEqual(parseWindowsProcessesJson(closing).map((entry) => entry.processId), [standIn.pid], closing)
      // The probe 打开 waits on asked for this session through .NET and wrote
      // [pscustomobject] results, so under ConstrainedLanguage it found nothing
      // and 打开 said Codex had not started while it ran. It has to find the
      // same window from both language modes, with the same JSON.
      const launchScript = buildCodexDesktopSessionProcessProbeScript()
      const launchFull = await runPowerShell(['-Command', launchScript], trustedCommandEnvironment())
      const launchConstrained = await runConstrained(launchScript)
      assert.match(launchConstrained.trim(), /^[\x00-\x7F]+$/, launchConstrained)
      assert.deepEqual(JSON.parse(launchConstrained.trim()), JSON.parse(launchFull.trim()), `${launchFull}\n${launchConstrained}`)
      for (const output of [launchFull, launchConstrained]) {
        assert.deepEqual(parseCodexDesktopSessionProcessIds(output, 'OpenAI.Codex_2p2nqsd0c76g0'), [standIn.pid], output)
      }
    } finally {
      standIn.kill()
      await gone
      // The image can stay locked for a moment after exit; the scratch cleanup at the end must not trip on it.
      fs.rmSync(standInRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  }],
  ['Codex close probe checks only roots during scans and each pid before closing', async () => {
    assert.deepEqual(await runMockedCodexProcessProbe('roots'), { calls: 1, processIds: [101] })
    // The mock ignores -Filter, so this pins the package-path check: a helper
    // from the package is closed, an unrelated child of the app is not.
    assert.deepEqual(await runMockedCodexProcessProbe('all'), { calls: 4, processIds: [101, 102, 104] })
  }],
  ['Codex launch probe keeps windows whose owner is unknown', async () => {
    const output = await runScript(String.raw`
      function Get-CimInstance {
        param($ClassName, $Filter)
        $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        @(
          [pscustomobject]@{ ProcessId = 201; Name = 'ChatGPT.exe'; SessionId = $session; ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\app\ChatGPT.exe' }
          [pscustomobject]@{ ProcessId = 202; Name = 'ChatGPT.exe'; SessionId = $session; ExecutablePath = $null; CommandLine = '"C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\app\ChatGPT.exe" --type=renderer' }
          [pscustomobject]@{ ProcessId = 203; Name = 'ChatGPT.exe'; SessionId = ($session + 1); ExecutablePath = 'C:\WindowsApps\OpenAI.Codex_26.715.0.0_x64__id\app\ChatGPT.exe' }
          [pscustomobject]@{ ProcessId = 204; Name = 'git.exe'; SessionId = $session; ExecutablePath = 'C:\Program Files\Git\cmd\git.exe' }
        )
      }
      function Invoke-CimMethod { throw 'the launch probe must not ask for owners' }
    ` + '\n' + buildCodexDesktopSessionProcessProbeScript())
    assert.deepEqual(parseCodexDesktopSessionProcessIds(output, 'OpenAI.Codex_id'), [201, 202])
  }],
  ['external client inventory keeps verified AppX results when an unrelated uninstall key is unreadable', async () => {
    // external-client-runtime.test.ts feeds the runtime this same shape; the
    // two halves meet on the clients list and the registry sentence.
    const output = await runEncoded(String.raw`
function Test-Path { param([string]$LiteralPath) return $true }
function Get-ChildItem { param([string]$LiteralPath) [pscustomobject]@{ PSPath='unrelated-unreadable-key' } }
function Get-ItemProperty { param([string]$LiteralPath) throw 'Access denied to unrelated registry item' }
function Get-Process { @() }
function Get-AppxPackage {
  [pscustomobject]@{ PackageFamilyName='Claude_pzs8sxrjxfjjc'; InstallLocation='C:\Program Files\WindowsApps\Claude_2.110.1.0_x64__pzs8sxrjxfjjc'; Version='2.110.1.0'; Publisher='CN="Anthropic, PBC", O="Anthropic, PBC", C=US' }
}
` + windowsExternalClientInventoryScript())
    const data = JSON.parse(output.trim())
    assert.equal(data.clients.length, 1)
    assert.equal(data.clients[0].tool, 'claudeDesktop')
    assert.equal(data.clients[0].version, '2.110.1.0')
    assert.equal(data.errors.workbuddy, '部分软件安装记录无法读取，暂时不能确认客户端是否未安装，请重试检测')
    // The mocked key cannot be read value by value either; why goes to the log, once per root.
    assert.deepEqual(data.registryFailures.map((failure) => failure.reason), Array(3).fill('Access denied to unrelated registry item'))
  }],
  // An installer that writes a malformed value (an 8-byte REG_DWORD, say) makes
  // Get-ItemProperty fail its whole key. The key is then read again for just the
  // values the matching uses: here they read, so nothing is unreadable, and the
  // check below has one of those values malformed too.
  ['external client inventory reads past a value Get-ItemProperty cannot convert in an unrelated uninstall key', async () => {
    const output = await runEncoded(malformedUninstallKeyMocks("if ($name -eq 'DisplayName') { 'NetBeans IDE 8.0.2' }") + windowsExternalClientInventoryScript())
    const data = JSON.parse(output.trim())
    assert.equal(data.clients.length, 1)
    assert.equal(data.clients[0].tool, 'claudeDesktop')
    assert.deepEqual(data.errors, {})
    assert.deepEqual(data.registryFailures, [])
  }],
  ['external client inventory still cannot tell when one of the values it reads is malformed as well', async () => {
    const output = await runEncoded(malformedUninstallKeyMocks("if ($name -eq 'DisplayName') { 'NetBeans IDE 8.0.2' } elseif ($name -eq 'DisplayVersion') { [long]8 }") + windowsExternalClientInventoryScript())
    const data = JSON.parse(output.trim())
    assert.equal(data.clients.length, 1)
    assert.equal(data.errors.workbuddy, '部分软件安装记录无法读取，暂时不能确认客户端是否未安装，请重试检测')
    assert.deepEqual(data.registryFailures, Array(3).fill({ entry: 'nbi-nb-all-8.0.2.0', reason: 'Specified cast is not valid.' }))
  }],
  // The row on the home page says only the Chinese sentence; what PowerShell said
  // comes back beside it for the runtime log (external-client-runtime.test.ts reads it).
  ['external client inventory keeps what PowerShell said out of the sentence when AppX cannot be read', async () => {
    const output = await runEncoded(String.raw`
function Test-Path { param([string]$LiteralPath) return $false }
function Get-Process { @() }
function Get-AppxPackage { throw 'The AppX Deployment Service is not running.' }
` + windowsExternalClientInventoryScript())
    const data = JSON.parse(output.trim())
    assert.deepEqual(data.clients, [])
    assert.deepEqual(data.errors, { claudeDesktop: '无法读取当前用户 Claude 桌面端的 AppX 注册信息' })
    assert.deepEqual(data.errorDetails, { claudeDesktop: 'The AppX Deployment Service is not running.' })
  }],
  ['external client inventory keeps what PowerShell said out of the sentence when a signature cannot be read', async () => {
    const output = await runEncoded(String.raw`
function Test-Path { param([string]$LiteralPath) return $true }
function Get-ChildItem { param([string]$LiteralPath) [pscustomobject]@{ PSPath='workbuddy-key'; PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}' } }
function Get-ItemProperty { param([string]$LiteralPath) [pscustomobject]@{ PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}'; DisplayName='WorkBuddy'; InstallLocation='C:\Users\Tester\AppData\Local\WorkBuddy'; DisplayIcon=$null; DisplayVersion='1.0.0' } }
function Get-Item { param([string]$LiteralPath, [switch]$Force) [pscustomobject]@{ Attributes=[System.IO.FileAttributes]::Normal; PSIsContainer=$false; Length=1; LastWriteTimeUtc=[datetime]::UtcNow; CreationTimeUtc=[datetime]::UtcNow } }
function Get-AuthenticodeSignature { param([string]$LiteralPath) throw 'The signature service is not available.' }
function Get-Process { @() }
function Get-AppxPackage { @() }
` + windowsExternalClientInventoryScript())
    const data = JSON.parse(output.trim())
    assert.deepEqual(data.clients, [])
    assert.deepEqual(data.errors, { workbuddy: '无法读取客户端数字签名' })
    assert.deepEqual(data.errorDetails, { workbuddy: 'The signature service is not available.' })
  }],
  ['external client inventory decodes every remembered signature', async () => {
    const known = [
      { path: 'C:\\Users\\Tester\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe', stamp: '1:2:3', status: 'Valid', subject: externalClientSubjects.workbuddy, version: '1.0.0' },
      { path: "C:\\Users\\Tester\\AppData\\Local\\Open'Code\\OpenCode.exe", stamp: '4:5:6', status: 'Valid', subject: externalClientSubjects.opencode, version: "1.0'0" },
    ]
    const output = await runEncoded(String.raw`
function Test-Path { param([string]$LiteralPath) return $false }
function Get-Process { @() }
function Get-AppxPackage { @() }
` + windowsExternalClientInventoryScript(known) + "\n'KNOWN:' + (@($knownSignatures.Keys | Sort-Object) -join '|')")
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith('KNOWN:'))
    assert.equal(line, `KNOWN:${known.map((entry) => entry.path).sort().join('|')}`)
  }],
  // 已知68：打开之前那次认这份记住的结果，所以文件或卸载信息里的版本一变，就得真的再验一次。
  ['external client inventory reuses a remembered signature only while the file and its registered version are unchanged', async () => {
    const exe = 'C:\\Users\\Tester\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe'
    // 只让当前用户那一处卸载记录在：三处都给的话，同一个客户端会出来三行。
    const mocks = String.raw`
function Test-Path { param([string]$LiteralPath) return $LiteralPath -like 'Registry::HKEY_CURRENT_USER\*' }
function Get-ChildItem { param([string]$LiteralPath) [pscustomobject]@{ PSPath='workbuddy-key'; PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}' } }
function Get-ItemProperty { param([string]$LiteralPath) [pscustomobject]@{ PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}'; DisplayName='WorkBuddy'; InstallLocation='C:\Users\Tester\AppData\Local\WorkBuddy'; DisplayIcon=$null; DisplayVersion='1.0.0' } }
function Get-Item { param([string]$LiteralPath, [switch]$Force) [pscustomobject]@{ Attributes=[System.IO.FileAttributes]::Normal; PSIsContainer=$false; Length=7; LastWriteTimeUtc=[datetime]::new(638000000000000000, [System.DateTimeKind]::Utc); CreationTimeUtc=[datetime]::new(637000000000000000, [System.DateTimeKind]::Utc) } }
function Get-AuthenticodeSignature { param([string]$LiteralPath) throw 'verified anew' }
function Get-Process { @() }
function Get-AppxPackage { @() }
`
    const stamp = '7:638000000000000000:637000000000000000'
    const remembered = { path: exe, stamp, status: 'Valid', subject: externalClientSubjects.workbuddy, version: '1.0.0' }
    const reused = JSON.parse((await runEncoded(mocks + windowsExternalClientInventoryScript([remembered]))).trim())
    assert.deepEqual(reused.clients.map((client) => [client.path, client.signatureStatus, client.signatureStamp]), [[exe, 'Valid', stamp]])
    for (const changed of [{ version: '1.0.1' }, { version: '' }, { stamp: '8:638000000000000000:637000000000000000' }]) {
      const fresh = JSON.parse((await runEncoded(mocks + windowsExternalClientInventoryScript([{ ...remembered, ...changed }]))).trim())
      assert.deepEqual(fresh.clients, [], JSON.stringify(changed))
      assert.deepEqual(fresh.errorDetails, { workbuddy: 'verified anew' }, JSON.stringify(changed))
    }
  }],
  // 打开之前只看要打开的那一个：别的客户端不出来，打开 WorkBuddy 也不去查 AppX。各段用时照样报回来，进运行日志。
  ['external client inventory before a launch looks at the client being opened alone and says how long each part took', async () => {
    const mocks = String.raw`
function Test-Path { param([string]$LiteralPath) return $LiteralPath -like 'Registry::HKEY_CURRENT_USER\*' }
function Get-ChildItem {
  param([string]$LiteralPath)
  [pscustomobject]@{ PSPath='workbuddy-key'; PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}' }
  [pscustomobject]@{ PSPath='opencode-key'; PSChildName='{d074f30d-5f88-5885-b075-be1348cc7676}' }
}
function Get-ItemProperty {
  param([string]$LiteralPath)
  if ($LiteralPath -eq 'workbuddy-key') { [pscustomobject]@{ PSChildName='{BFD312E9-1019-4F57-9F44-F86246833B50}'; DisplayName='WorkBuddy'; InstallLocation='C:\Users\Tester\AppData\Local\WorkBuddy'; DisplayIcon=$null; DisplayVersion='1.0.0' } }
  else { [pscustomobject]@{ PSChildName='{d074f30d-5f88-5885-b075-be1348cc7676}'; DisplayName='OpenCode'; InstallLocation='C:\Users\Tester\AppData\Local\OpenCode'; DisplayIcon=$null; DisplayVersion='2.0.0' } }
}
function Get-Item { param([string]$LiteralPath, [switch]$Force) [pscustomobject]@{ Attributes=[System.IO.FileAttributes]::Normal; PSIsContainer=$false; Length=7; LastWriteTimeUtc=[datetime]::UtcNow; CreationTimeUtc=[datetime]::UtcNow } }
function Get-AuthenticodeSignature { param([string]$LiteralPath) [pscustomobject]@{ Status='Valid'; SignerCertificate=[pscustomobject]@{ Subject='CN=Test' } } }
function Get-Process { @() }
function Get-AppxPackage {
  [pscustomobject]@{ PackageFamilyName='Claude_pzs8sxrjxfjjc'; InstallLocation='C:\Program Files\WindowsApps\Claude_2.110.1.0_x64__pzs8sxrjxfjjc'; Version='2.110.1.0'; Publisher='CN="Anthropic, PBC", O="Anthropic, PBC", C=US' }
}
`
    const inventory = async (only) => JSON.parse((await runEncoded(mocks + windowsExternalClientInventoryScript([], only))).trim())
    const tools = (data) => data.clients.map((client) => [client.tool, client.version])
    const everything = await inventory()
    // The OpenCode uninstall key above is passed over: OpenCode was retired on
    // 2026-12-06 (yoyo「整个下架」), so a scan no longer checks its signature.
    assert.deepEqual(tools(everything), [['claudeDesktop', '2.110.1.0'], ['workbuddy', '1.0.0']])
    assert.equal(everything.timings.signaturesChecked, 1)
    const workbuddy = await inventory('workbuddy')
    // Had AppX been queried, the Claude Desktop the mock above answers with would be in the list.
    assert.deepEqual(tools(workbuddy), [['workbuddy', '1.0.0']])
    assert.deepEqual(workbuddy.errors, {})
    assert.equal(workbuddy.timings.appxMs, undefined)
    assert.equal(workbuddy.timings.signaturesChecked, 1)
    const claude = await inventory('claudeDesktop')
    assert.deepEqual(tools(claude), [['claudeDesktop', '2.110.1.0']])
    assert.equal(claude.timings.signaturesChecked, 0)
    for (const data of [everything, workbuddy, claude]) {
      const sections = ['importMs', 'registryMs', 'processMs', 'clientsMs', 'signatureMs', 'signaturesChecked', 'signaturesReused', ...(data === workbuddy ? [] : ['appxMs'])]
      assert.deepEqual(Object.keys(data.timings).sort(), [...sections].sort())
      for (const section of sections) assert.ok(Number.isSafeInteger(data.timings[section]) && data.timings[section] >= 0, `${section}: ${JSON.stringify(data.timings)}`)
    }
  }],
]

// Only the production language guard runs here. A literal PID takes the
// place of the entire AppModel body, so even a broken guard can never launch
// a package or open a port. This is a session simulation, not a policy change.
checks.push(['Codex activation stops before the stand-in PID in ConstrainedLanguage', async () => {
  const probe = `${codexDesktopActivationGuard}\n18420`
  const full = await runPowerShell(['-Command', probe], trustedCommandEnvironment())
  assert.equal(parseCodexDesktopActivationProcessId(full), 18420)
  const constrained = await runConstrained(probe)
  assert.throws(() => parseCodexDesktopActivationProcessId(constrained), isCodexDesktopActivationRestricted)
}])

checks.push(['store availability probe answers without throwing', async () => {
  // A runner image may or may not carry the Store; the probe must still reach a
  // reading its parser accepts, and "could not tell" (null) is a legal answer.
  const available = parseWindowsStoreAvailability(await runScript(buildWindowsStoreAvailabilityScript()))
  assert.ok([true, false, null].includes(available))
  console.log(`info store availability on this runner: ${available}`)
}])

// Files with the hidden or system attribute are left out of what a Bot lists. A
// refusal here would only show as hidden files turning up in the customer's list.
checks.push(['hidden files are found in FullLanguage and ConstrainedLanguage alike', async () => {
  const { buildHiddenFilesScript, createHiddenFilesReader, hiddenFilesFolderVariable, parseHiddenFiles } = compiled('windows-hidden-files')
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "xingmang 隐藏 [1] 'x' "))
  try {
    for (const name of ['平常.txt', '隐藏 [a].txt', 'system.dat']) await fs.promises.writeFile(path.join(folder, name), 'x')
    execFileSync(windowsSystemExecutable('attrib.exe'), ['+h', path.join(folder, '隐藏 [a].txt')])
    execFileSync(windowsSystemExecutable('attrib.exe'), ['+s', path.join(folder, 'system.dat')])
    const env = { ...trustedCommandEnvironment(), [hiddenFilesFolderVariable]: folder }
    const script = buildHiddenFilesScript()
    const full = await runPowerShell(['-Command', script], env)
    const constrained = await runPowerShell(['-Command', constrainedWrapper], { ...env, XINGMANG_CONSTRAINED_SCRIPT: script })
    assert.match(constrained.trim(), /^[\x00-\x7F]+$/, constrained)
    for (const output of [full, constrained]) assert.deepEqual([...parseHiddenFiles(output)].sort(), ['system.dat', '隐藏 [a].txt'].sort(), output)
    assert.deepEqual([...await createHiddenFilesReader()(folder)].sort(), ['system.dat', '隐藏 [a].txt'].sort())
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true })
  }
}])

// The single Codex desktop probes, each under the trusted environment and held
// to the limit the app gives it (8 s). They import their modules up front for
// the same reason as the merged probe (#714, #716): one autoloaded cmdlet
// costs about 22 s here, and a timeout reads as "not installed", "no window"
// or "could not look". Install, update, uninstall and reset all start with the
// package probe, so on such a machine none of them would get past it.
const {
  buildCodexDesktopPackageProbeScript,
  buildCodexDesktopStartAppProbeScript,
  codexDesktopSingleProbeTimeoutMs,
} = compiled('codex-desktop-service')

const codexSingleProbes = [
  ['start menu', buildCodexDesktopStartAppProbeScript],
  ['scan process list', () => buildCodexDesktopProcessProbeScript('roots')],
  ['session process list', buildCodexDesktopSessionProcessProbeScript],
  ['package', buildCodexDesktopPackageProbeScript],
]

for (const [name, build] of codexSingleProbes) {
  checks.push([`Codex ${name} probe answers inside its own limit under the trusted environment`, async () => {
    const startedAt = Date.now()
    const output = await runPowerShell(['-Command', build()], trustedCommandEnvironment())
    const elapsed = Date.now() - startedAt
    if (output.trim()) assert.doesNotThrow(() => JSON.parse(output.trim()))
    console.log(`info Codex ${name} probe under the trusted environment: ${elapsed}ms`)
    assert.ok(elapsed < codexDesktopSingleProbeTimeoutMs, `took ${elapsed}ms, the app gives it ${codexDesktopSingleProbeTimeoutMs}ms`)
  }])
}

// Autoloading switched off right after the imports: a cmdlet whose module a
// probe forgot fails by name instead of silently costing 22 s. Only printed,
// so it names the culprit if one of the checks above goes red again.
function runPowerShellCollecting(script, env, encoded = false) {
  return new Promise((resolve) => {
    const argv = encoded ? ['-EncodedCommand', encodeWindowsPowerShellCommand(script)] : ['-Command', script]
    const child = execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', ...argv], {
      env, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, timeout: probeBudgetMs,
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
    child.stdin?.end()
  })
}

async function reportCodexSingleProbesWithoutAutoloading() {
  for (const [name, build] of codexSingleProbes) {
    const script = build().replace(/(Import-Module [^\n;]*)/, "$1; $PSModuleAutoLoadingPreference = 'None'")
    const startedAt = Date.now()
    const { error, stdout, stderr } = await runPowerShellCollecting(script, trustedCommandEnvironment())
    const missing = [...new Set([...String(stderr).matchAll(/(?:The term '|无法将“)([A-Za-z]+-[A-Za-z]+)/g)].map((match) => match[1]))]
    const notFound = /CommandNotFoundException/.test(String(stderr))
    // The package probe catches its own failure and answers with a plain
    // sentence instead, so a missing Get-AppxPackage only shows up there.
    let reported = null
    try { reported = JSON.parse(String(stdout).trim())?.error ?? null } catch {}
    const outcome = missing.length
      ? `missing ${missing.join(', ')}`
      : notFound ? 'a command was not found (see stderr)'
        : reported ? `the probe reported an error: ${reported}`
          : error ? `failed: ${String(error.message).split('\n')[0]}` : 'no missing command'
    console.log(`${missing.length || notFound || reported ? '::warning::' : 'info '}Codex ${name} probe with autoloading off: ${outcome} (${Date.now() - startedAt}ms)`)
  }
}

// The other probes the main process runs under the trusted environment (#714,
// #716, #718 and the follow-up that imported modules in all of them). Each is
// held to the limit the app gives it; the ones that would launch something
// (Codex activation, the CLI terminal) or need an elevated, admin-owned
// directory (the protected ACL read-back) are left to the unit tests. Every
// result is printed with its time so a slow runner shows up by name.
const { probeRunningCliProcesses, cliProcessProbeTimeoutMs } = compiled('cli-process-probe')
const { buildDiagnosticsCodexDesktopProbeScript, diagnosticsCodexDesktopProbeTimeoutMs } = compiled('diagnostics')
const {
  codexDesktopActivationGuard,
  codexDesktopCdpCommandTimeoutMs,
  isCodexDesktopActivationRestricted,
  parseCodexDesktopActivationProcessId,
  resolveCodexDesktopCdpPortOwners,
} = compiled('codex-desktop-cdp')
const { externalClientSystemCommandTimeoutMs } = compiled('external-client-runtime')
const { uninstallAccountProbeScript } = compiled('uninstall-cleanup')
const { buildClaudeDesktopManifestInspectionScript, claudeDesktopPowerShellTimeoutMs } = compiled('claude-desktop-manifest')
const {
  buildClaudeDesktopPackageInspectionScript,
  claudeDesktopPackageInspectionTimeoutMs,
  validateClaudeDesktopPackageInspection,
  windowsPackagePublisherId,
} = compiled('claude-desktop-msix-installer')
const { claudeDesktopPolicyReadScript } = compiled('claude-desktop-policy')
const { buildReadProxyScopesScript, readWindowsProxyScopes, windowsProxyPowerShellTimeoutMs } = compiled('stale-proxy-environment')
const {
  buildWindowsLoopbackProxySnapshot,
  parseWindowsProxySnapshot,
  windowsSystemProxyCommandTimeoutMs,
  windowsSystemProxyCompiledScript,
  windowsSystemProxyScript,
} = compiled('platform/windows-system-proxy')
const {
  appInstallerQueryScript,
  inspectWindowsRestartRequired,
  installedNodeSignatureScript,
  nodeInstallerSignatureScript,
  nodeRuntimeWindowsProbeTimeoutMs,
  windowsRestartStatusScript,
} = compiled('node-runtime')
const { installedPythonInspectionScript, pythonInstallerSignatureScript } = compiled('python-runtime')
const { nativeCliSignatureScript, nativeCliSignatureTimeoutMs } = compiled('trusted-native-cli')
const {
  inspectProgramFilesAclAsync,
  inspectWindowsDirectoryTreeAcl,
  programFilesAclTimeoutMs,
  resolveWindowsMachinePaths,
  windowsDirectoryTreeAclTimeoutMs,
} = compiled('windows-machine-paths')

// The installer and signature checks get a minute (the uninstall probe 90 s);
// they are held to that, which mostly proves they still run and parse.
const signatureCheckTimeoutMs = 60_000
const machinePaths = resolveWindowsMachinePaths()
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-probe-smoke-'))
fs.mkdirSync(path.join(scratch, 'tree', 'nested'), { recursive: true })
const manifestPath = path.join(scratch, 'AppxManifest.xml')
fs.writeFileSync(manifestPath, '<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="Claude" Version="1.0.0.0" ProcessorArchitecture="x64" Publisher="CN=Test"/></Package>')
const systemProxyRequest = Buffer.from(JSON.stringify({ operation: 'owner', pid: process.pid }), 'utf8').toString('base64')
// Read-only: the reading every acceleration start takes, WinInet included. Nothing here writes
// the runner's proxy; windows-uninstall-smoke.yml does that.
const systemProxyReadRequest = Buffer.from(JSON.stringify({ operation: 'inspect', pid: process.pid }), 'utf8').toString('base64')
const claudePackagePath = path.join(scratch, 'Claude-x64.msix')
fs.writeFileSync(claudePackagePath, storedZip('AppxManifest.xml', fs.readFileSync(manifestPath)))
const programFilesCandidate = path.join(machinePaths.programFiles, 'Common Files')

function trustedEnv(extra = {}) {
  return { ...trustedCommandEnvironment(), ...extra }
}

// An unsigned stand-in for the Claude Desktop MSIX: a zip holding only the
// manifest, stored without compression so no zip library is needed here.
function storedZip(name, data) {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  crc = (crc ^ 0xffffffff) >>> 0
  const fileName = Buffer.from(name, 'utf8')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x21, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(fileName.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x21, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(fileName.length, 28)
  const centralOffset = local.length + fileName.length + data.length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + fileName.length, 12)
  end.writeUInt32LE(centralOffset, 16)
  return Buffer.concat([local, fileName, data, central, fileName, end])
}

// [name, limit, run]; run returns a short description for the log.
const trustedProbes = [
  ['running CLI process', cliProcessProbeTimeoutMs, async () => {
    const probe = await probeRunningCliProcesses(repo)
    assert.equal(probe.status, 'checked', probe.detail)
    return `${probe.processes.length} process(es)`
  }],
  ['check page Codex desktop', diagnosticsCodexDesktopProbeTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-Command', buildDiagnosticsCodexDesktopProbeScript()], trustedEnv())).trim())
    return `installed=${Boolean(parsed.AppID)}, running=${parsed.Running}`
  }],
  ['external client inventory', externalClientSystemCommandTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsExternalClientInventoryScript())], trustedEnv())).trim())
    assert.ok(Array.isArray(parsed.clients))
    return `${parsed.clients.length} client(s), errors=${JSON.stringify(parsed.errors)}, timings=${JSON.stringify(parsed.timings)}`
  }],
  ['external client inventory before opening WorkBuddy', externalClientSystemCommandTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsExternalClientInventoryScript([], 'workbuddy'))], trustedEnv())).trim())
    assert.ok(Array.isArray(parsed.clients))
    assert.equal(parsed.timings.appxMs, undefined)
    return `${parsed.clients.length} client(s), errors=${JSON.stringify(parsed.errors)}, timings=${JSON.stringify(parsed.timings)}`
  }],
  ['uninstall desktop account', 90_000, async () => {
    const output = await runPowerShell(['-Command', uninstallAccountProbeScript], trustedEnv())
    assert.match(output, /^process=S-1-/m)
    return output.match(/^desktop=/m) ? 'desktop owner found' : 'no desktop owner in this session'
  }],
  ['Claude desktop manifest', claudeDesktopPowerShellTimeoutMs, async () => {
    const script = buildClaudeDesktopManifestInspectionScript(manifestPath, '1.0.0.0', 'x64')
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(script)], trustedEnv())).trim())
    assert.equal(parsed.globalMode, 'enabled')
    return `globalMode=${parsed.globalMode}`
  }],
  ['Claude desktop policy', claudeDesktopPowerShellTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(claudeDesktopPolicyReadScript)], trustedEnv())).trim())
    return `${(parsed.machine ?? []).length + (parsed.user ?? []).length} policy value(s)`
  }],
  ['Claude desktop package inspection', claudeDesktopPackageInspectionTimeoutMs, async () => {
    const output = await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(buildClaudeDesktopPackageInspectionScript(claudePackagePath))], trustedEnv())
    const parsed = JSON.parse(output.trim())
    assert.deepEqual(
      [parsed.name, parsed.version, parsed.architecture, parsed.publisher, parsed.publisherCanonical, parsed.hasSignature],
      ['Claude', '1.0.0.0', 'x64', 'CN=Test', 'CN=Test', false],
    )
    // Every identity field was read; the unsigned stand-in is refused for its signature alone.
    assert.throws(() => validateClaudeDesktopPackageInspection(output, 'x64', windowsPackagePublisherId('CN=Test')), /缺少有效的 Anthropic 签名/)
    return `signature=${parsed.signatureStatus}`
  }],
  ['proxy settings', windowsProxyPowerShellTimeoutMs, async () => {
    const scopes = await readWindowsProxyScopes()
    return `user=${Object.keys(scopes.user).length}, machine=${Object.keys(scopes.machine).length}`
  }],
  ['system proxy owner lookup', windowsSystemProxyCommandTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsSystemProxyScript)], trustedEnv({ XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyRequest }))).trim())
    assert.match(String(parsed.startedAt), /^\d+$/)
    return 'owner found'
  }],
  ['system proxy reading', windowsSystemProxyCommandTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsSystemProxyScript)], trustedEnv({ XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyReadRequest }))).trim())
    assert.match(String(parsed.owner?.startedAt), /^\d+$/)
    // Only the flags reach the log: the proxy strings are the runner's settings, not ours.
    return `flags=${parseWindowsProxySnapshot(parsed.snapshot).flags}`
  }],
  ['pending restart', nodeRuntimeWindowsProbeTimeoutMs, async () => {
    const status = await inspectWindowsRestartRequired()
    return `required=${status.required}`
  }],
  ['App Installer package', nodeRuntimeWindowsProbeTimeoutMs, async () => {
    const output = await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(appInstallerQueryScript)], trustedEnv())
    return output.trim() ? 'found' : 'not installed'
  }],
  ['Node.js installer signature', signatureCheckTimeoutMs, async () => signatureStatus(nodeInstallerSignatureScript, { XINGMANG_NODE_MSI_PATH: process.execPath })],
  ['installed Node.js signature', signatureCheckTimeoutMs, async () => signatureStatus(installedNodeSignatureScript, { XINGMANG_NODE_EXE_PATH: process.execPath })],
  ['Python installer signature', signatureCheckTimeoutMs, async () => signatureStatus(pythonInstallerSignatureScript, { XINGMANG_PYTHON_FILE_PATH: process.execPath })],
  ['installed Python check', signatureCheckTimeoutMs, async () => signatureStatus(installedPythonInspectionScript, { XINGMANG_PYTHON_FILE_PATH: process.execPath })],
  ['native CLI signature', nativeCliSignatureTimeoutMs, async () => {
    const parsed = JSON.parse((await runPowerShell(['-Command', nativeCliSignatureScript], trustedEnv({ XINGMANG_NATIVE_CLI: process.execPath }))).trim())
    assert.ok(parsed.Status)
    return `status=${parsed.Status}`
  }],
  ['Program Files ACL', programFilesAclTimeoutMs, async () => {
    const snapshot = await inspectProgramFilesAclAsync(programFilesCandidate, machinePaths.programFiles, machinePaths)
    assert.ok(Array.isArray(snapshot.entries))
    return `${snapshot.entries.length} level(s)`
  }],
  ['managed directory tree ACL', windowsDirectoryTreeAclTimeoutMs, async () => {
    const snapshot = inspectWindowsDirectoryTreeAcl(path.join(scratch, 'tree'), machinePaths)
    assert.ok(Array.isArray(snapshot.entries))
    return `${snapshot.entries.length} entr(ies)`
  }],
]

async function signatureStatus(script, extra) {
  const parsed = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(script)], trustedEnv(extra))).trim())
  assert.ok(parsed.status)
  return `status=${parsed.status}`
}

for (const [name, limit, run] of trustedProbes) {
  checks.push([`${name} probe answers inside its own limit under the trusted environment`, async () => {
    const startedAt = Date.now()
    const outcome = await run()
    const elapsed = Date.now() - startedAt
    console.log(`info ${name} probe under the trusted environment: ${outcome} (${elapsed}ms of ${limit}ms)`)
    assert.ok(elapsed < limit, `took ${elapsed}ms, the app gives it ${limit}ms`)
  }])
}

const { buildUpdateSignatureScript } = compiled('update-signature')
const { buildWindowsCliProcessProbeScript, parseWindowsCliProcessProbeOutput } = compiled('cli-process-probe')
const { buildWindowsExecutableProductVersionScript } = compiled('system-scan-service')
const { buildHarnessAclProbeScript } = compiled('harness-windows-acl')
const { windowsVolumesScript } = compiled('recovery-media-root')

// A virtual runner may have no qualifying disks. Exercise the real CIM import
// and query, then force a positive result without requiring a physical disk.
checks.push(['recovery sees only verified internal drive letters in ConstrainedLanguage', async () => {
  const actual = (await runConstrained(windowsVolumesScript)).trim()
  console.log(`info recovery drives on this machine: ${actual.replace(/\r?\n/g, ', ') || 'none'}`)
  // Whatever hardware this is, the disk of the running Windows has to be recognised.
  assert.match(actual, /^[A-Z] (?:internal|system|fixed)(?:\r?\n[A-Z] (?:internal|system|fixed))*$/)
  assert.ok(actual.split(/\r?\n/).includes(`${process.env.SystemDrive[0].toUpperCase()} system`), `system drive missing: ${actual}`)
  const listing = String.raw`
function Get-CimInstance {
  param($ClassName)
  switch ($ClassName) {
    'Win32_DiskDrive' { foreach ($n in 0..8) { @{ Index=$n; PNPDeviceID="disk$n" } } }
    'Win32_PnPEntity' { foreach ($n in 0..8) { @{ DeviceID="disk$n" } } }
    'MSFT_Disk' {
      @{ Number=0; BusType=17; IsOffline=$false }
      @{ Number=1; BusType=7; IsOffline=$false }
      @{ Number=2; BusType=11; IsOffline=$true }
      @{ Number=3; BusType=11; IsOffline=$false }
      @{ Number=4; BusType=11; IsOffline=$false }
      @{ Number=5; BusType=__BOOT_BUS__; IsOffline=$false; IsBoot=$true }
      @{ Number=6; BusType=7; IsOffline=$false; IsBoot=$false; IsSystem=$true }
      @{ Number=7; BusType=9; IsOffline=$false }
      @{ Number=8; BusType=13; IsOffline=$false }
    }
    default { throw 'unexpected disk query' }
  }
}
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments)
  if ($MethodName -ne 'GetDeviceProperties' -or $Arguments.devicePropertyKeys[0] -ne 'DEVPKEY_Device_RemovalPolicy') { throw 'unexpected property query' }
  if ($InputObject.DeviceID -eq 'disk4') { return }
  if ($InputObject.DeviceID -in @('disk5','disk6','disk7','disk8')) { throw 'unexpected policy query' }
  $policy = if ($InputObject.DeviceID -eq 'disk3') { 2 } else { 1 }
  @{ ReturnValue=0; deviceProperties=@(@{ Data=$policy }) }
}
function Get-CimAssociatedInstance {
  param($InputObject, $Association)
  if ($Association -eq 'MSFT_DiskToPartition') {
    if ($InputObject.Number -in @(1,2,6,7)) { throw 'opened a removable, offline or network disk' }
    if ($InputObject.Number -eq 3) { return @{ DriveLetter='S' } }
    if ($InputObject.Number -eq 4) { return @{ DriveLetter='T' } }
    if ($InputObject.Number -eq 5) { return @(@{ DriveLetter='W' }, @{ DriveLetter='E' }) }
    if ($InputObject.Number -eq 8) { return @{ DriveLetter='M' } }
    foreach ($letter in 'C','D','E','F','G','H','I','') { @{ DriveLetter=$letter } }
  } elseif ($Association -eq 'MSFT_PartitionToVolume') {
    $letter = $InputObject.DriveLetter
    if (!$letter) { throw 'unexpected volume lookup' }
    $type = if ($letter -eq 'E') { 2 } elseif ($letter -eq 'F') { 4 } else { 3 }
    $fs = if ($letter -eq 'G') { '' } elseif ($letter -eq 'H') { 'RAW' } else { 'NTFS' }
    if ($letter -eq 'I') { $letter = 'J' }
    @{ DriveLetter=$letter; DriveType=$type; FileSystem=$fs }
  } else { throw 'unexpected association' }
}
`
  // The disk of the running Windows counts whatever it is attached to: SCSI in a virtual machine, or USB.
  for (const bootBus of ['1', '7']) {
    const output = await runConstrained(`${listing.replace('__BOOT_BUS__', bootBus)}\n${windowsVolumesScript}`)
    assert.deepEqual(output.trim().split(/\r?\n/), ['C internal', 'D internal', 'S fixed', 'T fixed', 'W system', 'M fixed'])
  }
}])

checks.push(['DeepSeek desktop installer and removal probes still answer in ConstrainedLanguage', async () => {
  const { buildDeepSeekDesktopSignatureScript, buildDeepSeekDesktopRemovalProbe } = compiled('agents/deepseek-desktop-windows')
  // Read a signed executable, but never query or modify the user's actual registration.
  const signed = path.join(fs.realpathSync.native(scratch), '原版核对.exe')
  fs.copyFileSync(process.execPath, signed)
  const mocks = `
    function Test-Path { param($LiteralPath) return $false }
    function Get-ItemProperty {
      param($LiteralPath, $Name)
      return @{ InstallLocation=$env:XINGMANG_TEST_LOCATION; DisplayName='DeepSeek Harness' }
    }
  `
  async function probe(script, location = path.dirname(signed)) {
    const output = await runPowerShell(['-InputFormat', 'None', '-Command', constrainedWrapper], trustedEnv({
      XINGMANG_CONSTRAINED_SCRIPT: mocks + script,
      XINGMANG_DEEPSEEK_TARGET: signed, XINGMANG_DEEPSEEK_APP: signed, XINGMANG_TEST_LOCATION: location,
    }))
    assert.match(output, /^[\x00-\x7F]+$/)
    return output.trim()
  }
  for (const uninstall of [false, true]) {
    const result = JSON.parse(await probe(buildDeepSeekDesktopSignatureScript(uninstall)))
    assert.equal(result.status, 'Valid')
    assert.equal(result.samePath, true)
    assert.equal(result.registration, true)
    assert.ok(result.subject && result.version && result.product)
  }
  const other = JSON.parse(await probe(buildDeepSeekDesktopSignatureScript(true), path.join(scratch, 'other')))
  assert.equal(other.registration, false)
  assert.equal(await probe(buildDeepSeekDesktopRemovalProbe()), 'removed')
}])

// Where an application-control policy is enforced, the update, install and
// signature scripts were refused as a whole too (on this runner under
// __PSLockdownPolicy=4, 2026-11-10): such a machine could not install any
// update, Node.js, Python or a native CLI, and the running CLI probe answered
// "nothing running". Each one runs here in a session switched to
// ConstrainedLanguage, the same stand-in the Codex check above uses, which gave
// the same answers as the real lockdown for all of them. They read a signed
// copy of node.exe under a Chinese folder name, so the \uXXXX escaping is
// exercised on a real path and has to come back as the same path.
checks.push(['update, install and signature scripts still answer in ConstrainedLanguage', async () => {
  const signedDir = path.join(scratch, '中文目录')
  const signed = path.join(signedDir, 'node.exe')
  fs.mkdirSync(signedDir, { recursive: true })
  fs.copyFileSync(process.execPath, signed)
  const modulesRoot = path.join(path.dirname(powershell), 'Modules')
  async function answerConstrained(label, script, extra = {}) {
    const output = (await runPowerShell(['-Command', constrainedWrapper], trustedEnv({ ...extra, XINGMANG_CONSTRAINED_SCRIPT: script }))).trim()
    assert.match(output, /^[\x00-\x7F]*$/, `${label}: ${output}`)
    return output
  }
  async function signatureFields(label, script, extra) {
    const parsed = JSON.parse(await answerConstrained(label, script, extra))
    assert.equal(parsed.status ?? parsed.Status, 'Valid', label)
    return parsed
  }

  // Exercise real traversal under application control. Mock only ACL data, so the test
  // needs neither elevation nor a permission change on the runner.
  const harnessHome = path.join(signedDir, '工具')
  fs.mkdirSync(harnessHome)
  const harnessChild = path.join(harnessHome, '启动.js')
  fs.writeFileSync(harnessChild, '')
  // Get-Item and Parent expand RUNNER~1 on Windows. Keep the product argument as supplied
  // so the probe itself must reconcile aliases, but match mock items by their actual names.
  const harnessAcl = buildHarnessAclProbeScript()
  const aclReader = 'Microsoft.PowerShell.Security\\Get-Acl -LiteralPath'
  assert.equal(harnessAcl.split(aclReader).length, 2)
  const fixtureAcl = `
    function Read-HarnessAclFixture {
      param($LiteralPath, $ErrorAction)
      $sddl = "O:BAG:SYD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)"
      if ($LiteralPath -eq $env:XINGMANG_ACL_CHILD) { $sddl = $env:XINGMANG_ACL_RIGHTS }
      return @{ Sddl = $sddl; AreAccessRulesProtected = ($LiteralPath -ne $env:XINGMANG_ACL_INHERITED) }
    }
  ` + harnessAcl.replace(aclReader, 'Read-HarnessAclFixture -LiteralPath')
  for (const [rights, expected, inherited = false] of [
    ['O:SYG:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)', 'trusted'],
    ['O:SYG:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)S:AI(AU;SA;FA;;;BU)', 'trusted'],
    ['O:SYG:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)', 'untrusted', true],
    ['O:SYG:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BU)', 'untrusted'],
    ['O:SYG:BAD:AI(A;ID;FA;;;BA)(A;ID;FA;;;BA)', 'untrusted'],
    ['O:SYG:BAD:AI(A;ID;FA;;;BA)(A;ID;FA;;;BA)S:AI(AU;SA;FA;;;SY)', 'untrusted'],
  ]) {
    assert.equal(await answerConstrained('Harness installation ACL', fixtureAcl, {
      XINGMANG_HARNESS_PRODUCT: signedDir, XINGMANG_HARNESS_ACTIVE: fs.realpathSync.native(harnessHome),
      XINGMANG_ACL_CHILD: fs.realpathSync.native(harnessChild), XINGMANG_ACL_RIGHTS: rights,
      XINGMANG_ACL_INHERITED: inherited ? fs.realpathSync.native(signedDir) : '',
    }), expected, `Harness installation ACL (inherited=${inherited}, rights=${rights})`)
  }

  const update = await signatureFields('update installer', buildUpdateSignatureScript(), {
    XINGMANG_UPDATE_SIGNATURE_TARGET: signed,
    XINGMANG_UPDATE_SECURITY_MODULE: path.join(modulesRoot, 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1'),
    XINGMANG_UPDATE_UTILITY_MODULE: path.join(modulesRoot, 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'),
  })
  // parseSignatureResult compares this path with the installer it was asked about.
  assert.equal(update.Path, signed)
  assert.ok(update.Subject)
  assert.ok((await signatureFields('native CLI', nativeCliSignatureScript, { XINGMANG_NATIVE_CLI: signed })).Subject)
  await signatureFields('Node.js installer', nodeInstallerSignatureScript, { XINGMANG_NODE_MSI_PATH: signed })
  await signatureFields('installed Node.js', installedNodeSignatureScript, { XINGMANG_NODE_EXE_PATH: signed })
  await signatureFields('Python installer', pythonInstallerSignatureScript, { XINGMANG_PYTHON_FILE_PATH: signed })
  const python = await signatureFields('installed Python', installedPythonInspectionScript, { XINGMANG_PYTHON_FILE_PATH: signed })
  assert.equal(python.version, process.versions.node)
  assert.equal(await answerConstrained('product version', buildWindowsExecutableProductVersionScript(), { XINGMANG_VERSION_TARGET: signed }), process.versions.node)

  // Both registry keys answered as present, so both Chinese reasons go through the escaping.
  const restart = JSON.parse(await answerConstrained('pending restart', `function Test-Path { param([string]$LiteralPath) return $true }\n${windowsRestartStatusScript}`))
  assert.deepEqual(restart, { required: true, reasons: ['Windows 组件更新待重启', 'Windows Update 待重启'] })
  const appInstaller = await answerConstrained('App Installer package', appInstallerQueryScript)
  if (appInstaller) assert.ok(JSON.parse(appInstaller).packageFamilyName)

  const sleeper = spawn(signed, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true })
  try {
    const probe = parseWindowsCliProcessProbeOutput(await answerConstrained('running CLI process', buildWindowsCliProcessProbeScript(), { XINGMANG_CLI_PROCESS_ROOT: signedDir }))
    assert.equal(probe.status, 'checked', probe.detail)
    assert.ok(probe.processes.some((match) => match.processId === sleeper.pid && match.executablePath === signed), JSON.stringify(probe))
  } finally {
    // The copy stays locked until it has exited, and the scratch folder is removed at the end.
    if (sleeper.exitCode === null && sleeper.signalCode === null) {
      await new Promise((resolve) => {
        sleeper.once('exit', resolve)
        sleeper.kill()
      })
    }
  }
}])

// "Nothing running" is what lets the startup pass rewrite a CLI's config, so the
// running CLI probe has to tell an empty listing from one that never ran (C-1).
// Get-CimInstance only writes an error when WMI is stopped, broken or denied;
// the stand-in below does the same, and it has to come back as a failure in
// both language modes, while a listing that finds nothing still reads as
// checked. A function shadows the cmdlet even after the script imports
// CimCmdlets, because functions come before cmdlets in command lookup.
checks.push(['running CLI process probe tells a listing that failed from an empty one, in both language modes', async () => {
  const failingListing = String.raw`
function Get-CimInstance {
  [CmdletBinding()]
  param([string]$ClassName)
  Write-Error 'WMI is unavailable (smoke stand-in)'
}
`
  const emptyRoot = path.join(scratch, 'no-such-cli', 'node_modules', '@anthropic-ai', 'claude-code')
  for (const constrained of [false, true]) {
    const mode = constrained ? 'ConstrainedLanguage' : 'FullLanguage'
    async function probeWith(script) {
      const env = trustedEnv({ XINGMANG_CLI_PROCESS_ROOT: emptyRoot })
      const output = constrained
        ? await runPowerShell(['-Command', constrainedWrapper], { ...env, XINGMANG_CONSTRAINED_SCRIPT: script })
        : await runPowerShell(['-Command', script], env)
      return parseWindowsCliProcessProbeOutput(output)
    }
    const empty = await probeWith(buildWindowsCliProcessProbeScript())
    assert.deepEqual(empty, { status: 'checked', processes: [] }, `${mode}: ${JSON.stringify(empty)}`)
    const failed = await probeWith(`${failingListing}\n${buildWindowsCliProcessProbeScript()}`)
    assert.equal(failed.status, 'unavailable', `${mode}: ${JSON.stringify(failed)}`)
    assert.match(String(failed.detail), /WMI is unavailable \(smoke stand-in\)/, mode)
    console.log(`info running CLI process probe in ${mode}: empty listing checked, failed listing ${JSON.stringify(failed.detail)}`)
  }
}])

// The managed-root hardening, run for real once, under ProgramData where the
// real root lives. A fresh folder there inherits ProgramData's Users
// create/write ACE, so this reproduces the standard-user write window; the unit
// tests pin the icacls ORDER, and this proves that on a real runner the window
// is gone the instant the first step (harden the root) returns, before the
// contents reset and setowner run, and that the contents reset's `\*` wildcard
// and the whole sequence produce a tree only SYSTEM/Administrators can write.
// Needs the elevated runner, as /setowner Administrators does.
checks.push(['the managed-root hardening closes the standard-user write window under ProgramData', async () => {
  const icacls = windowsSystemExecutable('icacls.exe', process.env, 'win32', machinePaths)
  const trusted = new Set(['S-1-5-18', 'S-1-5-32-544'])
  const usersWrite = new Set(['S-1-5-32-545', 'S-1-1-0', 'S-1-5-11'])
  const rootWriters = (dir) => inspectWindowsDirectoryTreeAcl(dir, machinePaths)
    .entries[0].allowWriteSids.map((sid) => String(sid).toUpperCase())
  const root = path.join(machinePaths.programData, `xingmang-probe-smoke-harden-${process.pid}`)
  fs.rmSync(root, { recursive: true, force: true })
  try {
    fs.mkdirSync(path.join(root, 'Cli', 'npm', 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(root, 'Cli', 'npm', 'node_modules', 'payload.js'), '// content')

    // The window's premise: before hardening, a standard user can write the
    // root. Asserted closed below only when this runner's ProgramData actually
    // grants it (a locked-down ProgramData would not, and is not a failure).
    const writableBefore = rootWriters(root).some((sid) => usersWrite.has(sid))
    console.log(`info managed-root hardening: fresh ProgramData child writable by a standard user before = ${writableBefore}`)

    let afterHarden = null
    let step = 0
    await applyWindowsRootHardening(root, async (args, timeoutMs) => {
      await new Promise((resolve, reject) => {
        const child = execFile(icacls, args, { env: trustedCommandEnvironment(), windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error) => error ? reject(error) : resolve())
        child.stdin?.end()
      })
      step += 1
      // Right after the harden step, before the reset and setowner run.
      if (step === 1) afterHarden = rootWriters(root)
    })
    assert.ok(afterHarden, 'the harden step did not run')
    for (const sid of afterHarden) assert.ok(trusted.has(sid), `${sid} can still write the root right after hardening`)
    if (writableBefore) console.log('info managed-root hardening: the pre-harden write window is closed the instant the root is hardened')

    const snapshot = inspectWindowsDirectoryTreeAcl(root, machinePaths)
    assert.ok(snapshot.entries.length > 0)
    for (const entry of snapshot.entries) {
      assert.ok(trusted.has(String(entry.ownerSid).toUpperCase()), `${entry.ownerSid} owns a hardened item`)
      assert.equal(entry.reparsePoint, false)
      for (const sid of entry.allowWriteSids) {
        assert.ok(trusted.has(String(sid).toUpperCase()), `${sid} can write a hardened item`)
      }
    }
    return `${snapshot.entries.length} entr(ies), window reproduced=${writableBefore}, root locked after harden`
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}])

function runFile(executable, argv) {
  return new Promise((resolve, reject) => {
    execFile(executable, argv, { encoding: 'utf8', windowsHide: true, timeout: probeBudgetMs }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

// The malformed value of the mocked checks above, in a real uninstall key under
// this runner's HKCU for the length of the check: an 8-byte REG_DWORD, which
// Windows stores as written and reg import takes in the hex(4) form regedit
// exports it in. It shows the premise holds (Get-ItemProperty fails the key) and
// that the shipped script, run as the app runs it, reads the key all the same.
checks.push(['external client inventory reads a real uninstall key that holds a malformed DWORD', async () => {
  const name = `XingmangProbeSmoke${process.pid}`
  const key = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${name}`
  const registryFile = path.join(scratch, 'malformed-uninstall-key.reg')
  const contents = ['Windows Registry Editor Version 5.00', '', `[${key}]`, '"DisplayName"="Xingmang probe smoke"', '"NoModify"=hex(4):01,00,00,00,00,00,00,00', ''].join('\r\n')
  fs.writeFileSync(registryFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(contents, 'utf16le')]))
  const reg = path.join(machinePaths.system32, 'reg.exe')
  try {
    // Inside the try: an import that fails halfway may still have created the key.
    await runFile(reg, ['import', registryFile])
    const premise = (await runEncoded(String.raw`
$ErrorActionPreference = 'Stop'
try { Get-ItemProperty -LiteralPath 'Registry::${key}' | Out-Null; 'read' } catch { 'failed: ' + $_.Exception.Message }
`)).trim()
    assert.match(premise, /^failed: /, `Get-ItemProperty read the malformed key, so this check no longer stands for the customer's case: ${premise}`)
    const script = windowsExternalClientInventoryScript()
      + `\n'SMOKE:' + @($registry | Where-Object { [string]$_.PSChildName -eq '${name}' }).Count + ':' + @($registryFailures | Where-Object { $_.entry -eq '${name}' }).Count`
    const output = await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(script)], trustedEnv())
    assert.equal(output.split(/\r?\n/).find((line) => line.startsWith('SMOKE:')), 'SMOKE:1:0', output)
    console.log(`info malformed uninstall key: Get-ItemProperty ${premise}; the inventory read it`)
  } finally {
    await runFile(reg, ['delete', key, '/f']).catch((error) => console.log(`::warning::could not delete the malformed uninstall key (left behind, unless the import never created it): ${error.message}`))
  }
}])

const {
  buildEnsureUserPathScript, buildRemoveUserPathScript, ensureDirectoryOnWindowsUserPath, removeDirectoryFromWindowsUserPath,
} = compiled('windows-cli-shell-access')
const { buildPowerShellJsonOutputStatements } = compiled('powershell-constrained-language')

// Exercise the native Grok receipt through both shipped callers. The two
// registry drives are fictitious even if a mock is lost. Neither reg.exe nor
// either environment broadcast is allowed to reach the runner.
checks.push(['Grok PATH receipts restore only an unchanged append in both language modes', async () => {
  const directory = String.raw`C:\模拟\Grok`
  const original = String.raw`C:\保留;%USERPROFILE%\bin;;`
  const receiptId = '11111111-1111-4111-8111-111111111111'
  for (const mode of ['FullLanguage', 'ConstrainedLanguage']) {
    let state = { raw: original, receipt: '' }
    async function runFixture(script, env) {
      const isolated = script
        .replaceAll('HKCU:', 'FixtureUser:').replaceAll('HKLM:', 'FixtureMachine:')
        .replace(/^.*\$query = & .*XINGMANG_REG_EXE.*$/m, '  $query = @(" Path REG_EXPAND_SZ fixture"); $LASTEXITCODE = 0')
        .replace(/^.*& \$env:XINGMANG_SETX_EXE.*$/m, '  $LASTEXITCODE = 0')
        .replace(/^.*\[Environment\]::SetEnvironmentVariable.*$/m, '  $null = 0')
      assert.doesNotMatch(isolated, /HKCU|HKLM|Registry::|XINGMANG_(?:REG|SETX)_EXE|SetEnvironmentVariable/i)
      const fixture = String.raw`
if ($ExecutionContext.SessionState.LanguageMode -ne $env:FIXTURE_MODE) { throw 'unexpected language mode' }
$script:values = @{ Path = $env:FIXTURE_PATH }
$script:values[$env:XINGMANG_GROK_NAME] = [string]$env:FIXTURE_RECEIPT
function Test-Path { param($LiteralPath) return $true }
function Get-ItemProperty {
  param($LiteralPath, $Name, $ErrorAction)
  if ($LiteralPath.StartsWith('FixtureMachine:')) { return @{ Path = 'C:\Windows' } }
  return @{ $Name = $script:values[$Name] }
}
function New-ItemProperty {
  param($LiteralPath, $Name, $Value, $PropertyType, [switch]$Force)
  if ($Name -eq 'Path' -and ($PropertyType -ne 'ExpandString' -or !$script:values[$env:XINGMANG_GROK_NAME])) { throw 'unowned PATH write' }
  $script:values[$Name] = $Value
}
function Remove-ItemProperty { param($LiteralPath, $Name, $ErrorAction) $script:values.Remove($Name) }
$answer = & { ${isolated} }
$result = @{ raw = $script:values.Path; receipt = [string]$script:values[$env:XINGMANG_GROK_NAME]; answer = $answer }
${buildPowerShellJsonOutputStatements('$result | ConvertTo-Json -Compress').join('\n')}
`
      const input = Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('XINGMANG_GROK_')))
      const output = await runPowerShell(['-Command', mode === 'ConstrainedLanguage' ? constrainedWrapper : fixture], trustedEnv({
        ...input, FIXTURE_MODE: mode, FIXTURE_PATH: state.raw, FIXTURE_RECEIPT: state.receipt, XINGMANG_CONSTRAINED_SCRIPT: fixture,
      }))
      if (mode === 'ConstrainedLanguage') assert.match(output, /^[\x00-\x7F]+$/)
      const { raw, receipt, answer } = JSON.parse(output)
      state = { raw, receipt }
      return answer
    }
    assert.equal(await ensureDirectoryOnWindowsUserPath(directory, { receiptId, runPowerShell: runFixture }), 'added')
    assert.equal(state.raw, original + ';' + directory)
    assert.ok(state.receipt.includes(receiptId))
    const added = state
    assert.equal(await removeDirectoryFromWindowsUserPath(directory, { receiptId, runPowerShell: runFixture }), 'removed')
    assert.deepEqual(state, { raw: original, receipt: '' })
    state = { ...added, raw: 'D:\\Other;' + added.raw }
    assert.equal(await removeDirectoryFromWindowsUserPath(directory, { onlyOwnedGrok: true, runPowerShell: runFixture }), 'absent')
    assert.deepEqual(state, { raw: 'D:\\Other;' + added.raw, receipt: '' })
  }
}])

const { buildClearUserProxyScript } = compiled('stale-proxy-environment')
const { buildClearProviderOverridesScript, buildFindProviderOverridesScript } = compiled('diagnostic-fixes')
const {
  antigravityEnvironmentClearVariable,
  buildAnnounceWindowsAntigravityEnvironmentScript,
  buildClearWindowsAntigravityEnvironmentScript,
  buildReadWindowsAntigravityEnvironmentScript,
  hasWindowsAntigravityEnvironment,
} = compiled('antigravity-windows-environment')

// reg export writes UTF-16LE whatever the console code page is, so what comes
// back is what is stored: the kind, and the text with %VAR% left as written.
async function readUserEnvironment() {
  const file = path.join(scratch, `user-environment-${Date.now()}.reg`)
  await runFile(path.join(machinePaths.system32, 'reg.exe'), ['export', 'HKCU\\Environment', file, '/y'])
  const text = fs.readFileSync(file).toString('utf16le').replace(/^\uFEFF/, '').replace(/\\\r?\n\s*/g, '')
  fs.rmSync(file, { force: true })
  const values = new Map()
  for (const line of text.split(/\r?\n/)) {
    const match = /^"((?:[^"\\]|\\.)*)"=(.*)$/.exec(line)
    if (!match) continue
    const data = match[2]
    let entry = { kind: 'other', value: data }
    if (data.startsWith('"')) entry = { kind: 'REG_SZ', value: data.slice(1, -1).replace(/\\(.)/g, '$1') }
    else if (data.startsWith('hex(2):')) {
      const bytes = Buffer.from(data.slice('hex(2):'.length).split(',').filter(Boolean).map((byte) => parseInt(byte, 16)))
      entry = { kind: 'REG_EXPAND_SZ', value: bytes.toString('utf16le').replace(/\0+$/, '') }
    } else if (data.startsWith('dword:')) entry = { kind: 'REG_DWORD', value: String(parseInt(data.slice('dword:'.length), 16)) }
    values.set(match[1].replace(/\\(.)/g, '$1').toLowerCase(), entry)
  }
  return values
}

async function setUserEnvironmentValue(name, kind, value) {
  await runFile(path.join(machinePaths.system32, 'reg.exe'), ['add', 'HKCU\\Environment', '/v', name, '/t', kind, '/d', value, '/f'])
}

async function deleteUserEnvironmentValue(name) {
  await runFile(path.join(machinePaths.system32, 'reg.exe'), ['delete', 'HKCU\\Environment', '/v', name, '/f']).catch(() => undefined)
}

// Adding a CLI's folder to the user PATH, taking it out again, reading and
// clearing stale proxy variables, clearing provider overrides: each was refused
// at its second line where an application-control policy is enforced (this
// runner under __PSLockdownPolicy=4, 2026-11-10). Each step runs here once as
// the app runs it and once in a session switched to ConstrainedLanguage, which
// takes the scripts' other branch, against this runner's own HKCU\Environment,
// and both must leave the same values behind: the user PATH keeps its
// %USERPROFILE% entries as written, a Chinese folder name, and its kind. The
// runner's own values are put back at the end.
checks.push(['the user environment scripts leave the same registry values behind in ConstrainedLanguage as in FullLanguage', async () => {
  const executables = {
    XINGMANG_REG_EXE: windowsSystemExecutable('reg.exe'),
    XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
    XINGMANG_SMOKE_HOST: '127.0.0.1',
  }
  const profile = process.env.USERPROFILE
  // The long spelling: this runner's temp folder is the 8.3 one (RUNNER~1),
  // which GetFullPath in Windows PowerShell expands and the ConstrainedLanguage
  // statements leave as written (see windows-cli-shell-access.ts).
  const target = path.join(fs.realpathSync.native(scratch), '中文目录', 'npm')
  const stored = 'C:\\xingmang-smoke-keep;%USERPROFILE%\\xingmang-smoke-ref;C:\\中文工具\\bin;%XINGMANG_SMOKE_UNSET%\\x'
  const watchedProxies = ['HTTP_PROXY', 'ALL_PROXY', 'HTTPS_PROXY', 'NO_PROXY']
  const watchedOverrides = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'CODEX_HOME']
  // Antigravity's gateway settings: the four 0.2.25 and 0.2.26 wrote (the app
  // now writes Antigravity's own config file and only reads and takes these
  // away), plus one of the user's own gateway variables that must be left
  // exactly as it was.
  const watchedAntigravity = ['AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL', 'AGY_LLM_GATEWAY_MODELS', 'AGY_LLM_GATEWAY_HEADERS']
  // What the app read back and recognized as its own, handed to the clean-up the same way.
  const antigravityExpected = (models) => Object.fromEntries(Object.entries({
    AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc',
    AGY_LLM_GATEWAY_API_KEY: 'sk-smoke0123456789',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: models,
  }).map(([name, value]) => [antigravityEnvironmentClearVariable(name), value]))
  fs.mkdirSync(target, { recursive: true })
  // [label, setup, script, extra environment, watched values]
  const steps = [
    ['add the folder', () => setUserEnvironmentValue('Path', 'REG_EXPAND_SZ', stored), buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: target }, ['Path']],
    ['add it again', null, buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: target }, ['Path']],
    ['add it spelled another way', null, buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: `${target.replaceAll('\\', '/')}/../npm/` }, ['Path']],
    ['take it out', null, buildRemoveUserPathScript(), { XINGMANG_REMOVE_PATH: target }, ['Path']],
    ['take it out again', null, buildRemoveUserPathScript(), { XINGMANG_REMOVE_PATH: target }, ['Path']],
    ['find a %USERPROFILE% spelling', () => setUserEnvironmentValue('Path', 'REG_EXPAND_SZ', '%USERPROFILE%\\xingmang-smoke-npm'), buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: `${profile}\\xingmang-smoke-npm` }, ['Path']],
    ['take out a %USERPROFILE% spelling', () => setUserEnvironmentValue('Path', 'REG_EXPAND_SZ', 'C:\\xingmang-smoke-keep;%USERPROFILE%\\xingmang-smoke-npm'), buildRemoveUserPathScript(), { XINGMANG_REMOVE_PATH: `${profile}\\xingmang-smoke-npm` }, ['Path']],
    ['add to a REG_SZ PATH', () => setUserEnvironmentValue('Path', 'REG_SZ', 'C:\\xingmang-smoke-keep;C:\\中文工具\\bin'), buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: target }, ['Path']],
    ['take out of a REG_SZ PATH', null, buildRemoveUserPathScript(), { XINGMANG_REMOVE_PATH: target }, ['Path']],
    ['add without a user PATH', () => deleteUserEnvironmentValue('Path'), buildEnsureUserPathScript(), { XINGMANG_ADD_PATH: target }, ['Path']],
    ['take out the only entry', null, buildRemoveUserPathScript(), { XINGMANG_REMOVE_PATH: target }, ['Path']],
    ['read the proxy settings', async () => {
      await setUserEnvironmentValue('HTTP_PROXY', 'REG_SZ', 'http://127.0.0.1:9/中文')
      await setUserEnvironmentValue('ALL_PROXY', 'REG_EXPAND_SZ', 'socks5://%XINGMANG_SMOKE_HOST%:1080')
      await setUserEnvironmentValue('HTTPS_PROXY', 'REG_DWORD', '1')
      await setUserEnvironmentValue('NO_PROXY', 'REG_SZ', 'localhost')
    }, buildReadProxyScopesScript(), {}, []],
    ['clear the proxy settings', null, buildClearUserProxyScript(), { XINGMANG_CLEAR_PROXY: 'HTTP_PROXY;ALL_PROXY;NOT_A_PROXY;HTTPS_PROXY' }, watchedProxies],
    ['clear the provider overrides', async () => {
      await setUserEnvironmentValue('ANTHROPIC_BASE_URL', 'REG_SZ', 'http://127.0.0.1:9')
      await setUserEnvironmentValue('OPENAI_BASE_URL', 'REG_EXPAND_SZ', 'http://%XINGMANG_SMOKE_HOST%:9')
      await setUserEnvironmentValue('CODEX_HOME', 'REG_DWORD', '1')
    }, buildClearProviderOverridesScript(), { XINGMANG_CLEAR_OVERRIDES: 'ANTHROPIC_BASE_URL;OPENAI_BASE_URL;CODEX_HOME;NOT_AN_OVERRIDE' }, watchedOverrides],
    // What the clean-up looks at again after it fails: names only, and the same
    // values count as set (a string kind; CODEX_HOME's DWORD does not).
    ['find the provider overrides', () => setUserEnvironmentValue('ANTHROPIC_BASE_URL', 'REG_EXPAND_SZ', 'http://%XINGMANG_SMOKE_HOST%:9'),
      buildFindProviderOverridesScript(), { XINGMANG_FIND_OVERRIDES: 'ANTHROPIC_BASE_URL;OPENAI_BASE_URL;CODEX_HOME;NOT_AN_OVERRIDE' }, watchedOverrides],
    // What an older version left: four plain strings next to the user's own header.
    ['read the Antigravity settings', async () => {
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_URL', 'REG_SZ', 'https://xm.solov.cc')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_API_KEY', 'REG_SZ', 'sk-smoke0123456789')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_WIRE_PROTOCOL', 'REG_SZ', 'genai')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_MODELS', 'REG_SZ', 'gemini-3.8-flash')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_HEADERS', 'REG_SZ', 'X-Team: 中文')
    }, buildReadWindowsAntigravityEnvironmentScript(), {}, []],
    // Sent again when the clean-up's own notice ran out of time: changes nothing, leaves no value behind.
    ['announce the Antigravity settings', null, buildAnnounceWindowsAntigravityEnvironmentScript(), {}, watchedAntigravity],
    // Moved into Antigravity's config file, or going back to the official account: the four go, the user's own header stays.
    ['clear the Antigravity settings', null, buildClearWindowsAntigravityEnvironmentScript(), antigravityExpected('gemini-3.8-flash'), watchedAntigravity],
    ['clear the Antigravity settings again', null, buildClearWindowsAntigravityEnvironmentScript(), antigravityExpected('gemini-3.8-flash'), watchedAntigravity],
    ['leave an Antigravity value the user changed', async () => {
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_URL', 'REG_SZ', 'https://xm.solov.cc')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_API_KEY', 'REG_SZ', 'sk-smoke0123456789')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_WIRE_PROTOCOL', 'REG_SZ', 'genai')
      await setUserEnvironmentValue('AGY_LLM_GATEWAY_MODELS', 'REG_SZ', 'my-own-model')
    }, buildClearWindowsAntigravityEnvironmentScript(), antigravityExpected('gemini-3.8-flash'), watchedAntigravity],
  ]
  const original = await readUserEnvironment()
  const outcomes = { full: [], constrained: [] }
  const probes = []
  try {
    for (const mode of ['full', 'constrained']) {
      for (const [label, setup, script, extra, watched] of steps) {
        if (setup) await setup()
        const env = trustedEnv({ ...executables, ...extra })
        const stdout = mode === 'full'
          ? await runPowerShell(['-Command', script], env)
          : await runPowerShell(['-Command', constrainedWrapper], { ...env, XINGMANG_CONSTRAINED_SCRIPT: script })
        if (mode === 'constrained') assert.match(stdout, /^[\x00-\x7F]*$/, `${label}: ${stdout}`)
        const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        // The proxy reader answers in UTF-8 in FullLanguage and with \uXXXX escapes otherwise.
        const answer = script === buildReadProxyScopesScript()
          ? JSON.parse(lines.at(-1)).user
          : script === buildReadWindowsAntigravityEnvironmentScript() ? JSON.parse(lines.at(-1)) : lines
        const values = await readUserEnvironment()
        assert.equal(values.has('xingmang_environment_refresh') || values.has('xingmang_path_refresh'), false, `${mode} ${label} left its refresh value behind`)
        outcomes[mode].push({ label, answer, state: Object.fromEntries(watched.map((name) => [name, values.get(name.toLowerCase()) ?? null])) })
      }
    }
    // The cheap look before any PowerShell, with the real reg.exe: exit code 1 is "not there".
    await deleteUserEnvironmentValue('AGY_LLM_GATEWAY_URL')
    // The last step kept the customer's menu. Finding a value is not permission to remove it.
    assert.equal(await hasWindowsAntigravityEnvironment(), true)
    await deleteUserEnvironmentValue('AGY_LLM_GATEWAY_MODELS')
    probes.push(await hasWindowsAntigravityEnvironment())
    await setUserEnvironmentValue('AGY_LLM_GATEWAY_URL', 'REG_SZ', 'https://xm.solov.cc')
    probes.push(await hasWindowsAntigravityEnvironment())
  } finally {
    for (const name of [...watchedProxies, ...watchedOverrides, ...watchedAntigravity]) {
      const entry = original.get(name.toLowerCase())
      if (entry) await setUserEnvironmentValue(name, entry.kind, entry.value)
      else await deleteUserEnvironmentValue(name)
    }
    const originalPath = original.get('path')
    if (originalPath) await setUserEnvironmentValue('Path', originalPath.kind, originalPath.value)
    else await deleteUserEnvironmentValue('Path')
  }
  assert.deepEqual(outcomes.constrained, outcomes.full)
  const byLabel = new Map(outcomes.full.map((outcome) => [outcome.label, outcome]))
  assert.deepEqual(byLabel.get('add the folder'), { label: 'add the folder', answer: ['added'], state: { Path: { kind: 'REG_EXPAND_SZ', value: `${stored};${target}` } } })
  assert.deepEqual(byLabel.get('add it again').answer, ['present'])
  assert.deepEqual(byLabel.get('add it spelled another way').answer, ['present'])
  assert.deepEqual(byLabel.get('take it out').state.Path, { kind: 'REG_EXPAND_SZ', value: stored })
  assert.deepEqual(byLabel.get('take it out again').answer, ['absent'])
  assert.deepEqual(byLabel.get('find a %USERPROFILE% spelling').answer, ['present'])
  assert.deepEqual(byLabel.get('take out a %USERPROFILE% spelling').state.Path, { kind: 'REG_EXPAND_SZ', value: 'C:\\xingmang-smoke-keep' })
  assert.deepEqual(byLabel.get('add to a REG_SZ PATH').state.Path, { kind: 'REG_SZ', value: `C:\\xingmang-smoke-keep;C:\\中文工具\\bin;${target}` })
  assert.deepEqual(byLabel.get('add without a user PATH').state.Path, { kind: 'REG_EXPAND_SZ', value: target })
  assert.deepEqual(byLabel.get('read the proxy settings').answer, { HTTP_PROXY: 'http://127.0.0.1:9/中文', ALL_PROXY: 'socks5://127.0.0.1:1080' })
  assert.deepEqual(byLabel.get('clear the proxy settings'), {
    label: 'clear the proxy settings',
    answer: ['cleared:HTTP_PROXY;ALL_PROXY;HTTPS_PROXY'],
    state: { HTTP_PROXY: null, ALL_PROXY: null, HTTPS_PROXY: null, NO_PROXY: { kind: 'REG_SZ', value: 'localhost' } },
  })
  const written = (models) => ({
    AGY_LLM_GATEWAY_URL: { kind: 'REG_SZ', value: 'https://xm.solov.cc' },
    AGY_LLM_GATEWAY_API_KEY: { kind: 'REG_SZ', value: 'sk-smoke0123456789' },
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: { kind: 'REG_SZ', value: 'genai' },
    AGY_LLM_GATEWAY_MODELS: { kind: 'REG_SZ', value: models },
    AGY_LLM_GATEWAY_HEADERS: { kind: 'REG_SZ', value: 'X-Team: 中文' },
  })
  assert.deepEqual(byLabel.get('announce the Antigravity settings'), {
    label: 'announce the Antigravity settings', answer: ['announced'], state: written('gemini-3.8-flash'),
  })
  assert.deepEqual(probes, [false, true])
  assert.deepEqual(byLabel.get('read the Antigravity settings').answer, {
    AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc',
    AGY_LLM_GATEWAY_API_KEY: 'sk-smoke0123456789',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: 'gemini-3.8-flash',
  })
  const cleared = {
    AGY_LLM_GATEWAY_URL: null,
    AGY_LLM_GATEWAY_API_KEY: null,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: null,
    AGY_LLM_GATEWAY_MODELS: null,
    AGY_LLM_GATEWAY_HEADERS: { kind: 'REG_SZ', value: 'X-Team: 中文' },
  }
  assert.deepEqual(byLabel.get('clear the Antigravity settings'), { label: 'clear the Antigravity settings', answer: ['removed'], state: cleared })
  assert.deepEqual(byLabel.get('clear the Antigravity settings again'), { label: 'clear the Antigravity settings again', answer: ['unchanged'], state: cleared })
  assert.deepEqual(byLabel.get('leave an Antigravity value the user changed'), {
    label: 'leave an Antigravity value the user changed',
    answer: ['removed'],
    state: { ...cleared, AGY_LLM_GATEWAY_MODELS: { kind: 'REG_SZ', value: 'my-own-model' } },
  })
  assert.deepEqual(byLabel.get('clear the provider overrides'), {
    label: 'clear the provider overrides',
    answer: ['cleared:ANTHROPIC_BASE_URL;OPENAI_BASE_URL', 'machine:'],
    state: { ANTHROPIC_BASE_URL: null, OPENAI_BASE_URL: null, CODEX_HOME: { kind: 'REG_DWORD', value: '1' } },
  })
  assert.deepEqual(byLabel.get('find the provider overrides'), {
    label: 'find the provider overrides',
    answer: ['user:ANTHROPIC_BASE_URL', 'machine:'],
    state: { ANTHROPIC_BASE_URL: { kind: 'REG_EXPAND_SZ', value: 'http://%XINGMANG_SMOKE_HOST%:9' }, OPENAI_BASE_URL: null, CODEX_HOME: { kind: 'REG_DWORD', value: '1' } },
  })
}])

// Where an application-control policy is enforced, every -Command string runs
// in ConstrainedLanguage; on a customer's machine the inventory was refused as
// a whole, so the Claude Desktop, OpenCode and WorkBuddy cards read
// 「命令执行失败（退出码 1）」 on every scan (2026-11-10). Real stand-ins here:
// a WorkBuddy uninstall key that also holds the malformed DWORD above, so its
// values are read one by one (the part that differs in ConstrainedLanguage),
// pointing into a folder with a Chinese name, and a Claude Desktop key found
// through its DisplayIcon (OpenCode's key played that part until OpenCode was
// retired on 2026-12-06); both executables are copies of this Node.js. The session is
// switched to ConstrainedLanguage before the script runs: on this runner under
// the system lockdown debug policy (__PSLockdownPolicy=4) the same script found
// the same two clients with the same results. It must answer in ASCII (the
// output stays in the console code page there), find both at their real
// paths, reuse a remembered signature whose subject is not ASCII, and still
// turn away every path GetFullPath would rewrite.
checks.push(['external client inventory answers in ConstrainedLanguage', async () => {
  const root = path.join(fs.realpathSync.native(scratch), '星芒 盘点')
  const workbuddy = path.join(root, 'WorkBuddy', 'WorkBuddy.exe')
  const claude = path.join(root, 'Claude', 'Claude.exe')
  const uninstall = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  // Claude Desktop's key is found by its DisplayName under a key of the smoke's
  // own: the cleanup below deletes these keys, and the real AnthropicClaude one
  // belongs to whoever has Claude installed.
  const keys = [`${uninstall}\\{BFD312E9-1019-4F57-9F44-F86246833B50}`, `${uninstall}\\{5A1F0C3E-7B2D-4E8A-9C61-0D3B2F4E6A71}`]
  const quoted = (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  for (const file of [workbuddy, claude]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.copyFileSync(process.execPath, file)
  }
  const registryFile = path.join(scratch, 'constrained-inventory.reg')
  const contents = ['Windows Registry Editor Version 5.00', '',
    `[${keys[0]}]`, '"DisplayName"="WorkBuddy"', '"DisplayVersion"="9.9.9"', `"InstallLocation"=${quoted(path.dirname(workbuddy))}`, '"NoModify"=hex(4):01,00,00,00,00,00,00,00', '',
    `[${keys[1]}]`, '"DisplayName"="Claude"', '"DisplayVersion"="1.2.3"', `"DisplayIcon"=${quoted(`"${claude}",0`)}`, ''].join('\r\n')
  fs.writeFileSync(registryFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(contents, 'utf16le')]))
  const reg = path.join(machinePaths.system32, 'reg.exe')
  const wrapper = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\nInvoke-Expression $env:XINGMANG_CONSTRAINED_SCRIPT"
  const runConstrained = (script, extra = {}) => runPowerShell(['-Command', wrapper], trustedEnv({ XINGMANG_CONSTRAINED_SCRIPT: script, ...extra }))
  const inventory = async (script) => {
    const output = (await runConstrained(script)).trim()
    assert.match(output, /^[\x00-\x7F]+$/, output)
    return JSON.parse(output)
  }
  const client = (data, tool) => data.clients.find((entry) => entry.tool === tool)
  try {
    // Inside the try: an import that fails halfway may still have created a key.
    await runFile(reg, ['import', registryFile])
    const scan = await inventory(windowsExternalClientInventoryScript())
    assert.equal(client(scan, 'workbuddy')?.path, workbuddy, JSON.stringify(scan))
    assert.equal(client(scan, 'workbuddy')?.version, '9.9.9')
    assert.match(client(scan, 'workbuddy')?.signatureStamp ?? '', /^\d+:\d+:\d+$/)
    assert.ok(client(scan, 'workbuddy')?.signatureStatus, JSON.stringify(scan))
    assert.equal(client(scan, 'claudeDesktop')?.path, claude, JSON.stringify(scan))
    assert.equal(client(scan, 'claudeDesktop')?.version, '1.2.3')
    assert.deepEqual(scan.registryFailures, [])
    assert.equal(scan.timings.signaturesChecked, 2)
    for (const [section, value] of Object.entries(scan.timings)) assert.ok(Number.isSafeInteger(value) && value >= 0, `${section}: ${JSON.stringify(scan.timings)}`)
    const remembered = { path: workbuddy, stamp: client(scan, 'workbuddy').signatureStamp, status: 'Valid', subject: 'CN=星芒 Remembered', version: '9.9.9' }
    const launch = await inventory(windowsExternalClientInventoryScript([remembered], 'workbuddy'))
    assert.deepEqual(launch.clients.map((entry) => [entry.tool, entry.path, entry.signatureSubject]), [['workbuddy', workbuddy, 'CN=星芒 Remembered']])
    assert.equal(launch.timings.signaturesReused, 1)
    const directory = path.dirname(workbuddy)
    // Get-LocalExecutableRejection answers '' for a path it accepts and names the
    // refusal otherwise; the refusal only reaches the runtime log, but a missing
    // program must read as missing, not as a path it could not read.
    const cases = [
      [workbuddy, 'accepted'],
      [workbuddy.toLowerCase(), 'accepted'],
      [`${directory}\\.\\WorkBuddy.exe`, 'invalid'],
      [`${directory}\\..\\WorkBuddy\\WorkBuddy.exe`, 'invalid'],
      [`${directory}\\\\WorkBuddy.exe`, 'invalid'],
      [`${directory}/WorkBuddy.exe`, 'invalid'],
      [`${directory}.\\WorkBuddy.exe`, 'invalid'],
      [`${directory} \\WorkBuddy.exe`, 'invalid'],
      [`${directory}\\WorkBuddyAI.exe`, 'missing'],
    ]
    const checked = await runConstrained(`${windowsExternalClientInventoryScript()}\n'CHECKED:' + (@(foreach ($pathCase in (ConvertFrom-Json $env:XINGMANG_PATH_CASES)) { $rejection = Get-LocalExecutableRejection $pathCase; if ($rejection) { [string]$rejection } else { 'accepted' } }) -join ',')`, { XINGMANG_PATH_CASES: JSON.stringify(cases.map(([candidate]) => candidate)) })
    assert.equal(checked.split(/\r?\n/).find((line) => line.startsWith('CHECKED:')), `CHECKED:${cases.map(([, expected]) => expected).join(',')}`, checked)
    console.log(`info external client inventory in ConstrainedLanguage: timings=${JSON.stringify(scan.timings)}`)
  } finally {
    for (const key of keys) await runFile(reg, ['delete', key, '/f']).catch((error) => console.log(`::warning::could not delete ${key} (left behind, unless the import never created it): ${error.message}`))
    fs.rmSync(root, { recursive: true, force: true })
  }
}])

// The CLI terminal itself stays closed, but the step of its launch that reads
// the folder's name runs here. The broker's Start-Process resolves
// -WorkingDirectory as a wildcard, so a project folder such as 作业[1] used to
// fail on every open. The broker the app builds for such a folder runs as built,
// except that its Start-Process starts a hidden, waited-for cmd.exe in place of
// the terminal, so the runner keeps no window; cmd records where it was started.
// Unescaped, the same broker must still fail: that is the premise of the
// escaping, and the failure is the one the customer's error dialog quotes (on a Chinese
// Windows) and the log keeps, so it must come back as the cause alone, in plain
// text that reads back as UTF-8.
// Both shells the app may pick are tried.
const {
  buildCliLaunchPlan,
  buildWindowsCliLaunchOutput,
  decodeWindowsPowerShellCommand,
  describeWindowsCliLaunchError,
  parseStartedWindowsProcessId,
  parseWindowsCliLaunchCause,
  powerShellLiteral,
  windowsPowerShellCandidates,
} = compiled('windows-elevation')
const { isChineseSentence } = compiled('chinese-sentence')
const launchBrokerMarker = path.join(scratch, 'launch-broker-cwd.txt')

function withLaunchedCmd(broker) {
  const cmd = path.join(machinePaths.system32, 'cmd.exe')
  // /u: cmd writes what `cd` prints as UTF-16, so the folder's Chinese name survives the file.
  const argumentList = ['/d', '/u', '/c', `cd > "${launchBrokerMarker}"`].map(powerShellLiteral).join(', ')
  const launched = / -FilePath '(?:[^']|'')*' -ArgumentList @\([^)]*\) -WorkingDirectory /
  const shown = ' -WindowStyle Normal -PassThru;'
  assert.ok(launched.test(broker) && broker.includes(shown), 'the broker no longer reads the way this check expects')
  return broker
    .replace(launched, () => ` -FilePath ${powerShellLiteral(cmd)} -ArgumentList @(${argumentList}) -WorkingDirectory `)
    .replace(shown, () => ' -WindowStyle Hidden -Wait -PassThru;')
}

function runLaunchBroker(shell, script, cwd) {
  return new Promise((resolve) => {
    const child = execFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(script)], {
      cwd, env: trustedEnv(), encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, timeout: probeBudgetMs,
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
    child.stdin?.end()
  })
}

// Before opening the Antigravity desktop app the main process asks whether this
// very Antigravity.exe is already running: a second copy exits at once and the
// new settings never reach the running one, so the customer is asked to quit it
// first. The question runs under trustedCommandEnvironment and, where an
// application-control policy is enforced, in ConstrainedLanguage. A copy of
// node.exe named Antigravity.exe under a Chinese folder name has to be found in
// both modes, so the \uXXXX escaping is exercised on a real path too. Only a
// copy that started before the settings last changed is asked to quit (复查 A
// 第 2 轮第 2 条), so each entry also carries its start time: a hashtable and
// DateTime's own method, both allowed in ConstrainedLanguage, and both modes
// have to give the same time, between the spawn and the answer.
checks.push(['the Antigravity running check finds the app and when it started in ConstrainedLanguage as in FullLanguage', async () => {
  const executable = path.join(fs.realpathSync.native(scratch), '星芒 程序', 'Antigravity.exe')
  fs.mkdirSync(path.dirname(executable), { recursive: true })
  fs.copyFileSync(process.execPath, executable)
  const script = buildAntigravityDesktopWindowsProcessScript()
  const idle = await runConstrained(script)
  assert.deepEqual(parseAntigravityDesktopWindowsProcesses(idle, executable), [], idle)
  const spawnedAt = Date.now()
  const app = spawn(executable, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true })
  try {
    const started = Date.now()
    const full = await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(script)], trustedEnv())
    console.log(`info Antigravity running check in FullLanguage took ${Date.now() - started} ms`)
    const constrained = await runConstrained(script)
    const answeredAt = Date.now()
    assert.match(constrained.trim(), /^[\x00-\x7F]+$/, constrained)
    const fullStarts = parseAntigravityDesktopWindowsProcesses(full, executable)
    assert.deepEqual(parseAntigravityDesktopWindowsProcesses(constrained, executable), fullStarts, `${full}\n${constrained}`)
    assert.equal(fullStarts?.length, 1, full)
    // Same clock on both sides; a second of slack for FILETIME against Date.now() rounding.
    const startedAt = fullStarts[0]
    assert.ok(startedAt !== null && startedAt >= spawnedAt - 1_000 && startedAt <= answeredAt, `${full} (spawned ${spawnedAt}, answered ${answeredAt})`)
  } finally {
    // The copy stays locked until it has exited, and the scratch folder is removed at the end.
    if (app.exitCode === null && app.signalCode === null) {
      await new Promise((resolve) => {
        app.once('exit', resolve)
        app.kill()
      })
    }
  }
}])

checks.push(['the CLI launch broker opens a folder whose name has brackets, and reports a failure by its cause', async () => {
  const folder = path.join(scratch, '作业[1]', 'a`[b]')
  fs.mkdirSync(folder, { recursive: true })
  const shells = windowsPowerShellCandidates(process.env, 'win32', machinePaths).filter((shell) => fs.existsSync(shell))
  assert.ok(shells.length > 0)
  for (const shell of shells) {
    const name = path.basename(shell)
    const broker = withLaunchedCmd(decodeWindowsPowerShellCommand(buildCliLaunchPlan({ executable: process.execPath, workspace: folder, title: 'smoke' }, shell).argv.at(-1)))
    const shipped = / -WorkingDirectory ('(?:[^']|'')*') /.exec(broker)?.[1]
    assert.ok(shipped && shipped !== powerShellLiteral(folder), 'the broker no longer escapes the folder')

    fs.rmSync(launchBrokerMarker, { force: true })
    const startedAt = Date.now()
    const opened = await runLaunchBroker(shell, broker, folder)
    const elapsed = Date.now() - startedAt
    assert.equal(opened.error, null, `${name}: ${opened.stderr}`)
    assert.ok(parseStartedWindowsProcessId(opened.stdout), `${name} printed no process id: ${opened.stdout}`)
    // Both sides resolved, so a short 8.3 temp path still compares equal.
    const recorded = fs.readFileSync(launchBrokerMarker, 'utf16le').trim()
    assert.equal(fs.realpathSync.native(recorded).toLowerCase(), fs.realpathSync.native(folder).toLowerCase())

    const unescapedBroker = broker.replace(shipped, () => powerShellLiteral(folder))
    const unescaped = await runLaunchBroker(shell, unescapedBroker, folder)
    assert.ok(unescaped.error, `${name} opened the folder unescaped, so escaping it no longer matches what PowerShell does`)
    // The broker's catch wrote the cause, not PowerShell: no error view in CLIXML. A CLIXML
    // header alone may still come first, when the host reported progress before the catch ran.
    assert.ok(!unescaped.stderr.includes('<S S="Error">'), `${name} reported the failure itself: ${unescaped.stderr}`)
    assert.match(unescaped.stderr, /wildcard|通配符/i, `${name}: ${unescaped.stderr}`)
    assert.ok(unescaped.stderr.includes('作'), `${name} did not report the folder's name as UTF-8: ${unescaped.stderr}`)
    // What the error dialog would say, given what execFileAsync hands launchCliPowerShell. The
    // cause is quoted only when PowerShell said it in Chinese; an English runner's stays in the
    // log with the rest of the output (#1100 第1、4条).
    const failure = Object.assign(unescaped.error, { stdout: unescaped.stdout, stderr: unescaped.stderr })
    const dialog = describeWindowsCliLaunchError(failure)
    if (isChineseSentence(parseWindowsCliLaunchCause(unescaped.stderr) ?? '')) {
      assert.ok(dialog.startsWith('Windows 无法启动 PowerShell：') && dialog.includes('作业'), `${name}: ${dialog}`)
    } else {
      assert.equal(dialog, 'Windows 未能启动 PowerShell，原因已记录到运行日志。', `${name}: ${dialog}`)
    }
    assert.doesNotMatch(dialog, /Command failed|EncodedCommand|CLIXML|<S /, `${name}: ${dialog}`)
    assert.ok(buildWindowsCliLaunchOutput(failure).stderr?.includes('作'), `${name}: the log lost the folder's name: ${unescaped.stderr}`)

    // Printed only: whether this runner would garble the same cause without the switch.
    const withoutSwitch = await runLaunchBroker(shell, unescapedBroker.slice(unescapedBroker.indexOf('Import-Module')), folder)
    const header = unescaped.stderr.startsWith('#< CLIXML') ? 'after a CLIXML header' : 'as plain text'
    console.log(`info CLI launch broker on ${name}: opened the folder in ${elapsed}ms; unescaped the cause came back ${header} and the dialog would read ${JSON.stringify(dialog)}, and without the UTF-8 switch the folder's name ${withoutSwitch.stderr.includes('作') ? 'still comes through' : 'is lost'}`)
  }
}])

// The Codex debugging port owner lookup reads the TCP table with netstat.exe
// now, not PowerShell, so it is checked against a port whose owners are known
// rather than an empty one. This process listens on the port, and its end
// closes one connection first, which leaves a TIME_WAIT row with PID 0 on the
// port, the way Codex's end of a closed request does. A second process then
// connects out from 127.0.0.2 with the same port number, which must not count,
// and a third listens on it over IPv6, which must. Every lookup is held to the
// limit the app gives it.
function listenOn(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options, () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

function connectUntilClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('error', reject)
    socket.once('close', resolve)
    socket.resume()
  })
}

// Resolves with the helper's first line, which says what it managed to set up.
function startPortHelper(source) {
  const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const ready = new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`port helper said nothing within 30000ms: ${output}`)), 30_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('\n')) {
        clearTimeout(timer)
        resolve(output.split('\n')[0].trim())
      }
    })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => { clearTimeout(timer); reject(new Error(`port helper exited with ${code} before it reported: ${output}`)) })
  })
  return { child, ready }
}

async function lookUpPortOwners(port, situation) {
  const startedAt = Date.now()
  const owners = await resolveCodexDesktopCdpPortOwners(port)
  const elapsed = Date.now() - startedAt
  console.log(`info Codex debugging port owner lookup, ${situation}: ${owners.length ? owners.join(', ') : 'no listener'} (${elapsed}ms of ${codexDesktopCdpCommandTimeoutMs}ms)`)
  assert.ok(elapsed < codexDesktopCdpCommandTimeoutMs, `took ${elapsed}ms, the app gives it ${codexDesktopCdpCommandTimeoutMs}ms`)
  return owners
}

checks.push(['Codex debugging port owner lookup names the real listeners inside its own limit', async () => {
  assert.deepEqual(await lookUpPortOwners(1, 'nothing listening'), [])
  const sockets = new Set()
  let endNextConnection = true
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    if (endNextConnection) {
      endNextConnection = false
      socket.end()
    }
  })
  const helpers = []
  try {
    const port = await listenOn(server, { host: '127.0.0.1', port: 0 })
    await connectUntilClosed(port)
    assert.deepEqual(await lookUpPortOwners(port, 'this process listening'), [process.pid])

    const outgoing = startPortHelper(`
      const socket = require('node:net').connect({ host: '127.0.0.1', port: ${port}, localAddress: '127.0.0.2', localPort: ${port} })
      socket.on('connect', () => console.log('connected'))
      socket.on('error', (error) => console.log('unavailable ' + error.code))
      setInterval(() => {}, 60_000)
    `)
    helpers.push(outgoing.child)
    const outgoingState = await outgoing.ready
    if (outgoingState === 'connected') {
      assert.deepEqual(await lookUpPortOwners(port, 'another process connected out from the same port number'), [process.pid])
    } else {
      console.log(`info Codex debugging port owner lookup: no connection from 127.0.0.2 on this runner (${outgoingState})`)
    }

    const listener = startPortHelper(`
      const server = require('node:net').createServer()
      server.on('error', (error) => { console.log('unavailable ' + error.code); setInterval(() => {}, 60_000) })
      server.listen({ host: '::1', port: ${port} }, () => console.log('listening'))
    `)
    helpers.push(listener.child)
    const listenerState = await listener.ready
    if (listenerState === 'listening') {
      const owners = await lookUpPortOwners(port, 'another process listening over IPv6')
      assert.deepEqual([...owners].sort((a, b) => a - b), [process.pid, listener.child.pid].sort((a, b) => a - b))
    } else {
      console.log(`info Codex debugging port owner lookup: no IPv6 loopback listener on this runner (${listenerState})`)
    }
  } finally {
    for (const child of helpers) child.kill()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(() => resolve()))
  }
}])

// What the app falls back to when the in-memory script fails, say on a machine
// whose antivirus refuses it: the script 0.2.14 ran, which compiles WinInet with
// Add-Type. Nothing on this runner refuses anything (Defender's script scanning
// is off), so this only proves the two read the same proxy. The fallback starts
// csc.exe in a cold process, the cost the main script dropped, so its time is
// printed rather than held to the 15 s limit.
checks.push(['the compiled fallback reads the system proxy exactly as the in-memory script does', async () => {
  const env = trustedEnv({ XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyReadRequest })
  const startedAt = Date.now()
  const fallback = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsSystemProxyCompiledScript)], env)).trim())
  const elapsed = Date.now() - startedAt
  const primary = JSON.parse((await runPowerShell(['-EncodedCommand', encodeWindowsPowerShellCommand(windowsSystemProxyScript)], env)).trim())
  assert.deepEqual(parseWindowsProxySnapshot(fallback.snapshot), parseWindowsProxySnapshot(primary.snapshot))
  console.log(`info system proxy reading through the compiled fallback: flags=${parseWindowsProxySnapshot(fallback.snapshot).flags} (${elapsed}ms; the app gives a call ${windowsSystemProxyCommandTimeoutMs}ms)`)
}])

// The customer recovery script's restore logic, with every registry and native
// read and write stubbed, so nothing here touches the real proxy. It ran in the
// node --test shard until a cold start there ran out its 30 seconds (#782).
// scripts/windows-acceleration-recovery.test.cjs keeps its static checks.
const recoveryPath = path.join(repo, 'scripts', 'windows-acceleration-recovery.ps1')
checks.push(['the customer recovery script keeps bypass edits and refuses conflicting or unverified proxy writes', async () => {
  const source = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. '${recoveryPath.replaceAll("'", "''")}'
$script:checks = 0
function Check([bool]$condition, [string]$name) {
  if (-not $condition) { throw ('CHECK FAILED: ' + $name) }
  $script:checks++
}
function Fails([scriptblock]$action, [string]$message) {
  $caught = $null
  try { & $action } catch { $caught = $_.Exception.Message }
  Check ($caught -ceq $message) ('expected failure ' + $message + ', actual ' + $caught)
}
function Clone-Snapshot($value) { return $value | ConvertTo-Json -Depth 12 | ConvertFrom-Json }
$applied = @'
{"flags":3,"server":"http=127.0.0.1:57448;https=127.0.0.1:57448","bypass":"<local>;localhost;127.0.0.1;[::1]","autoConfigUrl":"","registry":{"ProxyEnable":1,"ProxyServer":"http=127.0.0.1:57448;https=127.0.0.1:57448","ProxyOverride":"<local>;localhost;127.0.0.1;[::1]","AutoConfigURL":null}}
'@ | ConvertFrom-Json
$before = @'
{"flags":3,"server":"http://localhost:15236","bypass":"old-bypass","autoConfigUrl":"","registry":{"ProxyEnable":1,"ProxyServer":"http://localhost:15236","ProxyOverride":null,"AutoConfigURL":null}}
'@ | ConvertFrom-Json
$journal = [pscustomobject]@{version=1;id='aaaabbbb-cccc-4ddd-8eee-ffffffffffff';owner=[pscustomobject]@{pid=44300;startedAt='134022112340000000'};before=$before;applied=$applied}
$lease = [pscustomobject]@{version=1;id=$journal.id;owner=(Clone-Snapshot $journal.owner)}
Check ((Assert-RecoveryJournal $journal $lease) -eq 57448) 'valid journal'
Check ((Assert-RecoveryJournal $journal $null) -eq 57448) 'missing lease is recoverable'
# $applied above carries the bypass list 0.2.19 and earlier wrote; a journal this build writes is ours as well.
$journalNow = Clone-Snapshot $journal
$journalNow.applied.bypass = '${buildWindowsLoopbackProxySnapshot(57448).bypass}'
$journalNow.applied.registry.ProxyOverride = $journalNow.applied.bypass
Check ((Assert-RecoveryJournal $journalNow $lease) -eq 57448) 'journal with the bypass list this build writes'
$bad = Clone-Snapshot $journalNow
$bad.applied.registry.ProxyOverride = $applied.registry.ProxyOverride
Fails { Assert-RecoveryJournal $bad $lease } 'noncanonical-owned-snapshot'
Check (Same-State (Get-ProxyRestoreTarget $applied $journal) $before) 'unchanged proxy restores original including absent registry'
$current = Clone-Snapshot $applied
$current.registry.ProxyOverride = 'added.example.test;<local>'
$desired = Get-ProxyRestoreTarget $current $journal
Check ($desired.registry.ProxyOverride -ceq $current.registry.ProxyOverride) 'customer registry-only bypass edit retained'
Check ($desired.bypass -ceq $before.bypass) 'unmodified native bypass restores original'
Check ($desired.server -ceq $before.server) 'previous localhost proxy retained'
$current = Clone-Snapshot $applied
$current.bypass = ''
$desired = Get-ProxyRestoreTarget $current $journal
Check ($desired.bypass -ceq '') 'native empty bypass edit retained'
Check ($null -eq $desired.registry.ProxyOverride) 'unchanged registry restores absent value'
foreach ($override in @($null, '', 'new-bypass')) {
  $current = Clone-Snapshot $applied
  $current.bypass = 'native-new'
  $current.registry.ProxyOverride = $override
  $desired = Get-ProxyRestoreTarget $current $journal
  Check ($desired.bypass -ceq 'native-new' -and $desired.registry.ProxyOverride -ceq $override) 'distinct native/registry bypass edits retained'
}
foreach ($field in @('flags', 'server', 'autoConfigUrl')) {
  $current = Clone-Snapshot $applied
  if ($field -eq 'flags') { $current.flags = 7 } else { $current.$field = 'external-change' }
  Fails { Get-ProxyRestoreTarget $current $journal } 'settings-changed-beyond-bypass'
}
foreach ($field in @('ProxyEnable', 'ProxyServer', 'AutoConfigURL')) {
  $current = Clone-Snapshot $applied
  if ($field -eq 'ProxyEnable') { $current.registry.ProxyEnable = 0 } else { $current.registry.$field = 'external-change' }
  Fails { Get-ProxyRestoreTarget $current $journal } 'settings-changed-beyond-bypass'
}
$bad = Clone-Snapshot $lease
$bad.owner.startedAt = '134022112340000001'
Fails { Assert-RecoveryJournal $journal $bad } 'lease-journal-mismatch'
$bad = Clone-Snapshot $journal
$bad.applied.registry.ProxyOverride = 'tampered'
Fails { Assert-RecoveryJournal $bad $lease } 'noncanonical-owned-snapshot'
$bad = Clone-Snapshot $journal
$bad.before = Clone-Snapshot $applied
Fails { Assert-RecoveryJournal $bad $lease } 'original-proxy-still-uses-owned-port'
Check (Test-ProxyEndpoint $applied '127.0.0.1:57448') 'detect owned endpoint'
Check (-not (Test-ProxyEndpoint $before '127.0.0.1:57448')) 'previous proxy is independent'
$disabled = Clone-Snapshot $applied
$disabled.flags = 1
$disabled.registry.ProxyEnable = 0
Check (-not (Test-ProxyEndpoint $disabled '127.0.0.1:57448')) 'disabled proxy is independent'

# Stub all registry/native reads and writes. No test changes the real proxy.
function Read-State { return Clone-Snapshot $script:state }
function Write-State($value) {
  $script:writes++
  if ($script:failure -eq 'before') { $script:failure = ''; throw 'synthetic-write-denied' }
  $script:state = Clone-Snapshot $value
  if ($script:failure -eq 'after') { $script:failure = ''; throw 'synthetic-notify-failed' }
  if ($script:failure -eq 'external') { $script:failure = ''; $script:state.server = 'other.example.test:8080' }
}
$script:state = Clone-Snapshot $applied
$script:writes = 0
$script:failure = ''
Invoke-ProxyRestore $applied $before
Check ((Same-State $script:state $before) -and $script:writes -eq 1) 'confirmed restoration'
$script:state = Clone-Snapshot $before
$script:writes = 0
Fails { Invoke-ProxyRestore $applied $before } 'proxy-changed-before-write'
Check ($script:writes -eq 0) 'CAS refuses concurrent edits'
$script:state = Clone-Snapshot $applied
$script:writes = 0
$script:failure = 'before'
Fails { Invoke-ProxyRestore $applied $before } 'proxy-restore-not-confirmed'
Check ((Same-State $script:state $applied) -and $script:writes -eq 1) 'failed write leaves owned endpoint recoverable'
$script:state = Clone-Snapshot $applied
$script:writes = 0
$script:failure = 'after'
Fails { Invoke-ProxyRestore $applied $before } 'proxy-restore-not-confirmed'
Check ((Same-State $script:state $applied) -and $script:writes -eq 2) 'notification failure safely rolls back'
Invoke-ProxyRestore $applied $before
Check (Same-State $script:state $before) 'retry after rollback succeeds'
$script:state = Clone-Snapshot $applied
$script:writes = 0
$script:failure = 'external'
Fails { Invoke-ProxyRestore $applied $before } 'proxy-restore-not-confirmed'
Check ($script:state.server -ceq 'other.example.test:8080' -and $script:writes -eq 1) 'readback mismatch never overwrites a third-party change'
Write-Output ('RECOVERY_CHECKS=' + $script:checks)
`
  const output = await runPowerShell(['-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeWindowsPowerShellCommand(source)])
  assert.match(output, /RECOVERY_CHECKS=35/)
}])

// The development shadow-home launcher (T01). A developer's own shell often
// carries CODEX_HOME or XINGMANG_CODEX_HOME_OVERRIDE pointing at the everyday
// ~/.codex, and both outrank USERPROFILE, so the dev build kept writing the real
// Codex configuration. -CheckOnly prints the environment the script would start
// the dev build with and stops before creating, clearing or launching anything;
// the app's own resolvers then have to land inside the shadow folder whichever
// variable was inherited. Windows PowerShell 5.1 is the one the script's usage
// line names, and it is also the one that misreads a script saved without a BOM.
const { defaultProviderConfigRoots, resolveCodexHomeContext } = compiled('codex-home')
const shadowHomeScript = path.join(repo, 'scripts', 'dev-shadow-home.ps1')
checks.push(['the dev shadow-home launcher points every Codex folder at the shadow folder', async () => {
  // The long-name form: the runner's TEMP is an 8.3 short path, which .NET expands.
  const root = fs.realpathSync.native(scratch)
  const shadow = path.join(root, 'shadow home')
  const expected = path.join(shadow, '.codex')
  const inheritedCodexHome = path.join(root, 'everyday home', '.codex')
  const inheritedOverride = path.join(root, 'everyday override', '.codex')
  const codexVariables = new Set(['CODEX_HOME', 'XINGMANG_CODEX_HOME_OVERRIDE'])
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !codexVariables.has(name.toUpperCase())))
  const cases = [
    ['nothing inherited', {}],
    ['CODEX_HOME inherited', { CODEX_HOME: inheritedCodexHome }],
    ['the development override inherited', { XINGMANG_CODEX_HOME_OVERRIDE: inheritedOverride }],
    ['both inherited', { CODEX_HOME: inheritedCodexHome, XINGMANG_CODEX_HOME_OVERRIDE: inheritedOverride }],
  ]
  for (const [label, inherited] of cases) {
    const output = await runPowerShell(['-ExecutionPolicy', 'Bypass', '-File', shadowHomeScript, '-Shadow', shadow, '-CheckOnly'], { ...base, ...inherited })
    const launched = JSON.parse(output.trim())
    const env = { ...base, ...inherited, ...launched }
    assert.equal(launched.USERPROFILE, shadow, label)
    const context = resolveCodexHomeContext({ isPackaged: false, env, userHome: launched.USERPROFILE })
    assert.equal(context.codexHome, expected, label)
    assert.equal(context.codexEnv.CODEX_HOME, expected, label)
    assert.equal(defaultProviderConfigRoots(launched.USERPROFILE, env).codexHome, expected, label)
  }
  // A relative -Shadow comes from the PowerShell location, not the process
  // folder: the app refuses to start on a relative development override.
  const relative = await runPowerShell(['-ExecutionPolicy', 'Bypass', '-Command',
    `Set-Location -LiteralPath '${root.replaceAll("'", "''")}'; & '${shadowHomeScript.replaceAll("'", "''")}' -Shadow 'shadow home' -CheckOnly`], base)
  assert.equal(JSON.parse(relative.trim()).XINGMANG_CODEX_HOME_OVERRIDE, expected)
  assert.equal(fs.existsSync(shadow), false, '-CheckOnly must not create the shadow folder')
}])

// The same probes with autoloading switched off right after their imports, so
// a forgotten module is named instead of costing the whole scan. Printed only.
// The two ACL probes are left out: they call Microsoft.PowerShell.Security\Get-Acl
// module-qualified, which loads that module by name and is fast, but is refused
// outright once autoloading is 'None', so they would only ever warn here.
const trustedProbeScripts = [
  ['check page Codex desktop', buildDiagnosticsCodexDesktopProbeScript(), {}],
  ['external client inventory', windowsExternalClientInventoryScript(), {}],
  ['external client inventory before opening WorkBuddy', windowsExternalClientInventoryScript([], 'workbuddy'), {}],
  ['uninstall desktop account', uninstallAccountProbeScript, {}],
  ['Claude desktop manifest', buildClaudeDesktopManifestInspectionScript(manifestPath, '1.0.0.0', 'x64'), {}],
  ['Claude desktop policy', claudeDesktopPolicyReadScript, {}],
  ['Claude desktop package inspection', buildClaudeDesktopPackageInspectionScript(claudePackagePath), {}],
  ['proxy settings', buildReadProxyScopesScript(), {}],
  ['system proxy owner lookup', windowsSystemProxyScript, { XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyRequest }],
  ['system proxy reading', windowsSystemProxyScript, { XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyReadRequest }],
  ['system proxy reading, compiled fallback', windowsSystemProxyCompiledScript, { XINGMANG_SYSTEM_PROXY_REQUEST: systemProxyReadRequest }],
  ['pending restart', windowsRestartStatusScript, {}],
  ['App Installer package', appInstallerQueryScript, {}],
  ['Node.js installer signature', nodeInstallerSignatureScript, { XINGMANG_NODE_MSI_PATH: process.execPath }],
  ['native CLI signature', nativeCliSignatureScript, { XINGMANG_NATIVE_CLI: process.execPath }],
]

async function reportTrustedProbesWithoutAutoloading() {
  for (const [name, script, extra] of trustedProbeScripts) {
    // Every import: the proxy reader imports once in its ConstrainedLanguage branch and once after it.
    const silenced = script.replace(/(Import-Module [^\n;]*)/g, "$1; $PSModuleAutoLoadingPreference = 'None'")
    const startedAt = Date.now()
    const { error, stderr } = await runPowerShellCollecting(silenced, trustedEnv(extra))
    const missing = [...new Set([...String(stderr).matchAll(/(?:The term '|无法将“)([A-Za-z]+-[A-Za-z]+)/g)].map((match) => match[1]))]
    const notFound = /CommandNotFoundException/.test(String(stderr))
    const outcome = missing.length
      ? `missing ${missing.join(', ')}`
      : notFound ? 'a command was not found (see stderr)'
        : error ? `failed: ${String(error.message).split('\n')[0]}` : 'no missing command'
    console.log(`${missing.length || notFound ? '::warning::' : 'info '}${name} probe with autoloading off: ${outcome} (${Date.now() - startedAt}ms)`)
  }
}

// The shipped functions, in the environment the app gives them. Under
// trustedCommandEnvironment() command autoloading used to cost about 22 s per
// process on this runner (#714): the Codex merged probe took 23~29 s of its
// 24 s budget, so a scan on a slow machine reported Codex desktop as
// unreadable. It is a real check at its shipped limit; store availability only
// prints its timing.
checks.push(['Codex merged probe answers inside its own limit under the trusted environment', async () => {
  const startedAt = Date.now()
  const output = await runPowerShell(['-Command', buildCodexDesktopCombinedProbeScript()], trustedCommandEnvironment())
  const elapsed = Date.now() - startedAt
  const parsed = JSON.parse(output.trim())
  console.log(`info Codex merged probe under the trusted environment: package=${parsed.package?.packages?.length ? 'yes' : 'none'}, startAppsError=${parsed.startAppsError ?? 'none'}, processesError=${parsed.processesError ?? 'none'}, packageError=${parsed.packageError ?? 'none'} (${elapsed}ms)`)
  assert.ok(elapsed < codexDesktopCombinedProbeTimeoutMs, `took ${elapsed}ms, the app gives it ${codexDesktopCombinedProbeTimeoutMs}ms`)
}])

// With autoloading switched off after the imports, any cmdlet whose module the
// script forgot to import fails by name instead of silently costing 22 s. Only
// printed: it names the culprit if the check above ever goes red again.
async function reportUnimportedCommands() {
  const script = buildCodexDesktopCombinedProbeScript().replace(
    /^(Import-Module .*)$/m,
    "$1\n$PSModuleAutoLoadingPreference = 'None'",
  )
  const startedAt = Date.now()
  try {
    const output = await runPowerShell(['-Command', script], trustedCommandEnvironment())
    const parsed = JSON.parse(output.trim())
    const errors = [parsed.startAppsError, parsed.processesError, parsed.packageError].filter(Boolean)
    console.log(`info Codex merged probe with autoloading off (modules ${codexDesktopCombinedProbeModules.join(', ')}): ${errors.length ? errors.join(' | ') : 'no missing command'} (${Date.now() - startedAt}ms)`)
  } catch (error) {
    console.log(`::warning::Codex merged probe with autoloading off failed after ${Date.now() - startedAt}ms: ${String(error?.message ?? error).split('\n')[0]}`)
  }
}

// The in-memory WinInet declaration is the kind of script an antivirus may
// refuse, and the app falls back when one does, but this runner cannot show it:
// GitHub's Windows images switch Defender's scanning off. Printed only, so the
// log says so outright rather than every check here passing as if it had been
// scanned.
async function reportDefenderOnThisRunner() {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $status = Get-MpComputerStatus
  $preference = Get-MpPreference
  [ordered]@{
    mode = [string]$status.AMRunningMode
    antivirus = $status.AntivirusEnabled
    realTime = $status.RealTimeProtectionEnabled
    behaviour = $status.BehaviorMonitorEnabled
    scriptScanning = -not $preference.DisableScriptScanning
    excludedPaths = @($preference.ExclusionPath | Where-Object { $_ }).Count
    detections = @(Get-MpThreatDetection -ErrorAction SilentlyContinue).Count
  } | ConvertTo-Json -Compress
} catch { @{ unavailable = $_.Exception.GetType().Name } | ConvertTo-Json -Compress }
`
  try { console.log(`info Defender on this runner: ${(await runEncoded(script)).trim()}`) }
  catch (error) { console.log(`info Defender on this runner: not readable (${String(error?.message ?? error).split('\n')[0]})`) }
}

async function reportTrustedEnvironmentTimings() {
  const availabilityStartedAt = Date.now()
  const available = await inspectWindowsStoreAvailability({ timeoutMs: probeBudgetMs })
  console.log(`info inspectWindowsStoreAvailability under the trusted environment: ${available} (${Date.now() - availabilityStartedAt}ms)`)
  await reportUnimportedCommands()
}

const failures = []
for (const [name, check] of checks) {
  const startedAt = Date.now()
  try {
    await check()
    console.log(`ok   ${name} (${Date.now() - startedAt}ms)`)
  } catch (error) {
    failures.push(name)
    console.error(`FAIL ${name} (${Date.now() - startedAt}ms)\n${error?.stack ?? error}`)
  }
}
await reportTrustedEnvironmentTimings()
await reportCodexSingleProbesWithoutAutoloading()
await reportTrustedProbesWithoutAutoloading()
await reportDefenderOnThisRunner()
fs.rmSync(scratch, { recursive: true, force: true })
if (failures.length) {
  console.error(`${failures.length} of ${checks.length} PowerShell probe checks failed`)
  process.exit(1)
}
console.log(`PASS: ${checks.length} PowerShell probe checks`)
