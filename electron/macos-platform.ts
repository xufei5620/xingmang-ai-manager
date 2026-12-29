import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cliExitHintLines, macosFolderAccessHintLines } from './cli-exit-hint'
import { managedNodeRuntimeBinDirectory, managedNpmBinDirectory } from './managed-cli-paths'
import type { CommandSpec, RunCommandOptions } from './command-runner'
import type { StaleProxyVariableName } from './stale-proxy-environment'
import {
  buildCliNotificationScopeLines,
  captureLauncherIdentity,
  cleanupStaleTerminalDirectoriesOnce,
  quotePosixArgument,
  removeLauncherIfUnchanged,
  terminalDirectoryPrefix,
  writeLauncherAtomically,
  type LauncherIdentity,
} from './terminal-launcher-files'
import { uiPageNames } from './ui-page-names'

// 启动脚本的文件部分挪到了 terminal-launcher-files.ts，与 Linux 共用；这两个仍从这里导出。
export { cleanupStaleTerminalDirectories, quotePosixArgument } from './terminal-launcher-files'

export interface MacosTerminalScriptPlan {
  executable: string
  argv: readonly string[]
  workspace: string
  launcherPath: string
  env: NodeJS.ProcessEnv
  /** 只供这次 CLI 的提醒脚本使用。null 清掉旧标记，缺省为其他用途的启动。 */
  cliNotificationScope?: string | null
  /**
   * 客户的登录 shell 可能带进来、这次不能交给工具的变量（provider-launch-service.ts 的 macosShellOverrideVariables）。
   * 先 unset，再写 env 里星芒自己的值。缺省 = 不 unset（旧行为）。
   */
  clearedEnvironmentKeys?: readonly string[]
  /** 让工具不经代理直接连的主机（relay-no-proxy.ts）。缺省 = 不加（旧行为）。 */
  noProxyHosts?: readonly string[]
  /** Codex 还会读桌面端的 .env，给它留一份加线路之前的登录 shell 例外。 */
  codexRelayDotenv?: boolean
}

export interface MacosTerminalLaunchPlan extends Omit<MacosTerminalScriptPlan, 'launcherPath'> {}

type MacosCommandRunner = (
  spec: CommandSpec,
  options: RunCommandOptions,
) => Promise<unknown>

export type MacosTerminalCleanupScheduler = (
  cleanup: () => Promise<void>,
  delayMs: number,
) => void

const terminalLauncherCleanupDelayMs = 5 * 60_000
// 点「打开」后等启动脚本跑起来的上限。比 Linux 的 15 秒宽一点：「终端」冷启动，再加上 ~/.zshrc 里
// oh-my-zsh、nvm、conda 那一串，慢的电脑上要好几秒。正常打开时脚本一跑起来就不再等。
const terminalLauncherWaitMs = 20_000
const terminalLauncherPollIntervalMs = 100

/**
 * 「终端」开了窗口，启动脚本却一直没跑（深查 Shell差异 SH-3）：「终端」是把脚本路径当一行命令交给客户的登录
 * shell 去执行的，前面卡住（oh-my-zsh 问要不要更新，会吃掉这行的第一个字）、或者 ~/.zshrc 里 `exec tmux`，
 * 这行就没了。字是 yoyo 2026-11-11 回「SH-3 改」定的；外面由 toolLaunchFailureMessage 接上「未能打开 X：」。
 */
export const macosTerminalNotStartedMessage = '终端窗口已打开，但工具未随之启动。请先查看终端窗口中是否有待确认的提示（例如是否更新），'
  + `处理完成后关闭该窗口，再次${uiPageNames().openAgain}；如仍失败，请点击「联系客服」并将此提示发送给客服。`

export class MacosTerminalNotStartedError extends Error {
  /** How long the launcher was waited for, for the log. */
  readonly waitedMs: number

  constructor(waitedMs: number) {
    super(macosTerminalNotStartedMessage)
    this.name = 'MacosTerminalNotStartedError'
    this.waitedMs = waitedMs
  }
}

export interface MacosTerminalLaunchOptions {
  /** 只给测试缩短等待；缺省 20 秒、每 0.1 秒看一次。 */
  waitMs?: number
  pollIntervalMs?: number
}
// `open -a Terminal` hands the name to LaunchServices, whose per-user registry decides
// which bundle answers to it, so a same-named app could stand in (I14 on macOS, #57).
// The minimum is macOS 13, where Terminal always lives here on the sealed system
// volume, so there is no fallback, least of all one back to the name.
const macosTerminalApplicationPath = '/System/Applications/Utilities/Terminal.app'
const persistedTerminalEnvironmentKeys = new Set([
  'HOME',
  'PATH',
  'CODEX_HOME',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_MODEL',
  // 让 Claude Code / Gemini CLI 也认公司或安全软件装进钥匙串的证书（system-certificate-trust.ts）。
  'NODE_USE_SYSTEM_CA',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'TERM',
  'COLORTERM',
  // FORCE_COLOR、CLICOLOR_FORCE 不往窗口里写（D74）：它们让 AI 跑的命令接管道也输出颜色控制码。
  // 客户自己在 ~/.zshrc 里设的，登录 shell 读过以后照旧在，不去动。
  'NO_COLOR',
  'NODE_DISABLE_COLORS',
  'CLICOLOR',
])
// export、unset 后面的名字不带引号写进启动脚本，所以只收普通的变量名。
const environmentKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/

function isAbsolutePath(value: string): boolean {
  return Boolean(value) && !value.includes('\0') && path.isAbsolute(value)
}

function scheduleLauncherCleanup(
  cleanup: () => Promise<void>,
  delayMs: number,
): void {
  const timer = setTimeout(() => {
    void cleanup().catch(() => undefined)
  }, delayMs)
  timer.unref()
}

/**
 * Returns fixed macOS discovery locations without consulting shell startup files.
 *
 * The system directories come before any writable one. Every command this app
 * resolves that macOS actually ships — git and python3 — is then taken from the
 * SIP-protected copy rather than from whatever a user-scoped directory happens to
 * offer under that name. Nothing else regresses: node, npm, npx and the four CLIs
 * do not exist under /usr/bin at all, so they still fall through to the locations
 * they are installed in.
 *
 * `additionalPaths` stays first because callers pass an exact directory they already
 * resolved, which is a stronger statement than any of the guesses below it.
 *
 * This is ordering only. Whether a resolved file may then be executed is a separate
 * decision, made in darwin-path-trust.ts.
 */
export function darwinCommandPathCandidates(
  baseEnv: NodeJS.ProcessEnv = process.env,
  additionalPaths: readonly string[] = [],
  homeDirectory = baseEnv.HOME?.trim() || os.homedir(),
): string[] {
  const inheritedPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ''
  return [
    ...additionalPaths,
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    managedNpmBinDirectory({ ...baseEnv, HOME: homeDirectory }, 'darwin'),
    path.join(homeDirectory, '.grok', 'bin'),
    path.join(homeDirectory, '.local', 'bin'),
    path.join(homeDirectory, '.volta', 'bin'),
    path.join(homeDirectory, '.cargo', 'bin'),
    path.join(homeDirectory, '.npm-global', 'bin'),
    path.join(homeDirectory, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...inheritedPath.split(path.delimiter),
    // 本软件代下的 Node.js 排在最后：客户自己装过（Homebrew、官网安装包、nvm）
    // 的那份先被找到，这一份只在他什么都没有时才顶上（第十六批 2）。他那份太旧时，
    // 本软件自己干活另把这一份经 additionalPaths 排到最前（第三十四批 A，
    // macos-node-runtime.ts 的 resolveDarwinPreferredNodeDirectory）。交给工具的终端不用这个顺序：
    // 客户登录 shell 的 PATH 在前，这里的只补在后面（buildMacosAppendedPathLines，D73）。
    managedNodeRuntimeBinDirectory({ ...baseEnv, HOME: homeDirectory }, 'darwin'),
  ]
}

// 键和 stale-proxy-environment.ts 的 staleProxyVariableNames 一一对应：那边加减一个名字，这里不跟着改就编译不过。
const shellProxyVariables: Record<StaleProxyVariableName, true> = {
  HTTP_PROXY: true,
  HTTPS_PROXY: true,
  ALL_PROXY: true,
}

// 认的写法和 parseLoopbackProxyTarget 一样：可带协议、用户名密码和后面的路径，主机只认
// localhost、127.x.x.x、[::1]，端口必须写出来。拿转成小写的值来比。那边的 URL 解析还会把
// 127.1、[0:0:0:0:0:0:0:1] 这类简写还原成本机地址，这里不认，照旧带上。
const loopbackProxyPattern = '^[[:space:]]*([a-z][a-z0-9+.-]*://)?([^/?#]*@)?'
  + '(localhost|127\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}|\\[::1])'
  + ':0*([0-9]{1,5})([/?#].*)?[[:space:]]*$'

/**
 * 「终端」开新窗口时先起客户自己的登录 shell，读过 ~/.zprofile、~/.zshrc 才跑这份启动脚本，
 * 那里 export 的代理会一路带给工具；本软件是从访达、程序坞打开的，自己的环境里看不到它们。
 * 照教程写进 ~/.zshrc 的 `export https_proxy=http://127.0.0.1:7890` 还在、代理软件却没开时，
 * 从这里打开的工具就全连不上（第三十四批 B）。
 *
 * 所以在脚本里现判，规则照 Windows、Linux 那边（stale-proxy-environment.ts，第十六批 5）：
 * 只看这三个名字，只管指向本机、写了端口的，连不上的这一次 unset；连得上的、指向别的机器的、
 * 写法认不出的一律不动。客户的 ~/.zshrc 一个字不改，他自己开的终端照旧。
 *
 * 和那边不同的地方：大写小写各算一个变量、各判各的，macOS 上它们本来就是两个变量，去掉没开的
 * 那个，开着的那个照旧给工具用。探测用系统自带的 nc，最多等 1 秒（-G 以秒为单位；127.0.0.1、::1
 * 上的端口不是当场连上就是当场被拒，用不了这么久）。
 *
 * 探不了的时候宁可不动：nc 不在、正则模块载不进来时整段跳过；nc 连不上时本来一声不吭，它要是
 * 自己报了错（不认这几个参数、认不出地址），说明是探测本身出了问题，这个目标这次照旧带上。中途
 * 出任何错都只当没探，所以在函数里关掉 errexit、允许取没设的变量，返回时 zsh 自己把选项换回来；
 * 整段的错误输出也丢掉，不往客户的终端里打英文。
 */
export function buildMacosClosedProxyGuard(probeExecutable = '/usr/bin/nc'): string[] {
  const names = Object.keys(shellProxyVariables).flatMap((name) => [name, name.toLowerCase()])
  const probe = quotePosixArgument(probeExecutable)
  return [
    '() {',
    '  setopt localoptions noerrexit unset',
    `  [[ -x ${probe} ]] && zmodload zsh/regex 2>/dev/null || return 0`,
    '  local name value host port target address failure MATCH MBEGIN MEND',
    '  local -a match mbegin mend addresses',
    '  local -A reach',
    `  local pattern=${quotePosixArgument(loopbackProxyPattern)}`,
    `  for name in ${names.join(' ')}; do`,
    '    value=${(P)name}',
    '    [[ ${#value} -le 2048 && ${(L)value} =~ $pattern ]] || continue',
    '    host=${match[3]} port=$(( 10#${match[4]} ))',
    '    (( port >= 1 && port <= 65535 )) || continue',
    '    target=$host:$port',
    '    if [[ -z ${reach[$target]} ]]; then',
    // localhost 两个地址都试，一个连得上就算开着：代理多半只听 127.0.0.1（同 probeLoopbackProxy）。
    '      case $host in',
    '        localhost) addresses=(127.0.0.1 ::1) ;;',
    "        '[::1]') addresses=(::1) ;;",
    '        *) addresses=($host) ;;',
    '      esac',
    '      reach[$target]=closed',
    '      for address in $addresses; do',
    // 只留 nc 的错误输出：连不上时它不出声，出了声就是探测本身的问题。
    `        if failure=$(${probe} -z -n -G 1 $address $port 2>&1 </dev/null >/dev/null); then`,
    '          reach[$target]=open',
    '          break',
    '        fi',
    '        [[ -n $failure ]] && reach[$target]=unknown',
    '      done',
    '    fi',
    '    [[ ${reach[$target]} == closed ]] && unset $name',
    '  done',
    '  return 0',
    '} 2>/dev/null',
  ]
}

export const macosCodexShellNoProxy = 'XINGMANG_CODEX_SHELL_NO_PROXY'

/**
 * macOS 上代理和 NO_PROXY 都写在客户的 ~/.zshrc 里，本软件看不到，由启动脚本接在后面（同 buildMacosClosedProxyGuard）。
 * 脚本开着 `set -u`，没设过的变量要写成 `${名字:+…}`。
 */
export function buildMacosRelayNoProxyLines(hosts: readonly string[], codexRelayDotenv = false): string[] {
  if (!hosts.length) return []
  return [
    // 只把原来的例外交给 .env 展开；线路由文件自己给，换线时不会再带回上一次的地址。
    ...(codexRelayDotenv ? [`export ${macosCodexShellNoProxy}="\${NO_PROXY:+,$NO_PROXY}\${no_proxy:+,$no_proxy}"`] : []),
    `export NO_PROXY="\${NO_PROXY:+$NO_PROXY,}\${no_proxy:+$no_proxy,}"${quotePosixArgument(hosts.join(','))}`,
    'export no_proxy="$NO_PROXY"',
  ]
}

/**
 * 交给工具的 PATH 不再整份换成本软件那份（D73）。「终端」先起客户的登录 shell，读过 ~/.zprofile、
 * ~/.zshrc 才跑启动脚本，这时的 PATH 里有他用 nvm、pyenv、conda、Homebrew 装的 node、python；
 * 原样留在前面，本软件找程序用的目录（darwinCommandPathCandidates）只把还没有的补在后面，
 * 客户什么都没装时照旧找得到 git、代下的 Node.js 这些。
 *
 * 工具本身是按核对过的绝对路径起的，不靠 PATH，照旧是本软件那份；#38 定的 /usr/bin 排最前只管
 * 本软件自己找程序，不管这里。
 *
 * 比较按整段原文，不展开 ~、不去掉末尾的斜杠：写法差一点的算两段，多补的一段排在后面，不改变谁先被找到。
 * 目录名写成单引号字面量，case 里的变量加了双引号，路径里的 `*`、`[` 只按字面比较。循环放在 zsh 的
 * 匿名函数里，循环变量是 local，不会带给工具。
 */
export function buildMacosAppendedPathLines(appPath: string): string[] {
  const entries = [...new Set(appPath.split(path.posix.delimiter).filter(Boolean))]
  return [
    ...(entries.length
      ? [
          '() {',
          '  local entry',
          `  for entry in ${entries.map(quotePosixArgument).join(' ')}; do`,
          '    case ":${PATH-}:" in',
          '      *":$entry:"*) ;;',
          '      *) PATH="${PATH:+$PATH:}$entry" ;;',
          '    esac',
          '  done',
          '}',
        ]
      : []),
    'export PATH',
  ]
}

/** Builds the short-lived zsh launcher that Terminal executes. */
export function buildMacosTerminalScript(plan: MacosTerminalScriptPlan): string {
  if (!isAbsolutePath(plan.executable)) throw new TypeError('executable must be an absolute path')
  if (!isAbsolutePath(plan.workspace)) throw new TypeError('workspace must be an absolute path')
  if (!isAbsolutePath(plan.launcherPath)) throw new TypeError('launcher path must be an absolute path')
  if (plan.argv.some((argument) => argument.includes('\0'))) {
    throw new TypeError('argv must not contain NUL bytes')
  }
  const environmentEntries = Object.entries(plan.env)
  for (const [key, value] of environmentEntries) {
    // 只查真要写进脚本的那几个，同 Linux（linux-terminal.ts 的 exportedEnvironment）：名单外的名字
    // 不会写进去，从终端里起星芒时带进来的 `BASH_FUNC_x%%`、别的软件 launchctl setenv 塞的怪名字
    // 留在「终端」自己的环境里，不该挡住打开（深查 Shell差异 SH-11）。名单上的名字都是合规的变量名。
    if (!persistedTerminalEnvironmentKeys.has(key)) continue
    if (value?.includes('\0')) throw new TypeError(`environment value for ${key} must not contain NUL bytes`)
  }
  const clearedEnvironmentKeys = plan.clearedEnvironmentKeys ?? []
  for (const key of clearedEnvironmentKeys) {
    if (!environmentKeyPattern.test(key)) {
      throw new TypeError(`invalid environment key: ${key}`)
    }
  }
  for (const requiredKey of ['HOME', 'PATH'] as const) {
    if (!plan.env[requiredKey]?.trim()) {
      throw new TypeError(`environment ${requiredKey} is required`)
    }
  }
  const shellMaintainedEnvironmentKeys = new Set(['PWD', 'OLDPWD', 'SHLVL', '_'])
  const environmentExports = environmentEntries
    .filter((entry): entry is [string, string] => (
      entry[1] !== undefined
      && persistedTerminalEnvironmentKeys.has(entry[0])
      && !shellMaintainedEnvironmentKeys.has(entry[0])
      // PATH 不整份覆盖，接在客户登录 shell 那份后面补（buildMacosAppendedPathLines，D73）。
      && entry[0] !== 'PATH'
    ))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `export ${key}=${quotePosixArgument(value)}`)

  return [
    '#!/bin/zsh -f',
    'set -eu',
    `rm -f -- ${quotePosixArgument(plan.launcherPath)}`,
    `rmdir -- ${quotePosixArgument(path.dirname(plan.launcherPath))} 2>/dev/null || true`,
    // cd 失败时 set -e 只会留下一句英文就结束；受保护文件夹通常能进、读不出，所以进去后
    // 再用 ls 试读一次，读不到就说清楚去哪开权限，不启动工具（启动了也什么都看不到）。
    // ls 写绝对路径：这时 PATH 还没导出。只输出固定文案，不引入外部输入。
    `if ! cd -- ${quotePosixArgument(plan.workspace)} 2>/dev/null; then`,
    ...macosFolderAccessHintLines.unreachable.map((line) => `  print -r -- ${quotePosixArgument(line)}`),
    '  exit 1',
    'fi',
    'if ! /bin/ls -A -- . >/dev/null 2>&1; then',
    ...macosFolderAccessHintLines.unreadable.map((line) => `  print -r -- ${quotePosixArgument(line)}`),
    '  exit 1',
    'fi',
    // ~/.zshrc 里设的 ANTHROPIC_API_KEY 这类变量会盖过星芒写的配置，这一次不带给工具（已知45）；
    // 星芒自己要给的值紧接着在下面写回去。
    ...(clearedEnvironmentKeys.length ? [`unset ${clearedEnvironmentKeys.join(' ')}`] : []),
    ...environmentExports,
    ...buildMacosAppendedPathLines(plan.env.PATH ?? ''),
    // ~/.zshrc 里留着、却已经没开的本机代理，这一次不带给工具（第三十四批 B）。
    ...buildMacosClosedProxyGuard(),
    // 代理开着却不转发星芒时，工具照样直接连得上星芒（relay-no-proxy.ts）。
    ...buildMacosRelayNoProxyLines(plan.noProxyHosts ?? [], plan.codexRelayDotenv),
    ...buildCliNotificationScopeLines(plan.cliNotificationScope),
    // 不再 exec：工具退出后还要留在这个脚本里补一句中文，告诉用户下一步。
    // set -e 下工具非零退出会直接结束脚本，所以用 || 接住退出码。trap 让 zsh
    // 在用户按 Ctrl+C 时不跟着工具一起被打断；它是 shell 函数处理器不是忽略，
    // 子进程照旧收到默认的 SIGINT 行为。只输出固定文案，不引入外部输入。
    "trap ':' INT",
    'cli_exit_code=0',
    `${[plan.executable, ...plan.argv].map(quotePosixArgument).join(' ')} || cli_exit_code=$?`,
    'print -r --',
    'if [ "$cli_exit_code" -eq 0 ]; then',
    ...cliExitHintLines.normal.map((line) => `  print -r -- ${quotePosixArgument(line)}`),
    'else',
    ...cliExitHintLines.unexpected.map((line) => `  print -r -- ${quotePosixArgument(line)}`),
    'fi',
    '',
  ].join('\n')
}

async function launcherConsumed(launcherPath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(launcherPath)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** 启动脚本第一行就把自己删掉（buildMacosTerminalScript）：它不见了，就是真跑起来了，同 Linux 的 waitForLauncher。 */
async function waitForLauncher(launcherPath: string, waitMs: number, pollIntervalMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  for (;;) {
    if (await launcherConsumed(launcherPath)) return true
    if (Date.now() >= deadline) return false
    await delay(pollIntervalMs)
  }
}

async function defaultCommandRunner(spec: CommandSpec, options: RunCommandOptions): Promise<unknown> {
  const { runCommand } = await import('./command-runner')
  return runCommand(spec, options)
}

/**
 * Creates an app-owned launcher, opens it in Terminal through runCommand, and waits
 * for the launcher to delete itself, its first line. `open` returning only says
 * Terminal took the file: the login shell may still swallow the line that runs it
 * (SH-3). A launcher that never ran is removed before reporting, so a window that
 * gets there late finds nothing to run rather than starting the tool after the app
 * has said it did not, as on Linux.
 */
export async function launchMacosTerminal(
  plan: MacosTerminalLaunchPlan,
  commandRunner: MacosCommandRunner = defaultCommandRunner,
  scheduleCleanup: MacosTerminalCleanupScheduler = scheduleLauncherCleanup,
  options: MacosTerminalLaunchOptions = {},
): Promise<void> {
  if (!isAbsolutePath(plan.executable)) throw new TypeError('executable must be an absolute path')
  if (!isAbsolutePath(plan.workspace)) throw new TypeError('workspace must be an absolute path')

  const baseDirectory = os.tmpdir()
  await cleanupStaleTerminalDirectoriesOnce(baseDirectory)
  // The pid is part of the name so the collector above can tell a directory whose
  // owner is gone from one still waiting out its cleanup delay.
  const directory = await fs.promises.mkdtemp(path.join(baseDirectory, terminalDirectoryPrefix()))
  const launcherPath = path.join(directory, 'launch.zsh')
  let launcherIdentity: LauncherIdentity | null = null
  try {
    await fs.promises.chmod(directory, 0o700)
    await writeLauncherAtomically(launcherPath, buildMacosTerminalScript({ ...plan, launcherPath }))
    launcherIdentity = await captureLauncherIdentity(directory, launcherPath)
    await commandRunner({
      executable: '/usr/bin/open',
      argv: ['-a', macosTerminalApplicationPath, launcherPath],
    }, {
      cwd: plan.workspace,
    })
    const waitMs = options.waitMs ?? terminalLauncherWaitMs
    if (!await waitForLauncher(launcherPath, waitMs, options.pollIntervalMs ?? terminalLauncherPollIntervalMs)) {
      // The catch below removes the launcher, only if it is still the file written here.
      throw new MacosTerminalNotStartedError(waitMs)
    }
    const cleanupIdentity = launcherIdentity
    scheduleCleanup(
      () => removeLauncherIfUnchanged(directory, launcherPath, cleanupIdentity),
      terminalLauncherCleanupDelayMs,
    )
  } catch (error) {
    if (launcherIdentity) {
      await removeLauncherIfUnchanged(directory, launcherPath, launcherIdentity)
    } else {
      // Recursive removal is confined to the directory this call just created with
      // mkdtemp, and is only reached before the launcher has an identity — so there
      // is nothing here worth preserving. A plain rmdir would fail on any partial
      // file left behind and leak the tree.
      await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  }
}
