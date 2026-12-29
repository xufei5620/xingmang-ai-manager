import path from 'node:path'
import { staleAccountMessage } from '../account-work-gate'
import { runCommand, trustedCommandEnvironment } from '../command-runner'
import type { HarnessRuntimeLaunch } from '../harness-runtime-service'
import { requiredWorkspacePath } from '../ipc/parsers/common'
import { launchLinuxTerminal, type LinuxTerminalLaunchPlan } from '../linux-terminal'
import { launchMacosTerminal } from '../macos-platform'
import { interactiveTerminalEnvironment, sameUserTerminalEnvironment, withPythonUtf8Output } from '../provider-launch-service'
import { assertTrustedElevatedCliCommand, launchCliPowerShell, type WindowsCliExecutionMode } from '../windows-elevation'
import { assertWorkspaceDirectory } from '../workspace-access'

interface TerminalOptions {
  platform: NodeJS.Platform
  windowsExecutionMode: WindowsCliExecutionMode
  workspace: string
  isCurrent(): boolean
}

interface TerminalDependencies {
  env?: NodeJS.ProcessEnv
  launchWindowsTerminal?: typeof launchCliPowerShell
  launchMacosTerminal?: typeof launchMacosTerminal
  launchLinuxTerminal?(plan: LinuxTerminalLaunchPlan): Promise<unknown>
}

// 原版自己读配置和历史。只继承系统、桌面会话与终端所需的变量，不能把星芒的账号、网关或其他工具的密钥交给它。
const systemKeys = new Set([
  'HOME', 'USER', 'LOGNAME', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_SYSTEM_CA', 'PYTHONIOENCODING', 'PYTHONUTF8',
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'OS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMW6432',
  'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'PUBLIC', 'USERNAME', 'USERDOMAIN',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE', 'XDG_DATA_DIRS', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'DESKTOP_SESSION',
])

function terminalEnvironment(source: NodeJS.ProcessEnv, elevated: boolean): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(source).filter(([key]) =>
    systemKeys.has(key.toUpperCase()) || (!elevated && key.toUpperCase() === 'DSH_HOME')))
  return interactiveTerminalEnvironment(base, elevated ? trustedCommandEnvironment : sameUserTerminalEnvironment)
}

// The original CLI must never run through a PATH shim or inherit an ACP profile,
// session patch or credential from the hosted chat. Both paths come from harnessRuntime.launch.
export async function launchDeepSeekTerminal(
  runtime: HarnessRuntimeLaunch, options: TerminalOptions, deps: TerminalDependencies = {},
): Promise<void> {
  const { platform } = options
  function assertCurrent(): void {
    if (!options.isCurrent()) throw new Error(staleAccountMessage)
  }
  assertCurrent()
  const workspace = requiredWorkspacePath(options.workspace, platform)
  assertWorkspaceDirectory(workspace, platform, '项目文件夹不存在，请重新选择')
  for (const file of [runtime.nodeExecutable, runtime.entrypoint]) {
    if (file.includes('\0') || !(platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(file) : path.posix.isAbsolute(file))) {
      throw new Error('请先安装或修复 DeepSeek Harness')
    }
  }
  const command = { executable: runtime.nodeExecutable, argv: ['--no-global-search-paths', runtime.entrypoint] }
  const title = 'DeepSeek Harness'
  const elevated = platform === 'win32' && options.windowsExecutionMode === 'trusted-only'
  if (elevated) assertTrustedElevatedCliCommand(command, title)
  const env = terminalEnvironment(deps.env ?? process.env, elevated)
  if (platform === 'win32') {
    await (deps.launchWindowsTerminal ?? launchCliPowerShell)({
      ...command, workspace, title, env: withPythonUtf8Output(env),
    })
    return
  }

  // A login shell or an existing terminal server can add these back after we filter the host environment.
  const clearedEnvironmentKeys = ['NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE', 'ELECTRON_RUN_AS_NODE']
  const plan = { ...command, workspace, env, clearedEnvironmentKeys }
  if (platform === 'darwin') {
    await (deps.launchMacosTerminal ?? launchMacosTerminal)(plan, async (spec, runOptions) => {
      assertCurrent()
      return runCommand(spec, { ...runOptions, env, trustedOnly: false })
    })
    return
  }
  await (deps.launchLinuxTerminal ?? launchLinuxTerminal)({ ...plan, title, canLaunch: () => options.isCurrent() })
}
