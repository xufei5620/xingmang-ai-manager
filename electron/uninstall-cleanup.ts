import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { App } from 'electron'
import { accelerationProxyJournalPath } from './acceleration-development-host'
import { readDirectoryEntriesSync } from './bounded-directory'
import { isActiveProviderId, providerIds, type ProviderId } from './catalog'
import { defaultProviderConfigRoots, type ProviderConfigRoots } from './codex-home'
import { inspectManagedCliHookParts, providerConfigPaths, removeManagedCliHooks } from './config-files'
import { trustedCommandEnvironment } from './command-runner'
import { windowsAppUserModelId } from './login-launch'
import { isMailRecordId } from './mail/mail-records'
import { MAX_REPORT_BYTES } from './mail/mail-store'
import { removeWindowsLoginItem } from './platform/system-service'
import { createWindowsSystemProxy } from './platform/windows-system-proxy'
import { accountRealms, requireRealmUserId } from './realm-account'
import { configureRelocatedFolderAccess } from './relocated-folders'
import { rememberRemovedCliHooks, type RemovedCliHooks } from './removed-cli-hooks'
import { assertNoReparseComponents, readSafeUtf8File, removeSafeDataFile } from './safe-local-data'
import { uninstallClearLoginArgument } from './uninstall-cleanup-entry'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { resolveWindowsPowerShellExecutable } from './windows-elevation'
import { resolveWindowsMachinePaths } from './windows-machine-paths'
import { removeInstalledXingmangAiSkillLogin } from './xingmang-ai-skill'

const execFileAsync = promisify(execFile)

// 卸载程序拉起这一支时，桌面进程和加速辅助进程都已经被它强行结束，辅助进程
// 来不及把系统代理改回去；系统代理还指着本机一个已经没人监听的端口，整台电脑
// 上不了网，而「下次启动本程序再恢复」那条路，软件卸掉以后就不存在了。

// 退出码按位记。勾选清除登录记录时还会提示清理失败，从不因此中止卸载：还原不了的代理、
// 删不掉的开机项，都不值得让用户卡在一个卸不掉的软件上。
export const uninstallCleanupExitCodes = {
  proxyNotRestored: 1,
  loginItemRemains: 2,
  timedOut: 4,
  unsupported: 8,
  // 登录记录或手机遥控记录有没删掉的。
  loginRecordsRemain: 16,
  // 跑卸载的不是桌面上登录着的那个人，什么都没动（#498）。
  otherAccount: 32,
  // 有哪家工具配置里的提醒设置（钩子、状态行）没收回来。
  cliHooksRemain: 64,
} as const

// 只有勾选清除的新卸载器要求分类回执。普通退出码（包括 0、1）也可能是程序提前退出，
// 不能说明清理走到了最后。直接调用和旧卸载器仍用原来的退出码。
const recordStatusArgument = 'xingmang-record-status-v1'
const recordStatusComplete = 65536
const recordStatusBits = {
  '星芒账号和密码': 128,
  '手机遥控记录': 256,
  '开票登录记录': 512,
  '邮件汇报': 1024,
  '内置画图技能': 2048,
  'DeepSeek 账号记录': 4096,
  '未核实电脑账号': 8192,
} as const
type RecordCategory = keyof typeof recordStatusBits

export interface UninstallRecordFailure {
  remaining: readonly RecordCategory[]
}

// 单次 PowerShell 放宽到 90 秒：卸载时 PowerShell 往往是冷启动。以前每条命令还要
// 先现编 WinInet 互操作代码，在 CI runner 上实测超过辅助进程用的 15 秒，45 秒也被
// 撞穿过（同一份清理有一次整段 55 秒通过，另一次第一条命令就超过 45 秒）；现在只有
// 内存里声明失败（比如被杀毒软件拦下）才退回去现编（见 platform/windows-system-proxy.ts），
// 上限照旧留着。慢机器上这里超时的代价是整台电脑断网，比卸载界面多停一会儿重得多。
const proxyCommandTimeoutMs = 90_000
// 还原最多是：等系统代理锁 12 秒，再加三次 PowerShell（内存声明失败、退回现编时
// 前面多一次，被拦的那次通常几秒内就结束）。正常一分钟以内；这个上限只防卸载界面
// 一直停在「正在清理」。
const defaultTimeoutMs = 300_000

// 没有记录就说明这台电脑上本程序从没接管过系统代理（或者已经还原干净），
// 不必再起 PowerShell 去拿锁。lstat 不跟随链接：记录位置被换成链接时照样交给
// 恢复代码，由它按 I8 拒绝并报出来，而不是在这里当成「没有记录」悄悄跳过。
export function hasProxyRecoveryRecords(journalPath: string): boolean {
  return [journalPath, `${journalPath}.lock`].some((file) => {
    try {
      fs.lstatSync(file)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code !== 'ENOENT'
    }
  })
}

// 卸载页「同时清除登录记录」清掉的是能让下一个用这台电脑的人重装后
// 直接进到这个账号的东西——当前登录态、本机保存的账号、记住的密码（两个站点
// 各一份）。本机 Key 缓存和 CLI 配置里的 Key 不在其内：退出登录也保留本机 Key，
// 这里跟它一致。名字与 main.ts、realm-account-vault-file.ts、realm-data-roots.ts
// 里的写法一一对应，uninstall-cleanup.test.ts 钉住。
const loginRecordFileNames = ['account-session.dat', 'saved-accounts.dat', 'realm-accounts-v2.dat', 'account-credentials.dat']
// 账号库读不出来时恢复代码留下的副本，里面同样是加密的登录态。
const unreadableVaultBackupPattern = /^realm-accounts-v2\.dat\.unreadable-[\w.-]+\.bak$/

export function loginRecordFiles(dataDirectory: string, entries: readonly string[]): string[] {
  return [
    ...loginRecordFileNames.map((name) => path.join(dataDirectory, name)),
    ...entries.filter((name) => unreadableVaultBackupPattern.test(name)).map((name) => path.join(dataDirectory, name)),
    path.join(dataDirectory, 'realms', 'api-account', 'account-credentials.dat'),
  ]
}

// Goes through removeSafeDataFile (I8): the uninstaller runs elevated, so a
// data directory or file swapped for a link must be refused, never followed.
// Every file is attempted even after one fails, so one refusal does not leave
// the rest of the login behind.
export async function clearLoginRecords(dataDirectory: string, report?: (line: string) => void): Promise<boolean> {
  let entries: string[] = []
  let cleared = true
  try {
    assertNoReparseComponents(dataDirectory, '登录记录')
    entries = readDirectoryEntriesSync(dataDirectory, 10_000, '登录记录').map((entry) => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return true
    // Without a listing only the fixed names are tried; the backups stay.
    cleared = false
    try { report?.('login records: 无法核对登录记录备份') } catch { /* Reporting must not change the result. */ }
  }
  for (const file of loginRecordFiles(dataDirectory, entries)) {
    try {
      await removeSafeDataFile(file, '登录记录')
    } catch (error) {
      cleared = false
      try { report?.(`login records: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  return cleared
}

// 卸载时整个删掉的一个目录：report 是报告行的前缀（只给排查的人看），label 进错误里的
// 中文，maxDepth 以内才往下删——再深就不是我们写的东西。
interface OwnedTree {
  report: string
  label: string
  maxDepth: number
}

function reportTreeFailure(tree: OwnedTree, report: ((line: string) => void) | undefined, error: unknown): void {
  try { report?.(`${tree.report}: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
}

// Nothing here is followed: a link or junction anywhere in the tree, or a file
// that has another hard link, is refused and left in place (I8) while the rest
// is still removed. The elevated uninstaller must never delete through a
// redirect into files that are not ours.
async function removeOwnedTree(directory: string, depth: number, tree: OwnedTree, report?: (line: string) => void): Promise<boolean> {
  let stats: fs.Stats
  try {
    stats = fs.lstatSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return true
    reportTreeFailure(tree, report, error)
    return false
  }
  try {
    assertNoReparseComponents(directory, tree.label)
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${tree.label}必须是普通目录`)
    if (depth > tree.maxDepth) throw new Error(`${tree.label}目录层级超出预期`)
  } catch (error) {
    reportTreeFailure(tree, report, error)
    return false
  }
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    reportTreeFailure(tree, report, error)
    return false
  }
  let cleared = true
  for (const entry of entries) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!await removeOwnedTree(child, depth + 1, tree, report)) cleared = false
      continue
    }
    try {
      // Refuses links (not a regular file) and hard-linked files alike.
      await removeSafeDataFile(child, tree.label)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        cleared = false
        reportTreeFailure(tree, report, error)
      }
    }
  }
  if (!cleared) return false
  try {
    fs.rmdirSync(directory)
    return true
  } catch (error) {
    reportTreeFailure(tree, report, error)
    return false
  }
}

// 手机遥控目录（bootstrap/codex-remote.ts）：飞书 App Secret、微信机器人令牌（safeStorage 加密）、
// 绑定的手机账号与工作文件夹（settings.json），以及手机发来暂存的图片（images/）。勾选清除登录记录时
// 一并删掉，避免下一个用这台电脑的人重装后直接沿用机器人凭据和配对身份。
export const codexRemoteDirectoryName = 'codex-remote'
const codexRemoteTree: OwnedTree = { report: 'codex remote', label: '手机遥控记录', maxDepth: 2 }

// 新界面的手机遥控另有一份：绑的是哪个账号、哪个人，在手机上开过哪些对话（ui-domains/remote-control.ts）。
export const remoteControlDirectoryName = 'remote-control'
const remoteControlTree: OwnedTree = { report: 'remote control', label: '手机遥控记录', maxDepth: 1 }

export async function clearCodexRemoteRecords(dataDirectory: string, report?: (line: string) => void): Promise<boolean> {
  const codex = await removeOwnedTree(path.join(dataDirectory, codexRemoteDirectoryName), 0, codexRemoteTree, report)
  const current = await removeOwnedTree(path.join(dataDirectory, remoteControlDirectoryName), 0, remoteControlTree, report)
  return codex && current
}

// Only these opaque per-account partitions belong to the invoice portal. Never
// walk other partitions: they include user-created works with their own data.
const invoiceTree = { report: 'invoice portal', label: '开票登录记录', maxDepth: 12 } as const

interface UninstallProfile {
  home: string
  sessionData: string
  clearInvoiceSession?(partition: string): Promise<void>
}

// Windows 在 Chromium 启动前清理。Mac 在应用内卸载，已打开的开票分区还可能把登录状态写回。
function runningMacProfile(dataDirectory: string): UninstallProfile | undefined {
  if (process.platform !== 'darwin' || !process.versions.electron) return undefined
  const { app, session } = require('electron') as typeof import('electron')
  if (!app.isPackaged || app.getPath('userData') !== dataDirectory) return undefined
  return {
    home: os.homedir(),
    sessionData: app.getPath('sessionData'),
    async clearInvoiceSession(partition) {
      const target = session.fromPartition(partition)
      await Promise.all([target.clearStorageData(), target.clearCache()])
    },
  }
}

/**
 * 编号当文件名谁都能起，内容才说明是星芒存的汇报：mail-store.ts 只写系统加密后的 base64 正文，
 * 加密正文以 v 加两位数字开头（Chromium 的 OSCrypt）。对不上的是客户自己放的文件，不动。
 */
async function isMailReportFile(file: string, label: string): Promise<boolean> {
  const content = await readSafeUtf8File(file, label, MAX_REPORT_BYTES)
  return content !== null && /^[A-Za-z0-9+/]+={0,2}$/.test(content) && /^v\d\d$/.test(Buffer.from(content.slice(0, 4), 'base64').toString('latin1'))
}

async function clearAccountArchives(
  dataDirectory: string,
  profile: UninstallProfile | undefined,
  remaining: Set<RecordCategory>,
  report?: (line: string) => void,
): Promise<void> {
  function failed(label: RecordCategory): void {
    remaining.add(label)
    try { report?.(`login records: ${label}未全部清除`) } catch { /* Do not disclose file names or account identifiers. */ }
  }
  function entries(directory: string, label: RecordCategory): string[] {
    try {
      assertNoReparseComponents(directory, label)
      return readDirectoryEntriesSync(directory, 10_000, label).map((entry) => entry.name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed(label)
      return []
    }
  }
  async function remove(file: string, label: RecordCategory): Promise<void> {
    try { await removeSafeDataFile(file, label) } catch { failed(label) }
  }

  // mail-store.ts and harness-account-store.ts own specific files, not a
  // general purpose subtree. Keep unrelated files and unknown versions.
  for (const realm of Object.keys(accountRealms)) {
    for (const kind of ['mail-digest', 'harness-accounts']) {
      const base = path.join(dataDirectory, kind, 'v1', realm)
      const label = kind === 'mail-digest' ? '邮件汇报' : 'DeepSeek 账号记录'
      for (const owner of entries(base, label)) {
        if (!owner.startsWith('user-')) continue
        try { requireRealmUserId(owner.slice(5)) } catch { continue }
        const directory = path.join(base, owner)
        if (kind === 'harness-accounts') {
          await remove(path.join(directory, 'account.dat'), label)
          continue
        }
        for (const name of entries(directory, label)) {
          if (/^(?:profile|reminders|reminder-inbox|history(?:-recovery(?:-[2-7])?)?)\.dat$/.test(name)) {
            await remove(path.join(directory, name), label)
          }
        }
        const reports = path.join(directory, 'reports')
        for (const name of entries(reports, label)) {
          if (!name.endsWith('.dat') || !isMailRecordId(name.slice(0, -4))) continue
          const file = path.join(reports, name)
          try {
            if (await isMailReportFile(file, label)) await remove(file, label)
          } catch { failed(label) }
        }
      }
    }
  }
  const partitions = path.join(profile?.sessionData ?? dataDirectory, 'Partitions')
  for (const name of entries(partitions, invoiceTree.label)) {
    if (!/^xingmang-invoice-[a-f0-9]{32}$/.test(name)) continue
    const directory = path.join(partitions, name)
    try {
      assertNoReparseComponents(directory, invoiceTree.label)
      await profile?.clearInvoiceSession?.(`persist:${name}`)
    } catch { failed(invoiceTree.label) }
    if (!await removeOwnedTree(directory, 0, invoiceTree)) failed(invoiceTree.label)
  }
  if (profile) {
    try { await removeInstalledXingmangAiSkillLogin(profile.home) } catch { failed('内置画图技能') }
  }
}

// 各类凭据分别清理，一种失败仍尝试其余的。历史工程、聊天、剪辑和旧版 Local Storage 不动。
export async function clearLoginAndRemoteRecords(
  dataDirectory: string,
  report?: (line: string) => void,
  profile: UninstallProfile | 'unverified' | undefined = runningMacProfile(dataDirectory),
): Promise<true | UninstallRecordFailure> {
  const remaining = new Set<RecordCategory>()
  if (!await clearLoginRecords(dataDirectory, report)) remaining.add('星芒账号和密码')
  if (!await clearCodexRemoteRecords(dataDirectory, report)) remaining.add('手机遥控记录')
  if (profile === 'unverified') {
    remaining.add('未核实电脑账号')
    try { report?.('login records: 无法确认电脑账号，已保留开票登录、邮件汇报、内置画图技能和 DeepSeek 账号记录') } catch { /* Reporting must not change the result. */ }
  } else {
    await clearAccountArchives(dataDirectory, profile, remaining, report)
  }
  return remaining.size === 0 ? true : { remaining: [...remaining] }
}

// 自动更新的缓存目录：Windows 上每次安装（自动更新也算）安装程序都把自己整份拷进来一份
// （installer.exe，下次增量更新拿它当底），应用内更新把下好的新版放在 pending 里；Mac 上
// 是下好的新版和留作增量底的 update.zip。每份都是整个安装包那么大，软件卸掉以后再没有
// 程序去删。不看勾选框：这里只有星芒自己的安装包，没有工具、Key 和客户的数据。
//
// 名字是 electron-builder 按 package.json 的 name 算的（app-builder-lib 的
// updaterCacheDirName：转小写再加 -updater），写进 app-update.yml；位置照 electron-updater
// 的 getAppCacheDir。uninstall-cleanup.test.ts 钉住名字和 package.json 对得上。
export const updaterCacheDirectoryName = 'xingmang-ai-manager-updater'

// 里面只有 pending 一层，多留一层余地。
const updaterCacheTree: OwnedTree = { report: 'update cache', label: '更新安装包', maxDepth: 2 }

// 系统登记的这个账号的用户目录：os.userInfo 走 GetUserProfileDirectory，读的是只有管理员
// 改得了的 ProfileList；os.homedir 先读 USERPROFILE，那是普通权限就能改的环境变量。
function registeredProfileDirectory(): string | null {
  try {
    return os.userInfo().homedir
  } catch {
    return null
  }
}

export function resolveUpdaterCacheDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string | null = platform === 'win32' ? registeredProfileDirectory() : os.homedir(),
): string | null {
  if (platform === 'win32') {
    if (!home || !/^[A-Za-z]:[\\/]/.test(home)) return null
    const localAppData = path.win32.join(home, 'AppData', 'Local')
    // electron-updater 按 LOCALAPPDATA 放。它和系统登记的用户目录对不上（搬过家，或者被普通
    // 权限的程序改过）就不删：卸载这一支带着管理员身份，跟不读 CODEX_HOME 一个道理，不能由
    // 环境变量决定去哪里删东西。没删的只占地方。
    const fromEnvironment = env.LOCALAPPDATA
    if (fromEnvironment && path.win32.resolve(fromEnvironment).toLowerCase() !== localAppData.toLowerCase()) return null
    return path.win32.join(localAppData, updaterCacheDirectoryName)
  }
  if (platform === 'darwin') {
    return home && path.posix.isAbsolute(home) ? path.posix.join(home, 'Library', 'Caches', updaterCacheDirectoryName) : null
  }
  return null
}

// 删法和聊天记录一样一级一级来，碰到链接、目录联接和多链接文件就留在原地（I8）。
export async function clearUpdaterCache(directory: string | null, report?: (line: string) => void): Promise<boolean> {
  if (directory === null) {
    try { report?.('update cache: location unknown; left in place') } catch { /* Reporting must not change the result. */ }
    return false
  }
  return removeOwnedTree(directory, 0, updaterCacheTree, report)
}

// 卸载程序是整机安装的，一定带着管理员身份跑。普通账号卸载时要输别的管理员的
// 密码，这时卸载程序连同它拉起的这一支都以那个管理员的身份运行：注册表里的当前
// 用户、userData 全是那个管理员的，而不是坐在电脑前的这个人的（#498）。
//
// 这种情况下什么都不清，别人的数据原样不动，跟 0.2.9 完全不清代理时一样。
// 分不清的时候（问不出来、会话里没有桌面、有两个桌面主人）不碰新增的账号存档和画图技能。
// 原有清理仍继续，特别是代理还原不能一起跳过：
// 代理还原本来就只在代理仍是加速写进去的那一份时才动，别的账号从没开过加速
// 就不会有恢复记录，清不到别人的东西；而把真正卸载的这个人的代理留在失效端口上，
// 是整台电脑断网。
export type UninstallAccountMatch = 'same' | 'other' | 'unknown'

// The desktop user is the owner of explorer.exe in this process's session.
// Over-the-shoulder UAC runs the uninstaller as the approving administrator
// but in the signed-in user's session, so the two SIDs differ exactly then.
// Only SIDs are compared: account names are localized and can be renamed.
// CimCmdlets is imported by name: under trustedCommandEnvironment() an
// autoloaded Get-CimInstance costs the whole System32 module scan (see
// buildPowerShellModuleImportStatement), and the uninstaller waits for it.
export const uninstallAccountProbeModules = ['CimCmdlets'] as const

export const uninstallAccountProbeScript = [
  buildPowerShellModuleImportStatement(uninstallAccountProbeModules),
  "$ErrorActionPreference='Stop'",
  '$session=[Diagnostics.Process]::GetCurrentProcess().SessionId',
  "'process=' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "Get-CimInstance -ClassName Win32_Process | Where-Object { $_.Name -eq 'explorer.exe' -and $_.SessionId -eq $session } | ForEach-Object { $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid; if ($owner.ReturnValue -eq 0 -and $owner.Sid) { 'desktop=' + $owner.Sid } }",
].join('; ')

// S-1-5-21-… for local and domain accounts, S-1-12-1-… for work or school ones.
const accountSidPattern = /^S-1-\d+(?:-\d+)+$/i

export function parseUninstallAccountProbe(output: string): UninstallAccountMatch {
  let processSid: string | null = null
  const desktopSids = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^(process|desktop)=(.+)$/.exec(line.trim())
    if (!match || !accountSidPattern.test(match[2])) continue
    const sid = match[2].toUpperCase()
    if (match[1] === 'process') {
      if (processSid !== null && processSid !== sid) return 'unknown'
      processSid = sid
    } else {
      desktopSids.add(sid)
    }
  }
  if (processSid === null || desktopSids.size !== 1) return 'unknown'
  return desktopSids.has(processSid) ? 'same' : 'other'
}

export async function inspectUninstallAccount(
  platform: NodeJS.Platform = process.platform,
  report?: (line: string) => void,
): Promise<UninstallAccountMatch> {
  if (platform !== 'win32') return 'unknown'
  try {
    // Same fixed resolver and scrubbed environment as every elevated probe
    // (I2, I14): this process holds an administrator token.
    const machinePaths = resolveWindowsMachinePaths()
    const { stdout } = await execFileAsync(
      resolveWindowsPowerShellExecutable({ env: process.env, machinePaths }),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', uninstallAccountProbeScript],
      {
        env: trustedCommandEnvironment(process.env, machinePaths),
        windowsHide: true,
        timeout: proxyCommandTimeoutMs,
        maxBuffer: 64 * 1024,
      },
    )
    return parseUninstallAccountProbe(stdout)
  } catch (error) {
    try { report?.(`account: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    return 'unknown'
  }
}

// 本软件写进四家工具配置的钩子、状态行指向安装目录里的脚本，软件卸掉以后每一轮都在
// 终端里报一行错。卸载时只收回这几行（认脚本文件名，用户自己写的不动）；Key 和其余
// 设置留着，卸了星芒工具照样能用——跟退出登录保留本机 Key 一个口径，不看勾选框。
//
// Codex 的位置刻意不读 CODEX_HOME：这一支带着管理员身份，而那个环境变量是普通权限
// 就能改的，不该由它决定这里去改哪个目录下的文件。设了 CODEX_HOME 的人很少，他们的
// Codex 提醒设置留着，首页下次会提示「立即修复」（如果重装回来）。
export function uninstallProviderConfigRoots(userHome = os.homedir()): ProviderConfigRoots {
  return defaultProviderConfigRoots(userHome, {})
}

export function removeCliHooksFromConfigs(
  roots: ProviderConfigRoots = uninstallProviderConfigRoots(),
  report?: (line: string) => void,
  remove: (provider: ProviderId, roots: ProviderConfigRoots) => unknown = removeManagedCliHooks,
  // 给了就把这次真收回的几家记进来（重装后开机补回，removed-cli-hooks.ts）；缺省 = 不记（旧行为）。
  taken?: RemovedCliHooks[],
): boolean {
  let removed = true
  // 一家失败不耽误下一家。写入走两阶段提交与 I8 的路径检查：卸载程序带着管理员身份，
  // 配置目录被换成链接时照样拒绝，而不是跟着改到别处去。
  for (const provider of providerIds) {
    // 收回之前先看清这家有哪几样，重装回来只补这几样。下线的工具不补，也就不记。
    let parts: RemovedCliHooks['parts'] = []
    if (taken && isActiveProviderId(provider)) {
      try { parts = inspectManagedCliHookParts(provider, roots) } catch { parts = [] }
    }
    try {
      remove(provider, roots)
      if (taken && parts.length && isActiveProviderId(provider)) {
        taken.push({ provider, parts, configPath: providerConfigPaths(provider, roots)[0] })
      }
    } catch (error) {
      removed = false
      try { report?.(`cli hooks (${provider}): ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  return removed
}

/**
 * 收回提醒设置，再把收回了哪几家记进数据目录：客户卸了再装回来（数据目录默认留着），开机按这份记录补回，
 * 不用等他哪天重新保存一次配置。记不下只少补一次，不算没收回，原因只写进报告。
 */
export async function removeCliHooksRememberingRestore(
  dataDirectory: string,
  roots: ProviderConfigRoots,
  report?: (line: string) => void,
  remove: (provider: ProviderId, roots: ProviderConfigRoots) => unknown = removeManagedCliHooks,
): Promise<boolean> {
  const taken: RemovedCliHooks[] = []
  const removed = removeCliHooksFromConfigs(roots, report, remove, taken)
  if (taken.length) {
    try {
      await rememberRemovedCliHooks(dataDirectory, taken)
    } catch (error) {
      try { report?.(`cli hooks record: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  return removed
}

export interface UninstallCleanupDependencies {
  dataDirectory: string
  // 缺省 = 不问，照旧清理。
  inspectAccount?: () => Promise<UninstallAccountMatch>
  recoverProxy(journalPath: string): Promise<void>
  removeLoginItem(): boolean
  // 收回写进四家工具配置的提醒设置；缺省 = 不动（旧行为，测试里用）。
  removeCliHooks?: () => boolean | Promise<boolean>
  // 只有勾选「同时清除登录记录」才给，默认保留登录和手机遥控记录。
  clearLoginRecords?: (account: UninstallAccountMatch) => Promise<boolean>
  // 删掉自动更新留下的安装包；缺省 = 不动（旧行为，测试里用）。
  removeUpdaterCache?: () => Promise<boolean>
  proxyRecordsExist?: (journalPath: string) => boolean
  timeoutMs?: number
  // 卸载程序不接 stderr，客户机上这里没人看；接上它的只有 CI 冒烟和客服手工排查。
  report?: (line: string) => void
}

// 只带错误链上的消息，不带堆栈：消息是本仓自己写的固定中文或 runCommand 已脱敏的
// 输出（I13），堆栈里是安装路径。
export function describeCleanupFailure(error: unknown): string {
  const messages: string[] = []
  let current: unknown = error
  while (current instanceof Error && messages.length < 4) {
    messages.push(current.message.slice(0, 300))
    current = current.cause
  }
  return messages.length ? messages.join(' <- ') : '未知错误'
}

export async function runUninstallCleanup(dependencies: UninstallCleanupDependencies): Promise<number> {
  const codes = uninstallCleanupExitCodes
  // 开机项、代理、登录记录全在当前用户名下，一样都不能碰别人的。
  let match: UninstallAccountMatch = 'unknown'
  if (dependencies.inspectAccount) {
    try {
      match = await dependencies.inspectAccount()
    } catch (error) {
      try { dependencies.report?.(`account: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
    if (match === 'other') {
      try { dependencies.report?.('account: uninstaller runs as another account than the desktop user; nothing cleaned') } catch { /* Reporting must not change the result. */ }
      return codes.otherAccount
    }
  }
  let code = 0
  // 开机项在前：它是一次同步的注册表删除，不能因为后面的代理还原超时而被跳过。
  try {
    if (!dependencies.removeLoginItem()) code |= codes.loginItemRemains
  } catch (error) {
    code |= codes.loginItemRemains
    try { dependencies.report?.(`login item: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
  }
  // 同样是几次本地文件写入，排在可能一直等到超时的代理还原前面。
  if (dependencies.removeCliHooks) {
    try {
      if (!await dependencies.removeCliHooks()) code |= codes.cliHooksRemain
    } catch (error) {
      code |= codes.cliHooksRemain
      try { dependencies.report?.(`cli hooks: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  // 也排在代理还原前面：还原可能一直等到超时，删登录记录不该跟着被跳过。
  if (dependencies.clearLoginRecords) {
    try {
      if (!await dependencies.clearLoginRecords(match)) code |= codes.loginRecordsRemain
    } catch (error) {
      code |= codes.loginRecordsRemain
      try { dependencies.report?.(`login records: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  // 同样排在代理还原前面。没删掉的安装包只占地方，不值得让卸载界面多出一句「有几项
  // 没清掉」，所以不占退出码，原因只写进报告。
  if (dependencies.removeUpdaterCache) {
    try {
      await dependencies.removeUpdaterCache()
    } catch (error) {
      try { dependencies.report?.(`update cache: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
    }
  }
  const journalPath = accelerationProxyJournalPath(dependencies.dataDirectory)
  if (!(dependencies.proxyRecordsExist ?? hasProxyRecoveryRecords)(journalPath)) return code
  // recover() is the same compare-and-swap the worker replays after a crash:
  // it writes the recorded original back only while every proxy field still
  // equals what acceleration applied, so a proxy the user or another tool set
  // since then is left alone and only our lease is given up.
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    Promise.resolve().then(() => dependencies.recoverProxy(journalPath)).then(() => 0, (error: unknown) => {
      try { dependencies.report?.(`proxy: ${describeCleanupFailure(error)}`) } catch { /* Reporting must not change the result. */ }
      return codes.proxyNotRestored
    }),
    new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(codes.proxyNotRestored | codes.timedOut), dependencies.timeoutMs ?? defaultTimeoutMs)
    }),
  ])
  clearTimeout(timer)
  return code | outcome
}

/** Runs before `ready`: nothing here needs a window, a session or the profile,
 *  and exiting before Chromium starts its helper processes keeps the uninstaller
 *  from waiting on files they hold open. */
export function startUninstallCleanup(
  app: Pick<App, 'isPackaged' | 'getPath' | 'setAppUserModelId' | 'getLoginItemSettings' | 'setLoginItemSettings'>,
  exit: (code: number) => void,
  report?: (line: string) => void,
  argv: readonly string[] = process.argv,
  inspectAccount: () => Promise<UninstallAccountMatch> = () => inspectUninstallAccount(process.platform, report),
  // 测试替换成临时目录，免得改到跑测试这台电脑上真实的工具配置。
  removeCliHooks: (dataDirectory: string) => boolean | Promise<boolean> = (dataDirectory) =>
    removeCliHooksRememberingRestore(dataDirectory, uninstallProviderConfigRoots(), report),
  // 同上，免得删到跑测试这台电脑上真的更新缓存。
  removeUpdaterCache: () => Promise<boolean> = () => clearUpdaterCache(resolveUpdaterCacheDirectory(), report),
): void {
  // A development build shares the login item's name with the installed app,
  // so running this from a checkout would switch off the real one's autostart.
  if (!app.isPackaged) {
    exit(uninstallCleanupExitCodes.unsupported)
    return
  }
  // This branch runs elevated and deletes inside the user's profile: no
  // relocated-folder link may ever be followed here (I8), whatever loaded first.
  configureRelocatedFolderAccess('trusted-only')
  app.setAppUserModelId(windowsAppUserModelId)
  // The same default the desktop process reads (main.ts managerDataDirectory);
  // neither process renames the app or passes a profile switch.
  const dataDirectory = app.getPath('userData')
  const clear = argv.includes(uninstallClearLoginArgument)
  const detailed = clear && argv.includes(recordStatusArgument)
  let recordStatus = 0
  void runUninstallCleanup({
    dataDirectory,
    inspectAccount,
    recoverProxy: (journalPath) => createWindowsSystemProxy({ journalPath, commandTimeoutMs: proxyCommandTimeoutMs }).recover(),
    removeLoginItem: () => removeWindowsLoginItem({ app, executablePath: process.execPath }),
    removeCliHooks: () => removeCliHooks(dataDirectory),
    clearLoginRecords: clear ? async (account) => {
      const result = await clearLoginAndRemoteRecords(dataDirectory, report, account === 'same' ? {
        home: app.getPath('home'), sessionData: app.getPath('sessionData'),
      } : 'unverified')
      if (result !== true) {
        for (const category of result.remaining) recordStatus |= recordStatusBits[category]
      }
      return result === true
    } : undefined,
    removeUpdaterCache,
    report,
  }).then((code) => {
    if (detailed && code !== uninstallCleanupExitCodes.otherAccount) exit(recordStatusComplete | recordStatus | code)
    else exit(code)
  }, () => exit(uninstallCleanupExitCodes.proxyNotRestored))
}
