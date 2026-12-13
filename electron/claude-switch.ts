import fs from 'node:fs'
import path from 'node:path'
import { sameLocalPathIdentity } from './path-identity'
import { assertNoReparseComponents, localPathPresentSync, readSafeUtf8FileSync } from './safe-local-data'
import { isPosixNativeExecutable, type CliInstallation } from './tool-installation'
import { inspectWindowsExecutableMachine } from './windows-processor'

const label = 'Claude Code 换装目标'

/** Only the package root selected by the existing npm install plan, never a path from the renderer. */
export function claudeSwitchTarget(root: string, platform: NodeJS.Platform) {
  const windows = platform === 'win32'
  const modules = path.dirname(path.dirname(root))
  const prefix = windows ? path.dirname(modules) : path.dirname(path.dirname(modules))
  const bin = windows ? prefix : path.join(prefix, 'bin')
  const command = path.join(bin, windows ? 'claude.cmd' : 'claude')
  const manifest = path.join(root, 'package.json')
  const expected = path.join(prefix, ...(windows ? [] : ['lib']), 'node_modules', '@anthropic-ai', 'claude-code')
  // 预检时包目录必须尚不存在。只核对布局，现有父目录和写入后的文件另做真实性检查。
  if (!path.isAbsolute(root) || path.relative(expected, root) !== '') throw new Error(label + '无效')

  function assertEmpty() {
    assertNoReparseComponents(path.dirname(root), label)
    assertNoReparseComponents(bin, label)
    const names = windows ? ['claude', 'claude.ps1', 'claude.cmd', 'claude.exe'] : ['claude']
    if (localPathPresentSync(root) || names.some(name => localPathPresentSync(path.join(bin, name)))) {
      throw new Error('无法确认 Claude Code 安装目录为空，请重新检测后再操作')
    }
  }

  // A package version from PATH alone proves neither that npm wrote this prefix nor that the shim points at it.
  const invalid = () => new Error('Claude Code 新版启动入口或版本未通过检查，请重新检测安装状态')
  function verify(installation: CliInstallation | null, version: string): void {
    if (installation?.source !== 'npm' || !installation.packageRoot || !installation.npmPrefix
      || !sameLocalPathIdentity(installation.packageRoot, root)
      || !sameLocalPathIdentity(installation.npmPrefix, prefix)
      || !sameLocalPathIdentity(installation.commandPath, command)
      || installation.packageVersion !== version) throw invalid()
  }

  async function pin(version: string, destination = prefix): Promise<() => void> {
    assertNoReparseComponents(root, label)
    assertNoReparseComponents(bin, label)
    const manifestIdentity = fs.lstatSync(manifest, { bigint: true })
    const source = readSafeUtf8FileSync(manifest, label, 1024 * 1024)
    const data = source && JSON.parse(source)
    const entry = typeof data?.bin === 'string' ? data.bin : data?.bin?.claude
    if (data?.name !== '@anthropic-ai/claude-code' || data.version !== version
      || typeof entry !== 'string' || !/^(?:\.\/)?(?:cli\.js|bin\/claude\.exe|cli-wrapper\.cjs)$/.test(entry)) throw invalid()
    const executable = path.join(root, entry)
    assertNoReparseComponents(executable, label)
    const files = [root, manifest, executable, command]
    const pinned = [fs.lstatSync(root, { bigint: true }), manifestIdentity,
      fs.lstatSync(executable, { bigint: true }), fs.lstatSync(command, { bigint: true })]
    const stats = pinned[2]
    if (!stats.isFile() || !stats.size || (!windows && !(stats.mode & 0o111n))) throw invalid()
    if (entry.endsWith('.exe')) {
      const valid = windows ? await inspectWindowsExecutableMachine(executable) : isPosixNativeExecutable(executable)
      if (!valid) throw invalid()
    }
    if (windows) {
      const shim = readSafeUtf8FileSync(command, label, 128 * 1024)
      const relative = path.relative(prefix, executable).replaceAll('\\', '/')
      if (!shim?.replaceAll('\\', '/').includes(relative)) throw invalid()
    } else if (!pinned[3].isSymbolicLink()
      || (destination !== prefix && path.isAbsolute(fs.readlinkSync(command)))
      || !sameLocalPathIdentity(fs.realpathSync(command), executable)) {
      throw invalid()
    }
    // 目录整体改名后，包、清单、启动程序和命令必须还是暂存时的那四个对象。
    const active = files.map(file => path.join(destination, path.relative(prefix, file)))
    return () => {
      assertNoReparseComponents(active[0], label)
      assertNoReparseComponents(path.dirname(active[3]), label)
      assertNoReparseComponents(active[2], label)
      if (!windows && !sameLocalPathIdentity(fs.realpathSync(active[3]), active[2])) throw invalid()
      for (const [index, file] of active.entries()) {
        const before = pinned[index]
        const now = fs.lstatSync(file, { bigint: true })
        if (now.dev !== before.dev || now.ino !== before.ino || now.mode !== before.mode
          || now.size !== before.size || now.ctimeNs !== before.ctimeNs || now.mtimeNs !== before.mtimeNs) throw invalid()
      }
    }
  }
  return { command, assertEmpty, pin, verify }
}
