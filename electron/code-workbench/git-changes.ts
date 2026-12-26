import { createHash } from 'node:crypto'
import path from 'node:path'
import { readBoundedFile } from '../bounded-file'
import { CommandRunnerError, findExecutable, runCommand, trustedCommandEnvironment } from '../command-runner'
import { inspectCommandLineToolsShim, isMacOsCommandLineToolsShim } from '../macos-command-line-tools'
import {
  CODE_WORKBENCH_LIMITS as limits, type CodeWorkbenchChangedFile, type CodeWorkbenchChanges,
} from '../ui-bridge/core/code-workbench-contract'
import { describeNewFile, parseFileDiff, parseNames, splitPatch, unquoteName, type DiffEntry, type FileDiff } from './diff-text'

export type ProjectChange = Omit<CodeWorkbenchChangedFile, 'viewed'>
export type ProjectChanges =
  | { readonly status: 'ready'; readonly files: readonly ProjectChange[]; readonly truncated: boolean }
  | Extract<CodeWorkbenchChanges, { status: 'unsupported' }>

export interface ProjectChangesOptions {
  /**
   * 以管理员身份运行时是 false。那时项目文件夹里的 Git 设置是普通权限的程序也能改的，
   * 先查一遍再运行，中间仍有空当，所以干脆不运行。
   */
  readonly allowed: () => boolean
  readonly findGit?: () => Promise<string | null>
  readonly env?: NodeJS.ProcessEnv
}

const timeoutMs = 20_000
const maxPatchBytes = 2 * 1024 * 1024
const maxListBytes = 1024 * 1024
const maxNewFileBytes = 512 * 1024
const maxNewFilesBytes = 4 * 1024 * 1024
const nothing = process.platform === 'win32' ? 'NUL' : '/dev/null'

async function findUsableGit(): Promise<string | null> {
  const git = await findExecutable('git')
  // 没装命令行开发者工具的 Mac 上跑这个空壳会弹系统对话框。
  if (!isMacOsCommandLineToolsShim(git)) return git
  return git && await inspectCommandLineToolsShim(git) === 'usable' ? git : null
}

function gitEnvironment(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return {
    ...trustedCommandEnvironment(env),
    // Only the settings of the repository itself are left, and those are
    // neutralised one by one below.
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nothing, GIT_CONFIG_COUNT: '0',
    // Looking at changes must neither prompt, nor lock the index an AI is
    // using, nor fetch what a partial clone left out: a fetch runs whatever
    // transport the repository names.
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'Never',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', LC_ALL: 'C',
  }
}

/**
 * A repository carries its own settings, and several of them name a command
 * that even a read-only git runs. None of these may take effect: whoever wrote
 * the folder (a download, an AI) would otherwise run code because the customer
 * looked at a list. The names given to filters and protocols are free text, so
 * those are collected first, see `neutralise`.
 */
function fixedSettings(projectPath: string): string[] {
  return [
    'core.fsmonitor=false', `core.hooksPath=${nothing}`, `core.attributesFile=${nothing}`, 'core.sshCommand=false', 'core.askPass=',
    'credential.helper=', 'protocol.allow=never', 'diff.external=', 'submodule.recurse=false', 'diff.submodule=short',
    // The rest is about the answer: names as they are, and line endings that
    // differ only because of a setting we do not read must not count.
    'core.quotePath=false', 'core.longpaths=true', 'core.autocrlf=input', 'core.safecrlf=false', 'diff.autoRefreshIndex=true',
    // Folders on another drive often belong to another account. The customer
    // picked this very folder, so git may read it. One above it stays refused.
    `safe.directory=${projectPath.replaceAll('\\', '/')}`,
  ]
}

const namedSetting = /^(filter|protocol)\.(.*)\.[^.]+$/

/**
 * Overrides for every filter and protocol the repository gives a name. Throws
 * when a name is unusual enough that its override might miss: `-c` splits at
 * the first `=`, and the command runner hides what looks like a secret.
 */
export function neutralise(names: readonly string[]): string[] {
  const settings = new Set<string>()
  for (const entry of names) {
    const [, section, name] = namedSetting.exec(entry) ?? []
    // `protocol.allow` and the like belong to no filter or protocol in particular.
    if (section === undefined) continue
    if (!/^[\w .+-]+$/.test(name)) throw new Error('项目的 Git 设置里有无法处理的名字')
    if (section === 'protocol') settings.add(`protocol.${name}.allow=never`)
    else for (const value of ['clean=', 'smudge=', 'process=', 'required=false']) settings.add(`filter.${name}.${value}`)
  }
  return [...settings]
}

/** 清单里的名字拼回路径之前再看一眼，只收项目文件夹里面的。 */
function isInside(name: string): boolean {
  return name !== '' && !path.isAbsolute(name) && !name.split(/[\\/]/).includes('..')
}

function identify({ name, kind }: DiffEntry, content: string | Buffer): string {
  return createHash('sha256').update(`${kind}\0${name}\0`).update(content).digest('hex').slice(0, 32)
}

function describe(entry: DiffEntry, content: string | Buffer, diff: FileDiff): ProjectChange {
  const { added, removed, lines, truncated, binary } = diff
  return {
    changeId: identify(entry, content), name: entry.name, kind: entry.kind, added, removed, lines,
    ...(truncated ? { truncated } : {}), ...(binary ? { hidden: 'binary' as const } : {}),
  }
}

function hide(entry: DiffEntry, hidden: NonNullable<ProjectChange['hidden']>): ProjectChange {
  return { changeId: identify(entry, hidden), name: entry.name, kind: entry.kind, added: 0, removed: 0, lines: [], hidden }
}

function isOverLimit(error: unknown): error is CommandRunnerError {
  return error instanceof CommandRunnerError && error.code === 'OUTPUT_LIMIT'
}

/** 跟项目自己的版本记录比，看改了哪些文件。只读，不联网，不运行项目里指定的任何命令。 */
export function createProjectChangesReader(options: ProjectChangesOptions) {
  const env = () => gitEnvironment(options.env)

  return async function readProjectChanges(projectPath: string, signal: AbortSignal): Promise<ProjectChanges> {
    if (!options.allowed()) return { status: 'unsupported', reason: 'elevated' }
    const executable = await (options.findGit ?? findUsableGit)()
    if (!executable) return { status: 'unsupported', reason: 'git-missing' }
    const settings = fixedSettings(projectPath)

    async function git(argv: readonly string[], maxOutputBytes: number, acceptedExitCodes: readonly number[] = [0]) {
      signal.throwIfAborted()
      return runCommand({
        executable: executable!,
        argv: ['--no-optional-locks', '--no-pager', '-C', projectPath, ...settings.flatMap((setting) => ['-c', setting]), ...argv],
      }, {
        // Never start a program with the project as its working directory:
        // Windows looks there for libraries.
        cwd: path.dirname(executable!), env: env(), timeoutMs, maxOutputBytes, acceptedExitCodes, signal,
      })
    }

    const inside = await git(['rev-parse', '--is-inside-work-tree'], maxListBytes, [0, 128])
    if (inside.stdout.trim() !== 'true') return { status: 'unsupported', reason: 'no-history' }

    // A name cannot contain a line break. Everything else must have come
    // through the command runner untouched, or an override would miss.
    const named = await git(['config', '--includes', '--name-only', '--get-regexp', '^(filter|protocol)\\.'], maxListBytes, [0, 1])
    if (Buffer.byteLength(named.stdout) + Buffer.byteLength(named.stderr) !== named.outputBytes) throw new Error('项目的 Git 设置读不完整')
    settings.push(...neutralise(named.stdout.split('\n').filter(Boolean)))

    // 一次都没保存过版本的项目，跟空的比。
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], maxListBytes, [0, 1])
    const base = head.stdout.trim() || (await git(['hash-object', '-t', 'tree', '--stdin'], maxListBytes)).stdout.trim()

    const compare = [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all', '--relative',
    ]
    let files: ProjectChange[]
    let truncated = false
    try {
      const patch = await git([...compare, '--patch-with-raw', '--unified=3', base, '--', '.'], maxPatchBytes)
      files = splitPatch(patch.stdout).map(({ section, ...entry }) => section === null ? hide(entry, 'unreadable') : describe(entry, section, parseFileDiff(section)))
    } catch (error) {
      if (!isOverLimit(error)) throw error
      // 改得太多，一次给不完：只列名字。
      files = parseNames((await git([...compare, '--raw', base, '--', '.'], maxListBytes)).stdout).map((entry) => hide(entry, 'too-large'))
    }

    let listed: string
    try {
      listed = (await git(['ls-files', '--others', '--exclude-standard', '--', '.', ':(exclude,glob)**/node_modules/**'], maxListBytes)).stdout
    } catch (error) {
      if (!isOverLimit(error)) throw error
      truncated = true
      // 最后一个名字可能只有半截。
      listed = error.stdout.slice(0, error.stdout.lastIndexOf('\n') + 1)
    }
    const added = listed.split('\n').map(unquoteName).filter(isInside)
    const room = Math.max(0, limits.maxChangedFiles - files.length)
    let remaining = maxNewFilesBytes
    for (const name of added.slice(0, room)) {
      signal.throwIfAborted()
      const entry: DiffEntry = { name, kind: 'added' }
      if (remaining <= 0) {
        files.push(hide(entry, 'too-large'))
        continue
      }
      try {
        const content = await readBoundedFile(path.join(projectPath, name), maxNewFileBytes, '新文件')
        remaining -= content.length
        files.push(content.subarray(0, 8_000).includes(0)
          ? { ...hide(entry, 'binary'), changeId: identify(entry, content) }
          : describe(entry, content, describeNewFile(content.toString('utf8'))))
      } catch {
        // 太大、是链接、正被占用：照样列出来，只是看不了内容。
        files.push(hide(entry, 'unreadable'))
      }
    }
    truncated ||= files.length > limits.maxChangedFiles || added.length > room
    return { status: 'ready', truncated, files: files.slice(0, limits.maxChangedFiles).sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')) }
  }
}

export type ProjectChangesReader = ReturnType<typeof createProjectChangesReader>
