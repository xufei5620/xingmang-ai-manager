import os from 'node:os'
import path from 'node:path'
import {
  antigravityGatewayVariableNames,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
} from './antigravity-gateway'
import {
  defaultLoginShell,
  fishConfigDirectory,
  loginFileExists,
  pathExists,
  planMacosShellProfileTarget,
  resolveMacosLoginShell,
  type MacosShellProfileTarget,
} from './macos-shell-profile'
import { managedProductRoot } from './managed-cli-paths'
import {
  appendSafeUtf8File,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  removeSafeDataFile,
  writeAtomicSafeUtf8File,
} from './safe-local-data'

// 0.2.25、0.2.26 在 Mac 上把 Antigravity 的网关设置写在产品目录里两个只有本人能读的文件（gateway.sh、gateway.fish），
// 登录 shell 的启动文件末尾加一段标记读它（yoyo 11-23 选的「写进用户环境变量」的对应）。2026-12-06 起改写进
// Antigravity 自己的设置文件（antigravity-config-file.ts）：程序坞打开的桌面端也读得到，这两个文件不再写，
// 只剩认出、撤掉旧的那一份（终端里 export 的四个变量逐项盖过设置文件，12-06 实测）。
//
// 启动文件那一段照旧加，只剩一件事：把 agy 所在的目录接到 PATH 最后，客户自己开的终端能直接敲 agy。
// 以前加的那一段还会读 gateway.sh，文件撤掉以后那一句什么都不做，客户的启动文件一个字不改写。

const settingsDirectoryName = 'Antigravity'
const posixSettingsFileName = 'gateway.sh'
const fishSettingsFileName = 'gateway.fish'
// 以前自己写的四行，再大就不是我们写的了。
const maximumSettingsBytes = 16 * 1024
// 手写的 .zprofile / .bash_profile 不会有几百 KB；再大就不是我们该去碰的文件了（同 macos-shell-profile.ts）。
const maximumProfileBytes = 512 * 1024

// 和「终端里能直接敲 claude」那一段分开标：两段各管各的，客户删了哪段都不影响另一段。
export const antigravityShellProfileMarker = '# >>> xingmang-ai-manager antigravity >>>'
const antigravityShellProfileEndMarker = '# <<< xingmang-ai-manager antigravity <<<'
const fishProfileFileName = 'xingmang-ai-manager-antigravity.fish'

// agy 官方装法放的位置（第十一轮实测：tar.gz 里那一个文件装成 ~/.local/bin/agy）。它自更新时只认这个位置，
// 所以星芒装到同一处；但不跑 `agy install`：那一步把目录加到 PATH 最前面，还会动配置文件里的 alias。
// 这里加在最后，客户自己排在前面的目录照旧优先。写成 $HOME 开头，客服念给客户听时看得懂。
const agyDirectoryWords = '$HOME/.local/bin'

export type AntigravityShellProfileOutcome = 'added' | 'present' | 'unsupported-shell' | 'skipped'

/**
 * The lines appended to ~/.zprofile, or to the file a bash login shell reads.
 * They put agy's folder at the end of PATH; the `case` guard keeps a nested
 * login shell, or a PATH that already has it, from listing it twice. The
 * gateway settings are not here: agy reads them from its own config file.
 */
export function buildAntigravityShellProfileBlock(): string {
  return [
    antigravityShellProfileMarker,
    '# 星芒AI管理工具加的：让新开的终端能直接敲 agy。不想要可以连同上下两行标记一起删掉。',
    'case ":$PATH:" in',
    `  *":${agyDirectoryWords}:"*) ;;`,
    `  *) export PATH="$PATH:${agyDirectoryWords}" ;;`,
    'esac',
    antigravityShellProfileEndMarker,
    '',
  ].join('\n')
}

/** The same for fish, in a conf.d file of its own (fish reads every file there). */
export function buildAntigravityFishProfile(): string {
  return [
    antigravityShellProfileMarker,
    '# 星芒AI管理工具加的：让新开的终端能直接敲 agy。不想要可以删掉这个文件。',
    `if not contains -- "${agyDirectoryWords}" $PATH`,
    `    set -gx PATH $PATH "${agyDirectoryWords}"`,
    'end',
    antigravityShellProfileEndMarker,
    '',
  ].join('\n')
}

/** What to append to `current` so it ends with the block; empty when the block is already there. */
export function planAntigravityShellProfileAppend(current: string | null): string {
  if (current?.includes(antigravityShellProfileMarker)) return ''
  const block = buildAntigravityShellProfileBlock()
  if (!current) return block
  // 客户文件最后一行没换行时，直接接上会把我们的第一行粘进他那一行里。
  return `${current.endsWith('\n') ? '\n' : '\n\n'}${block}`
}

/**
 * Reads back what the sh settings file an older version wrote holds. Only
 * lines shaped exactly as it wrote them (`export NAME='value'`) count;
 * anything else in the file is ignored rather than evaluated.
 */
export function parseAntigravityPosixSettingsFile(content: string): AntigravityEnvironmentValues {
  const values: AntigravityEnvironmentValues = {}
  for (const line of content.split(/\r?\n/)) {
    const match = /^export ([A-Z_]+)='([^']*)'$/.exec(line)
    if (!match) continue
    const name = antigravityGatewayVariableNames.find((candidate) => candidate === match[1])
    if (name) values[name] = match[2]
  }
  return values
}

export interface MacosAntigravityEnvironmentOptions {
  platform?: NodeJS.Platform
  homeDirectory?: string
  /** The user's login shell; defaults to the account record, not $SHELL, which a launcher may override. */
  loginShell?: string | null
  /** XDG_CONFIG_HOME is read from here, for fish. */
  env?: NodeJS.ProcessEnv
  /**
   * A startup file that could not be written: `~/.zprofile`, `fish/conf.d/…` and the like for the
   * log, and why. A dotfiles-managed ~/.zprofile that is a symlink, say, which I8 refuses rather
   * than follows. The block is a courtesy (agy is opened by its full path, and reads its settings
   * from its own file), so a refusal never fails the call.
   */
  skipped?: (displayPath: string, error: unknown) => void
}

// 只在 Mac 上调；字照旧，不出新字。
function assertMacos(platform: NodeJS.Platform): void {
  if (platform !== 'darwin') throw new Error('只有 macOS 上把 Antigravity 的设置写进终端的启动设置')
}

function resolveHomeDirectory(options: MacosAntigravityEnvironmentOptions): string {
  const homeDirectory = options.homeDirectory ?? os.homedir()
  if (!homeDirectory || !path.posix.isAbsolute(homeDirectory) || homeDirectory.includes('\0')) {
    throw new Error('未找到有效的 macOS 用户目录')
  }
  return homeDirectory
}

function settingsDirectory(homeDirectory: string): string {
  return path.posix.join(managedProductRoot({ HOME: homeDirectory }, 'darwin'), settingsDirectoryName)
}

async function appendShellProfileBlock(target: MacosShellProfileTarget, label: string): Promise<boolean> {
  const current = await readSafeUtf8File(target.filePath, label, maximumProfileBytes)
  const addition = planAntigravityShellProfileAppend(current)
  if (!addition) return false
  await appendSafeUtf8File(target.filePath, addition, label)
  return true
}

async function writeFishProfile(target: MacosShellProfileTarget, label: string): Promise<boolean> {
  const current = await readSafeUtf8File(target.filePath, label, maximumProfileBytes)
  if (current?.includes(antigravityShellProfileMarker)) return false
  if (current !== null) throw new Error(`${label}已被别的内容占用`)
  ensureSafeDataDirectory(path.posix.dirname(target.filePath), label)
  await writeAtomicSafeUtf8File(target.filePath, buildAntigravityFishProfile(), label, { mode: 0o644 })
  return true
}

function fishProfileTarget(fishDirectory: string): MacosShellProfileTarget {
  return {
    kind: 'fish',
    filePath: path.posix.join(fishDirectory, 'conf.d', fishProfileFileName),
    displayPath: `fish/conf.d/${fishProfileFileName}`,
  }
}

/**
 * Makes sure a terminal the user opens on their own finds agy: the block goes
 * at the end of the login shell's startup file (appended, never rewritten, so
 * whatever the user wrote there stays as it is), or in a conf.d file for fish.
 * A block an older version appended counts as there. Every file goes through
 * safe-local-data (I8); one that cannot be written goes to `skipped` and the
 * call answers 'skipped'. Answers only words, for the log.
 */
export async function ensureMacosAntigravityShellProfile(
  options: MacosAntigravityEnvironmentOptions = {},
): Promise<AntigravityShellProfileOutcome> {
  assertMacos(options.platform ?? process.platform)
  const homeDirectory = resolveHomeDirectory(options)
  const shell = resolveMacosLoginShell(options.loginShell === undefined ? defaultLoginShell() : options.loginShell)
  if (!shell) return 'unsupported-shell'
  const fishDirectory = fishConfigDirectory(options.env ?? process.env, homeDirectory)
  const target = shell === 'fish'
    ? fishProfileTarget(fishDirectory)
    : planMacosShellProfileTarget({ shell, homeDirectory, fishConfigDirectory: fishDirectory, exists: loginFileExists })
  // bash 可能落在三个文件里的任何一个，出错时日志得说清是哪一个。
  const label = `终端启动设置（${target.displayPath}）`
  let added: boolean
  try {
    added = target.kind === 'fish'
      ? await writeFishProfile(target, label)
      : await appendShellProfileBlock(target, label)
  } catch (error) {
    // 原因交给调用方记下，顺带的 fish 那份也不再试，下次装、打开命令行时会再试一次。
    options.skipped?.(target.displayPath, error)
    return 'skipped'
  }
  // 登录 shell 是 zsh、bash 但 fish 的设置文件夹在：他也用 fish，顺带给一份，写不进去只报给 skipped
  // （同 macos-shell-profile.ts 的 ensureMacosShellProfile）。
  let fishAdded = false
  if (target.kind !== 'fish' && pathExists(fishDirectory)) {
    const fishTarget = fishProfileTarget(fishDirectory)
    try {
      fishAdded = await writeFishProfile(fishTarget, `终端启动设置（${fishTarget.displayPath}）`)
    } catch (error) {
      options.skipped?.(fishTarget.displayPath, error)
    }
  }
  return added || fishAdded ? 'added' : 'present'
}

const legacyLabel = 'Antigravity 的设置'
const legacyHeader = '# 星芒AI管理工具写的 Antigravity 中转设置，每次在星芒里保存都会整份换掉，请不要手改。'
const legacyChanged = 'Antigravity 以前的设置已变化，请检查后重试'

/** Never execute a startup file or combine partial assignments from two different shells. */
function parseLegacyFile(content: string, fish: boolean): AntigravityEnvironmentValues {
  const lines = content.split(/\r?\n/)
  if (lines[0] === legacyHeader) lines.shift()
  if (lines.at(-1) === '') lines.pop()
  if (lines.length !== antigravityGatewayVariableNames.length) throw new Error(legacyChanged)
  const values: AntigravityEnvironmentValues = {}
  for (const line of lines) {
    const match = (fish ? /^set -gx ([A-Z_]+) '([^']+)'$/ : /^export ([A-Z_]+)='([^']+)'$/).exec(line)
    const name = match && antigravityGatewayVariableNames.find((key) => key === match[1])
    if (!name || values[name] !== undefined) throw new Error(legacyChanged)
    values[name] = match[2]
  }
  return values
}

async function readLegacyFiles(directory: string, expected?: AntigravityEnvironmentValues) {
  const files: { filePath: string; content: string }[] = []
  let values = expected
  for (const name of [posixSettingsFileName, fishSettingsFileName]) {
    const filePath = path.posix.join(directory, name)
    const content = await readSafeUtf8File(filePath, legacyLabel, maximumSettingsBytes)
    if (content === null) continue
    const parsed = parseLegacyFile(content, name === fishSettingsFileName)
    if (values && antigravityGatewayVariableNames.some((key) => parsed[key] !== values?.[key])) throw new Error(legacyChanged)
    values = parsed
    files.push({ filePath, content })
  }
  return { files, values: values ?? {} }
}

/** Either file can be the only survivor. The values carry the key (I3). */
export async function readMacosAntigravityEnvironment(
  options: Pick<MacosAntigravityEnvironmentOptions, 'platform' | 'homeDirectory'> = {},
): Promise<AntigravityEnvironmentValues> {
  assertMacos(options.platform ?? process.platform)
  const directory = settingsDirectory(resolveHomeDirectory(options))
  return (await readLegacyFiles(directory)).values
}

/**
 * Removes both settings files an older version wrote: once their values have
 * moved to Antigravity's own config file, or for a user who went back to their
 * own Google account. The block in the login shell's startup file stays where
 * it is: it still puts agy on PATH, and the old one reads the settings file
 * only when it is there, so a new terminal simply exports nothing. Nothing in
 * the user's own files is rewritten. Each file goes through safe-local-data
 * (I8): one that is a link or has another name is refused, not followed.
 * Answers removed when either file was there.
 */
export async function clearMacosAntigravityEnvironment(
  options: Pick<MacosAntigravityEnvironmentOptions, 'platform' | 'homeDirectory'> & { expected?: AntigravityEnvironmentValues } = {},
): Promise<AntigravityEnvironmentClearOutcome> {
  assertMacos(options.platform ?? process.platform)
  const directory = settingsDirectory(resolveHomeDirectory(options))
  const { files } = await readLegacyFiles(directory, options.expected)
  let removed = false
  for (const { filePath, content } of files) {
    if (!assertSafeDataFile(filePath, legacyLabel)) continue
    if (await readSafeUtf8File(filePath, legacyLabel, maximumSettingsBytes) !== content) throw new Error(legacyChanged)
    await removeSafeDataFile(filePath, legacyLabel)
    removed = true
  }
  return removed ? 'removed' : 'unchanged'
}
