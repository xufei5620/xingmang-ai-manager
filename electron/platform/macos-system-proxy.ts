import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { isDarwinForeignWritablePath } from '../darwin-path-trust'
import { copyBoundedFileExclusive, readBoundedFile } from '../bounded-file'
import { readDirectoryEntries } from '../bounded-directory'
import { ensureSafeDataDirectory } from '../safe-local-data'
import { redactHomeDirectory } from '../startup-log'
import type { AccelerationProxyFailureCause } from '../acceleration-contract'

export interface MacosProxyChild extends EventEmitter {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  unref(): void
}
export interface MacosSystemProxyOptions {
  journalPath: string
  helperPath?: string
  timeoutMs?: number
  spawnHelper?: (helperPath: string, args: string[]) => MacosProxyChild
  validateHelper?: (helperPath: string) => void
  prepareHelper?: (helperPath: string) => Promise<string>
}

/** mkdtemp appends random characters to the digest of the verified bytes, so a
 * copy this module made always starts with that digest and a separator. */
const HELPER_COPY_NAME = /^[0-9a-f]{64}-.+$/
/** Enough to survive a start that races another instance, small enough to keep
 * the cache bounded. */
const RETAINED_HELPER_COPIES = 2
/** authd re-inspects a running helper's executable on every authorization, so
 * the bytes of a copy another instance may still be running must stay on disk.
 * Nothing here can ask the system who owns which copy, so age stands in for
 * liveness: a copy older than this can only belong to a launch long gone. */
const HELPER_COPY_GRACE_MS = 24 * 60 * 60 * 1000
const MAX_HELPER_COPIES_SCANNED = 4096
/** macOS 的管理员密码框按这个文件名称呼要权限的程序：「“星芒AI管理工具”正在尝试修改
 * 系统网络配置」。以前副本沿用编译出来的名字 macos-system-proxy，客户认不出是谁在要
 * 密码，多半点了取消（2026-10-18 客户 Mac 一直弹）。只改副本的名字，随包那份不动。 */
export const MACOS_PROXY_HELPER_DISPLAY_NAME = '星芒AI管理工具'

export interface MacosProxyHelperCopy {
  name: string
  modifiedAtMs: number
}

/** Retention rule for the per-launch helper copies, kept pure so the decision
 * is testable off a macOS host. Returns the copies safe to delete: never the
 * one just prepared, never the newest few, never one young enough that its
 * launch could still be alive. */
export function planMacosProxyHelperCleanup(
  copies: MacosProxyHelperCopy[],
  keepName: string,
  nowMs: number,
  retained = RETAINED_HELPER_COPIES,
  graceMs = HELPER_COPY_GRACE_MS,
): string[] {
  return copies
    .filter(copy => copy.name !== keepName && HELPER_COPY_NAME.test(copy.name))
    .sort((left, right) => right.modifiedAtMs - left.modifiedAtMs || (left.name < right.name ? 1 : -1))
    .slice(Math.max(retained, 0))
    .filter(copy => nowMs - copy.modifiedAtMs >= graceMs)
    .map(copy => copy.name)
}

/** Every start used to mint a private copy and none was ever removed, so the
 * cache grew without bound. Sweeping is housekeeping: a failure here must never
 * fail the proxy start that just produced a verified copy. */
async function removeRetiredHelperCopies(cacheDirectory: string, keepName: string): Promise<void> {
  let failure: unknown
  try {
    const entries = await readDirectoryEntries(cacheDirectory, MAX_HELPER_COPIES_SCANNED, '系统代理组件目录')
    const copies: MacosProxyHelperCopy[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !HELPER_COPY_NAME.test(entry.name)) continue
      // lstat, never stat: a replaced entry must not redirect the removal.
      const info = await fs.promises.lstat(path.join(cacheDirectory, entry.name)).catch(() => undefined)
      if (!info?.isDirectory()) continue
      copies.push({ name: entry.name, modifiedAtMs: info.mtimeMs })
    }
    for (const name of planMacosProxyHelperCleanup(copies, keepName, Date.now())) {
      await fs.promises.rm(path.join(cacheDirectory, name), { recursive: true, force: true })
        .catch((error: unknown) => { failure ??= error })
    }
  } catch (error) { failure ??= error }
  if (failure === undefined) return
  const message = failure instanceof Error ? failure.message : String(failure)
  console.warn(`[macos-proxy-helper] 旧组件副本清理失败：${redactHomeDirectory(message, os.homedir())}`)
}

/** authd must be able to inspect its client's executable. Desktop/Documents
 * privacy protection can deny that access before any authorization UI appears.
 * Keep immutable per-launch copies outside those protected folders; never
 * replace the executable of a helper that may still own proxy restoration. */
export async function prepareMacosProxyHelper(
  sourcePath: string,
  cacheDirectory = path.join(os.homedir(), 'Library', 'Application Support', 'XingMangProxy', 'helpers'),
): Promise<string> {
  const maximumBytes = 8 * 1024 * 1024
  const label = '系统代理组件'
  const source = await readBoundedFile(sourcePath, maximumBytes, label)
  if (!source.length) throw new Error('系统代理组件校验失败')
  const digest = createHash('sha256').update(source).digest('hex')
  ensureSafeDataDirectory(cacheDirectory, label)
  // A killed writer can leave an incomplete directory. Fresh private names
  // ensure a later start never selects those bytes or blocks on that old copy.
  const directory = await fs.promises.mkdtemp(path.join(cacheDirectory, `${digest}-`))
  const target = path.join(directory, MACOS_PROXY_HELPER_DISPLAY_NAME)
  try {
    await fs.promises.chmod(directory, 0o700)
    await copyBoundedFileExclusive(sourcePath, target, maximumBytes, label)
    const copied = await readBoundedFile(target, maximumBytes, label)
    if (createHash('sha256').update(copied).digest('hex') !== digest) throw new Error('系统代理组件校验失败')
    await fs.promises.chmod(target, 0o500)
    await removeRetiredHelperCopies(cacheDirectory, path.basename(directory))
    return target
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

function validateHelper(helperPath: string): void {
  const info = fs.lstatSync(helperPath)
  if (!path.isAbsolute(helperPath) || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !(info.mode & 0o111) || isDarwinForeignWritablePath(helperPath)) {
    throw new Error('系统代理组件校验失败')
  }
}

function spawnHelper(helperPath: string, args: string[]): MacosProxyChild {
  // Never inherit DYLD_*, NODE_OPTIONS or shell startup variables into the helper.
  return spawn(helperPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME ?? '', LANG: 'en_US.UTF-8' }, shell: false })
}

/** The text stays fixed per cause; `proxyCause` is the one detail that may
 * reach the log, as a member of a closed set (I13). */
function proxyFailure(message: string, proxyCause: AccelerationProxyFailureCause, code?: string): Error {
  return Object.assign(new Error(message), { proxyCause }, code ? { code } : {})
}

function replyError(code: unknown): Error {
  if (code === 'authorization') return proxyFailure('系统代理授权未完成，请授权后重试', 'declined', 'MACOS_PROXY_AUTHORIZATION')
  // 不许弹框的那一次确实有设置要改：和被拒一样，等他自己点了再问。
  if (code === 'deferred') return proxyFailure('系统代理授权未完成，请授权后重试', 'deferred', 'MACOS_PROXY_DEFERRED')
  if (code === 'busy') return proxyFailure('另一实例正在使用系统代理，请先停止该实例的加速。', 'busy')
  if (code === 'conflict' || code === 'storage' || code === 'configuration') {
    return proxyFailure('系统代理操作失败，恢复记录已保留，请重试恢复', code)
  }
  return proxyFailure('系统代理操作失败，恢复记录已保留，请重试恢复', 'other')
}

function helperFailure(message: string): Error {
  return proxyFailure(message, 'helper')
}

export function createMacosSystemProxy(options: MacosSystemProxyOptions) {
  const helperPath = options.helperPath ?? path.resolve(__dirname, '../../dist-native', `macos-system-proxy-${process.arch}`)
  if (!path.isAbsolute(options.journalPath) || options.journalPath.includes('\0')) throw new Error('系统代理恢复路径无效')
  let child: MacosProxyChild | undefined
  let retired: Promise<void> | undefined
  let sequence = 0
  let buffer = ''
  let tail: Promise<void> = Promise.resolve()
  let pending: { id: number; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined
  let disposed = false
  let disposal: Promise<void> | null = null

  function disconnect(error: Error): void {
    if (pending) { clearTimeout(pending.timer); pending.reject(error); pending = undefined }
    // EOF asks the native owner to restore with its retained authorization. Never
    // SIGKILL an owner: failed restoration must keep both journal and process alive.
    const retiring = child
    if (retiring) {
      retired = new Promise<void>(resolve => {
        let settled = false
        function ended(): void { if (!settled) { settled = true; resolve() } }
        retiring.once('exit', ended)
        retiring.once('close', ended)
      })
      child = undefined
      retiring.stdin.end()
      retiring.unref()
    }
    buffer = ''
  }

  async function ensureChild(): Promise<MacosProxyChild> {
    if (retired) { await retired; retired = undefined }
    if (child) return child
    try {
      const validate = options.validateHelper ?? validateHelper
      validate(helperPath)
      const preparedPath = await (options.prepareHelper ?? prepareMacosProxyHelper)(helperPath)
      validate(preparedPath)
      child = (options.spawnHelper ?? spawnHelper)(preparedPath, ['--journal', options.journalPath])
    } catch { throw helperFailure('系统代理组件不可用，请重新安装星芒；还不行请联系客服。') }
    const active = child
    active.stderr.resume()
    active.stdin.on('error', () => { if (child === active) disconnect(helperFailure('系统代理连接已中断，正在尝试恢复')) })
    active.on('error', () => { if (child === active) disconnect(helperFailure('系统代理组件启动失败')) })
    function ended(): void { if (child === active) { disconnect(helperFailure('系统代理组件已退出，请重试恢复')); retired = undefined } }
    active.on('exit', ended)
    active.on('close', ended)
    active.stdout.on('data', (data: Buffer) => {
      if (child !== active) return
      buffer += data.toString('utf8')
      if (Buffer.byteLength(buffer) > 8192) { disconnect(helperFailure('系统代理组件返回异常')); return }
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        try {
          const value: unknown = JSON.parse(line)
          if (!value || typeof value !== 'object' || !('id' in value) || !('ok' in value) || typeof value.ok !== 'boolean' || !pending || value.id !== pending.id) throw new Error('invalid')
          const request = pending
          clearTimeout(request.timer)
          pending = undefined
          if (value.ok) request.resolve()
          else request.reject(replyError('error' in value ? value.error : undefined))
        } catch { disconnect(helperFailure('系统代理组件返回异常')); return }
      }
    })
    return active
  }

  function request(op: string, port?: number): Promise<void> {
    const task = tail.then(async () => {
      if (disposed) throw helperFailure('系统代理组件已关闭')
      const active = await ensureChild()
      const id = ++sequence
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => disconnect(helperFailure('系统代理操作超时，正在尝试恢复')), options.timeoutMs ?? 120_000)
        pending = { id, resolve, reject, timer }
        try { active.stdin.write(JSON.stringify({ id, op, ...(port === undefined ? {} : { port }) }) + '\n') }
        catch { disconnect(helperFailure('系统代理连接已中断，正在尝试恢复')) }
      })
    })
    tail = task.catch(() => {})
    return task
  }

  return {
    enable(port: number): Promise<void> {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return Promise.reject(new Error('代理端口无效'))
      return request('enable', port)
    },
    restore(): Promise<void> { return request('restore') },
    recover(): Promise<void> { return request('recover') },
    /** 绝不弹密码框的还原：没有要改的就收尾，有要改的就以 deferred 失败、记录照留。
     *  他在密码框上点过取消以后，后台自己发起的还原都走这一条。 */
    restoreQuietly(): Promise<void> { return request('restore-quiet') },
    /**
     * 让这一个组件进程退场，下一次请求另起一个。只在还原被拒之后用：组件这时不会再问就退，
     * 锁和恢复记录交给下一次打开软件的那一个，那一个会当面问一次（不然它只能报「另一实例
     * 正在使用系统代理」，2026-10-18 客户日志里的 proxy-owned）。
     */
    release(): Promise<void> {
      const task = tail.then(async () => {
        if (!child) return
        disconnect(helperFailure('系统代理组件已退出，请重试恢复'))
        if (retired) { await retired; retired = undefined }
      })
      tail = task.catch(() => {})
      return task
    },
    dispose(): Promise<void> {
      if (disposal) return disposal
      disposal = (async () => {
        try {
          await request('stop')
        } finally {
          disposed = true
          try { child?.stdin.end() } catch { /* Already closed. */ }
          child = undefined
        }
      })()
      return disposal
    },
  }
}
