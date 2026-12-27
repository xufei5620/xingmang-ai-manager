// 临时：核 C:\ProgramData\XingMangAI 是谁留的、为什么软件重开以后不认，核完就删。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const require = createRequire(import.meta.url)
const compiled = (name) => require(path.join(path.dirname(self), '..', 'dist-electron', `${name}.js`))
const { ensureManagedNpmLayout, createManagedNpmCache } = compiled('managed-cli')
const { managedProductRoot } = compiled('managed-cli-paths')
const { ensureTrustedDirectory } = compiled('trusted-temp')
const { inspectWindowsDirectoryTreeAcl, resolveWindowsMachinePaths } = compiled('windows-machine-paths')
const product = managedProductRoot()
const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const names = { 'S-1-5-18': 'SYSTEM', 'S-1-5-32-544': '管理员组', 'S-1-5-32-545': 'Users', 'S-1-3-0': '创建者' }
const nameOf = (sid) => names[sid] ?? (String(sid).startsWith('S-1-5-21-') ? '某个用户账号' : sid)

function describeTree() {
  if (!fs.existsSync(product)) return '没有这个文件夹'
  const { entries } = inspectWindowsDirectoryTreeAcl(product, resolveWindowsMachinePaths())
  return entries.map((entry) => `归 ${nameOf(entry.ownerSid)}，能写的 ${[...new Set([entry.allowWriteSids].flat().map(nameOf))].join('、')}`).join('\n    ')
}

const [mode, argument] = process.argv.slice(2)
if (mode === 'install') {
  const layout = await ensureManagedNpmLayout()
  const cache = await createManagedNpmCache(layout)
  fs.mkdirSync(path.join(cache, 'package'))
  fs.writeFileSync(path.join(cache, 'package', 'half.js'), '//')
  const harness = path.join(product, 'Cli', 'harness', 'dsh')
  await ensureTrustedDirectory(harness)
  const stage = fs.mkdtempSync(path.join(harness, 'install-'))
  fs.writeFileSync(path.join(stage, 'half.js'), '//')
  console.log('ok')
} else if (mode === 'again') {
  await ensureManagedNpmLayout().then(() => console.log('重开后能继续装'), (error) => console.log(`重开后被拦：${error.message}`))
} else {
  const ps = (script) => execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 120_000 }).trim()
  console.log('UAC 开关 EnableLUA =', ps("(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System').EnableLUA"))
  console.log('新文件默认归谁 =', nameOf(ps('[Security.Principal.WindowsIdentity]::GetCurrent().Owner.Value')))
  console.log('一开始：', describeTree())

  // 同一段脚本里把“新文件默认归谁”换成管理员组，再开子进程，模拟平常右键「以管理员身份运行」。
  const asAdministrators = `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Security.Principal;
public static class Own { [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
[DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
[DllImport("advapi32.dll", SetLastError=true)] static extern bool SetTokenInformation(IntPtr t, int c, ref IntPtr i, int l);
public static void Set(){ IntPtr t; if(!OpenProcessToken(GetCurrentProcess(), 0x88, out t)) throw new System.ComponentModel.Win32Exception();
byte[] b = new byte[32]; new SecurityIdentifier("S-1-5-32-544").GetBinaryForm(b,0); IntPtr s = Marshal.AllocHGlobal(32); Marshal.Copy(b,0,s,32);
if(!SetTokenInformation(t, 4, ref s, IntPtr.Size)) throw new System.ComponentModel.Win32Exception(); } }
'@
[Own]::Set()
& $env:PROBE_NODE $env:PROBE_SELF $env:PROBE_MODE`
  function child(step, administrators) {
    const env = { ...process.env, PROBE_NODE: process.execPath, PROBE_SELF: self, PROBE_MODE: step }
    return administrators ? spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', asAdministrators], { env }) : spawn(process.execPath, [self, step], { env })
  }
  function finish(process_) {
    return new Promise((resolve) => {
      let text = ''
      process_.stdout.on('data', (data) => { text += data })
      process_.stderr.on('data', (data) => { text += data })
      process_.on('close', () => resolve(text.trim()))
    })
  }
  const clean = () => fs.rmSync(product, { recursive: true, force: true })
  for (const administrators of [false, true]) {
    const who = administrators ? '新文件默认归管理员组' : '这台机器原样'
    clean()
    const startedAt = Date.now()
    console.log(`\n【${who}】头一次装：`, await finish(child('install', administrators)))
    const took = Date.now() - startedAt
    console.log(`  用了 ${took} 毫秒，留下：\n   `, describeTree())
    console.log(' ', await finish(child('again', administrators)))
    for (const share of [0.3, 0.5, 0.7, 0.9]) {
      clean()
      const running = child('install', administrators)
      const done = finish(running)
      await new Promise((resolve) => setTimeout(resolve, took * share))
      try { execFileSync('taskkill.exe', ['/PID', String(running.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* 已经自己结束了 */ }
      await done
      console.log(`  装到 ${Math.round(share * 100)}% 强行结束 →`, await finish(child('again', administrators)))
    }
  }
  clean()
}
