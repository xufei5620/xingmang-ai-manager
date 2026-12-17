// 星芒自己的更新在 Windows 上怎么交给安装程序（审查总表 S01）。不再经 electron-updater 的 quitAndInstall，
// 由提权后的脚本（build/update-handoff/verified-install.ps1）自己复制、自己核对、自己执行，
// 主程序只负责发起和看结果。
//
// 提权这一步不经 electron-builder 带的 resources\elevate.exe：CI 上实测它把收到的参数用空格重新拼起来、
// 引号全丢（安装目录带空格，脚本路径一到它手里就断成两截），参数一长（实测四百多字符）就直接退出 1、
// 什么也不启动。改由系统 PowerShell 以普通权限跑同一个脚本（-Relaunch），脚本自己请 Windows 以管理员
// 身份再起一份自己：参数由它逐个加引号拼好，授权窗口点「否」时它退出 1223。
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { isRecord } from './input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from './safe-local-data'

/** 安装目录 resources 下那份提权脚本的位置（electron-builder.config.cjs 的 win.extraResources）。 */
export const windowsUpdateHandoffScriptRelativePath = path.win32.join('update-handoff', 'verified-install.ps1')

/**
 * 脚本核对完以后等星芒退出的上限，跟脚本里的 $parentWaitMs 是同一个数。过了它还没退，脚本放弃这次安装。
 * 主程序这边「已准备好却没退出」的那句提示要在它之后才说，那时脚本已经不会再装了。
 */
export const windowsUpdateHandoffParentWaitMs = 90_000

const maximumPackageBytes = 2 * 1024 * 1024 * 1024
const statusFileLabel = '更新安装状态'
const recordLabel = '更新安装记录'
const maximumStatusBytes = 4096

export type WindowsUpdateHandoffState = 'started' | 'verified' | 'mismatch' | 'aborted' | 'installed' | 'install-failed' | 'failed'

const handoffStates: readonly WindowsUpdateHandoffState[] = ['started', 'verified', 'mismatch', 'aborted', 'installed', 'install-failed', 'failed']

export interface WindowsUpdateHandoffStatus {
  state: WindowsUpdateHandoffState
  exitCode: number
}

/** 下载完成时核对过的那一份：sha512 取自签过名的清单项，size 是清单写的大小（没写为 null）。 */
export interface WindowsUpdateHandoffPackage {
  path: string
  sha512: string
  size: number | null
  version: string
}

export type WindowsUpdateHandoffOutcome =
  | { kind: 'verified' }
  | { kind: 'mismatch' }
  | { kind: 'cancelled' }
  /** 这台电脑的 PowerShell 不让安装脚本运行，授权窗口根本没弹：再点多少次都一样，只能去下载页手动装一次。 */
  | { kind: 'blocked'; reason: string }
  | { kind: 'failed'; reason: string }

export interface WindowsUpdateHandoffCommandInput {
  powershell: string
  script: string
  packagePath: string
  sha512: string
  size: number | null
  parentPid: number
  nonce: string
}

export interface WindowsUpdateHandoffCommand {
  file: string
  args: string[]
}

function assertWindowsAbsolutePath(value: string, label: string): void {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.win32.isAbsolute(value)) {
    throw new Error(`${label}不是绝对路径`)
  }
  // Device and verbatim namespaces skip the normalisation every other check here
  // relies on; nothing the handoff starts or reads ever lives there.
  if (/^[\\/]{2}[.?][\\/]/.test(value)) throw new Error(`${label}不能是设备路径`)
  // A drive-relative path such as C:setup.exe is "absolute" to path.win32 only in
  // the sense that it names a drive; the script would resolve it elsewhere.
  if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value)) throw new Error(`${label}不是绝对路径`)
}

/** latest.yml 写 base64，electron-updater 也认 128 位十六进制：两种都收，规则跟 update-package-digest.ts 一致。 */
export function isUpdatePackageDigest(value: string): boolean {
  if (typeof value !== 'string') return false
  if (/^[0-9a-f]{128}$/i.test(value)) return true
  if (!/^[A-Za-z0-9+/]{86}==$/.test(value)) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 64 && bytes.toString('base64') === value
}

/**
 * 发起交接的命令：系统 PowerShell 以普通权限跑安装目录里的脚本，带 -Relaunch，由脚本请 Windows 以管理员
 * 身份再起一份自己。每个值都是单独一个参数（I1），引号由 Node 按 Windows 的规则加，路径里有空格、中文都
 * 照原样到脚本手里；再往提权那一份转交时由脚本自己加引号。
 */
export function buildWindowsUpdateHandoffCommand(input: WindowsUpdateHandoffCommandInput): WindowsUpdateHandoffCommand {
  assertWindowsAbsolutePath(input.powershell, 'PowerShell')
  if (path.win32.basename(input.powershell).toLowerCase() !== 'powershell.exe') throw new Error('PowerShell 路径无效')
  assertWindowsAbsolutePath(input.script, '安装脚本')
  if (path.win32.extname(input.script).toLowerCase() !== '.ps1') throw new Error('安装脚本路径无效')
  assertWindowsAbsolutePath(input.packagePath, '安装包')
  if (path.win32.extname(input.packagePath).toLowerCase() !== '.exe') throw new Error('安装包路径无效')
  const sha512 = typeof input.sha512 === 'string' ? input.sha512.trim() : ''
  if (!isUpdatePackageDigest(sha512)) throw new Error('安装包校验值无效')
  const size = input.size ?? 0
  if (!Number.isSafeInteger(size) || size < 0 || size > maximumPackageBytes) throw new Error('安装包大小无效')
  if (!Number.isSafeInteger(input.parentPid) || input.parentPid <= 0) throw new Error('进程号无效')
  if (!/^[0-9a-f]{32}$/.test(input.nonce)) throw new Error('交接编号无效')
  return {
    file: input.powershell,
    args: [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-File', input.script,
      '-Relaunch',
      '-Package', input.packagePath,
      '-Sha512', sha512,
      '-Size', String(size),
      '-ParentPid', String(input.parentPid),
      '-Nonce', input.nonce,
    ],
  }
}

/** 脚本把状态写在 %SystemRoot%\Temp 下以交接编号命名的文件里；那里普通用户改不动它写好的文件。 */
export function resolveWindowsUpdateHandoffStatusPath(windowsDirectory: string, nonce: string): string {
  assertWindowsAbsolutePath(windowsDirectory, 'Windows 目录')
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error('交接编号无效')
  return path.win32.join(windowsDirectory, 'Temp', `xingmang-update-status-${nonce}.json`)
}

/**
 * 只认这一次交接编号写的、格式完整的状态；别的一律当没读到（null）。状态只是提示：被伪造了顶多不装或
 * 提前退出，装进去的仍只能是脚本自己核对过的那一份。
 */
export function parseWindowsUpdateHandoffStatus(content: string | null, nonce: string): WindowsUpdateHandoffStatus | null {
  if (typeof content !== 'string' || !content.trim()) return null
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value) || value.nonce !== nonce) return null
  const state = handoffStates.find((candidate) => candidate === value.state)
  if (!state) return null
  const exitCode = value.exitCode === undefined ? 0 : value.exitCode
  if (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode)) return null
  return { state, exitCode }
}

/**
 * PowerShell 自己拦下脚本时的退出码。脚本从不以 1 退出（verified-install.ps1 开头那张表），所以看到 1 就是脚本
 * 没跑到请授权那一步。2026-11-25 在 Windows CI 上实测（运行 45648962353）：机器级 __PSLockdownPolicy=4 的
 * 受限语言模式下，脚本在开头第一处 [IO.Path]::Combine 就停；组策略把执行策略定成只许运行签了名的脚本
 * （AllSigned）时，-ExecutionPolicy Bypass 压不过，脚本一行都不跑。两种都约 300 毫秒以 1 退出、不写状态、
 * 不弹授权窗口。这类电脑上每次都一样，重试没用。
 */
export const windowsHandoffBlockedExitCode = 1

/**
 * 以普通权限跑的那一份脚本（-Relaunch）的退出码：0 是提权那一份起来了，1223 是授权窗口里点了「否」，
 * 1 是 PowerShell 不让脚本运行（见上）。
 */
export function classifyWindowsHandoffLaunchExit(code: number | null): 'launched' | 'cancelled' | 'blocked' | 'failed' {
  if (code === 0) return 'launched'
  if (code === 1223) return 'cancelled'
  if (code === windowsHandoffBlockedExitCode) return 'blocked'
  return 'failed'
}

export interface WindowsUpdateHandoffPaths {
  powershell: string
  script: string
  windowsDirectory: string
}

export interface WindowsUpdateHandoffAttempt {
  nonce: string
  version: string
  /** 这一次 PowerShell 不让脚本运行（blocked）。退出时自动装碰上它时星芒已经退了，下次打开靠它认出来。 */
  blocked?: true
}

export interface WindowsUpdateHandoffDependencies {
  resolvePaths(): WindowsUpdateHandoffPaths
  parentPid: number
  /** 起以普通权限跑的那一份脚本（不随本进程退出），返回它的退出码；起不来时 reject。 */
  launch(file: string, args: readonly string[]): Promise<number | null>
  /** 读状态文件；还没有或读不了时为 null。 */
  readStatus(filePath: string): Promise<string | null>
  /** 记下这次交接，下次打开时认得出「上次没装完」。写不进去不影响这次安装。 */
  rememberAttempt?(attempt: WindowsUpdateHandoffAttempt): Promise<void>
  createNonce?(): string
  sleep?(ms: number): Promise<void>
  now?(): number
  /** 那一份脚本返回以后多久内要看到 started。 */
  startedTimeoutMs?: number
  /** 那一份脚本返回以后多久内要看到 verified 或 mismatch。 */
  verifiedTimeoutMs?: number
  pollIntervalMs?: number
}

export interface WindowsUpdateHandoff {
  start(updatePackage: WindowsUpdateHandoffPackage, signal?: AbortSignal): Promise<WindowsUpdateHandoffOutcome>
}

function createNonce(): string {
  return randomBytes(16).toString('hex')
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createWindowsUpdateHandoff(dependencies: WindowsUpdateHandoffDependencies): WindowsUpdateHandoff {
  const startedTimeoutMs = dependencies.startedTimeoutMs ?? 60_000
  const verifiedTimeoutMs = dependencies.verifiedTimeoutMs ?? 180_000
  const pollIntervalMs = dependencies.pollIntervalMs ?? 250
  const now = dependencies.now ?? Date.now
  const wait = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (!dependencies.sleep) return sleep(ms, signal)
    if (!signal) return dependencies.sleep(ms)
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
      dependencies.sleep!(ms).then(
        () => { signal.removeEventListener('abort', onAbort); resolve() },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }
  return {
    async start(updatePackage, signal) {
      if (signal?.aborted) return { kind: 'cancelled' }
      const nonce = (dependencies.createNonce ?? createNonce)()
      let command: WindowsUpdateHandoffCommand
      let statusPath: string
      try {
        const paths = dependencies.resolvePaths()
        command = buildWindowsUpdateHandoffCommand({
          ...paths,
          packagePath: updatePackage.path,
          sha512: updatePackage.sha512,
          size: updatePackage.size,
          parentPid: dependencies.parentPid,
          nonce,
        })
        statusPath = resolveWindowsUpdateHandoffStatusPath(paths.windowsDirectory, nonce)
      } catch (error) {
        return { kind: 'failed', reason: failureReason(error) }
      }
      try {
        await dependencies.rememberAttempt?.({ nonce, version: updatePackage.version })
      } catch {
        // 只影响下次打开时那句「上次未能安装完成」，这次照装。
      }
      let exitCode: number | null
      try {
        exitCode = await dependencies.launch(command.file, command.args)
      } catch (error) {
        return { kind: 'failed', reason: `提权请求未能启动：${failureReason(error)}` }
      }
      const exit = classifyWindowsHandoffLaunchExit(exitCode)
      if (exit === 'cancelled') return { kind: 'cancelled' }
      if (exit === 'blocked') {
        try {
          await dependencies.rememberAttempt?.({ nonce, version: updatePackage.version, blocked: true })
        } catch {
          // 只影响下次打开时那句话说得准不准，这次照样报出来。
        }
        return { kind: 'blocked', reason: `PowerShell 未运行安装脚本（退出码 ${exitCode}）` }
      }
      if (exit === 'failed') return { kind: 'failed', reason: `提权请求退出码 ${exitCode ?? '未知'}` }
      const startedAt = now()
      let started = false
      for (;;) {
        if (signal?.aborted) return { kind: 'cancelled' }
        let content: string | null = null
        try {
          content = await dependencies.readStatus(statusPath)
        } catch {
          content = null
        }
        if (signal?.aborted) return { kind: 'cancelled' }
        // 脚本正在改写时读到的半截内容当没读到，下一轮再读。
        const status = parseWindowsUpdateHandoffStatus(content, nonce)
        if (status) {
          started = true
          if (status.state === 'verified' || status.state === 'installed') return { kind: 'verified' }
          if (status.state === 'mismatch') return { kind: 'mismatch' }
          if (status.state !== 'started') return { kind: 'failed', reason: `安装脚本停在 ${status.state}` }
        }
        const elapsed = now() - startedAt
        if (!started && elapsed >= startedTimeoutMs) return { kind: 'failed', reason: '安装脚本没有启动' }
        if (elapsed >= verifiedTimeoutMs) return { kind: 'failed', reason: '安装脚本没有核对完' }
        await wait(pollIntervalMs, signal)
      }
    },
  }
}

/**
 * 起发起交接的那个 PowerShell，等它退出、拿退出码。它只活到授权窗口有了回答为止；提权的那一份由 Windows
 * 另起，不在本进程的作业对象里，星芒退出以后照样接着装。
 * 不用 detached：CI 上实测 detached 起的系统 PowerShell 114 毫秒就以 0 退出，脚本根本没跑（没写状态，
 * PowerShell 日志里也没有它的启动记录），推测是 detached 的子进程没有控制台。照 execFile 起 PowerShell
 * 那条一直能跑的路子来：不 detached、隐藏窗口、输出接管道并丢掉。看 exit 不看 close，提权那一份就算
 * 拿着这几个管道也不等它。
 * 环境由调用方给（trustedCommandEnvironment，I2），不经 shell（I1）。
 */
export function runHiddenWindowsProcess(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess = nodeSpawn,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(file, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env,
        cwd: path.win32.dirname(file),
      })
    } catch (error) {
      reject(error)
      return
    }
    child.stdout?.resume()
    child.stderr?.resume()
    let settled = false
    child.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('exit', (code) => {
      if (settled) return
      settled = true
      resolve(code)
    })
  })
}

export async function readWindowsUpdateHandoffStatusFile(filePath: string): Promise<string | null> {
  try {
    return await readSafeUtf8File(filePath, statusFileLabel, maximumStatusBytes)
  } catch {
    return null
  }
}

export interface WindowsUpdateHandoffRecordStore {
  read(): WindowsUpdateHandoffAttempt | null
  write(attempt: WindowsUpdateHandoffAttempt): Promise<void>
}

export function parseWindowsUpdateHandoffRecord(content: string | null): WindowsUpdateHandoffAttempt | null {
  if (typeof content !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { nonce, targetVersion: version } = value
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return null
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return null
  return value.blocked === true ? { nonce, version, blocked: true } : { nonce, version }
}

export function createWindowsUpdateHandoffRecordStore(options: { filePath: string }): WindowsUpdateHandoffRecordStore {
  if (!path.isAbsolute(options.filePath)) throw new Error('更新安装记录必须使用绝对路径。')
  return {
    read() {
      try {
        return parseWindowsUpdateHandoffRecord(readSafeUtf8FileSync(options.filePath, recordLabel, maximumStatusBytes))
      } catch {
        return null
      }
    },
    async write(attempt) {
      ensureSafeDataDirectory(path.dirname(options.filePath), recordLabel)
      await writeAtomicSafeUtf8File(options.filePath, `${JSON.stringify({ version: 1, nonce: attempt.nonce, targetVersion: attempt.version, ...(attempt.blocked ? { blocked: true } : {}) })}\n`, recordLabel)
    },
  }
}

/**
 * 下次打开时问一句：上次交给安装程序的是不是这一版、安装程序有没有报失败（install-failed），或者 PowerShell
 * 根本没让脚本运行（blocked）。后一种说的是去下载页手动装，跟前一种不是一句话。授权窗口被关、没核对过、
 * 星芒没退出这几种上次那一刻已经说过了，不再重复。
 */
export function resolvePreviousWindowsHandoffFailure(
  record: WindowsUpdateHandoffAttempt | null,
  version: string,
  currentVersion: string,
  readStatus: (nonce: string) => string | null,
): 'install-failed' | 'blocked' | null {
  if (!record || record.version !== version || version === currentVersion) return null
  if (record.blocked) return 'blocked'
  let content: string | null = null
  try {
    content = readStatus(record.nonce)
  } catch {
    return null
  }
  return parseWindowsUpdateHandoffStatus(content, record.nonce)?.state === 'install-failed' ? 'install-failed' : null
}

export function readWindowsUpdateHandoffStatusFileSync(filePath: string): string | null {
  try {
    return readSafeUtf8FileSync(filePath, statusFileLabel, maximumStatusBytes)
  } catch {
    return null
  }
}
