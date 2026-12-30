import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { inspectBoundedOriginal, MultipleLinksError, readBoundedFile } from '../bounded-file'
import { findExecutable, readGitChangesOutput, runCommand, trustedCommandEnvironment } from '../command-runner'
import { isDarwinForeignWritablePath } from '../darwin-path-trust'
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

async function findUsableGit(signal: AbortSignal) {
  const git = await findExecutable('git')
  // 没装命令行开发者工具的 Mac 上跑这个空壳会弹系统对话框。
  if (!git || !isMacOsCommandLineToolsShim(git)) return { executable: git }
  const state = await inspectCommandLineToolsShim(git, { signal })
  if (state === 'usable') return { executable: git }
  for (const name of ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/local/git/bin/git']) {
    signal.throwIfAborted()
    const alternative = await findExecutable(name)
    if (!alternative || isDarwinForeignWritablePath(alternative)) continue
    const real = await fs.promises.realpath(alternative).catch(() => null)
    if (real && !isMacOsCommandLineToolsShim(real)) return { executable: alternative }
  }
  return { executable: null, licensePending: state === 'license-pending' }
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

function hide(entry: DiffEntry, hidden: NonNullable<ProjectChange['hidden']>, identity?: string | Buffer): ProjectChange {
  // 完全读不到的文件没法证明还是上次那份，不能只凭同名沿用已查看。
  const changeId = identify(entry, identity ?? randomUUID())
  return { changeId, name: entry.name, kind: entry.kind, added: 0, removed: 0, lines: [], hidden }
}

interface GitOutput {
  readonly text: string
  readonly truncated: boolean
}

function completeLines(output: GitOutput): string {
  return output.truncated ? output.text.slice(0, output.text.lastIndexOf('\n') + 1) : output.text
}

function describePatch({ section, ...entry }: DiffEntry & { readonly section: string | null }): ProjectChange {
  if (section === null) return hide(entry, 'unreadable')
  if (section.includes('\ufffd')) return hide(entry, 'encoding')
  return describe(entry, section, parseFileDiff(section))
}

/** 多批加起来仍只留一份预览的大小。只在装不下时缩短长预览，行数和改动编号照全篇算。 */
function limitPreviews(files: ProjectChange[], fileCount: number): void {
  const share = Math.floor(maxPatchBytes / fileCount)
  for (const [index, file] of files.entries()) {
    let left = share
    const cut = file.lines.findIndex(({ text }) => {
      left -= Buffer.byteLength(text) + 1
      return left < 0
    })
    if (cut >= 0) files[index] = { ...file, lines: file.lines.slice(0, cut), truncated: true }
  }
}

/** 通常只跑一次。超限时只认前面的完整清单行，不把截断的补丁当作完整改动。 */
async function trackedChanges(patch: (paths: string[]) => Promise<GitOutput>) {
  const all = await patch(['.'])
  if (!all.truncated) {
    const entries = splitPatch(all.text)
    return { files: entries.slice(0, limits.maxChangedFiles).map(describePatch), truncated: entries.length > limits.maxChangedFiles }
  }

  const end = all.text.indexOf('\n\n')
  const names = parseNames(end < 0 ? completeLines(all) : all.text.slice(0, end + 1))
  const visible = names.slice(0, limits.maxChangedFiles)
  const files: ProjectChange[] = []
  let previewBytes = 0
  // Bisect only the batches that overflow. Literal pathspecs keep brackets,
  // leading dashes and Git's own pathspec magic from selecting other files.
  async function collect(batch: readonly DiffEntry[], overflow = false): Promise<void> {
    if (!batch.length) return
    const paths = batch.map(({ name }) => ':(literal)' + name)
    // Leave room for Git settings and quoting on Windows.
    if (!overflow && (paths.length === 1 || paths.join(' ').length <= 12_000)) {
      const result = await patch(paths)
      if (!result.truncated) {
        const wanted = new Set(batch.map(({ name }) => name))
        const next = splitPatch(result.text).filter(({ name }) => wanted.has(name)).map(describePatch)
        if (previewBytes <= maxPatchBytes) {
          for (const file of next) for (const line of file.lines) previewBytes += Buffer.byteLength(line.text) + 1
          if (previewBytes > maxPatchBytes) limitPreviews(files, visible.length)
        }
        if (previewBytes > maxPatchBytes) limitPreviews(next, visible.length)
        // A short substring alone can keep the entire original patch alive.
        files.push(...structuredClone(next))
        return
      }
    }
    if (batch.length === 1) {
      files.push(hide(batch[0], 'too-large'))
      return
    }
    const mid = Math.floor(batch.length / 2)
    await collect(batch.slice(0, mid))
    await collect(batch.slice(mid))
  }
  await collect(visible, true)
  return { files, truncated: names.length > limits.maxChangedFiles || end < 0 }
}

/** 不为「已查看」突破预览上限。没有补丁内容时另核对文件标识、大小和两个时间戳。 */
async function markHiddenChanges(files: ProjectChange[], projectPath: string, base: string, signal: AbortSignal): Promise<void> {
  for (const [index, file] of files.entries()) {
    if (!file.hidden || file.hidden === 'binary' || !isInside(file.name)) continue
    signal.throwIfAborted()
    try {
      const identity = file.kind === 'deleted' ? '' : (await inspectBoundedOriginal(path.join(projectPath, file.name), '改动文件')).identity
      files[index] = hide(file, file.hidden, base + '\0' + identity)
    } catch {
      // 文件已被替换或无法核对，保留本次临时编号。
    }
  }
}

/** 先让小文件拿到完整的行数和预览。展示仍按文件名排序，不让排在前面的大文件用完总量。 */
async function newFileChanges(projectPath: string, names: readonly string[], signal: AbortSignal): Promise<ProjectChange[]> {
  const files: ProjectChange[] = []
  const pending: { entry: DiffEntry; filePath: string; size: number; identity: string; order: number }[] = []
  async function inspect(name: string, order: number) {
    signal.throwIfAborted()
    const entry: DiffEntry = { name, kind: 'added' }
    const filePath = path.join(projectPath, name)
    try {
      const { size, identity } = await inspectBoundedOriginal(filePath, '新文件')
      if (size > maxNewFileBytes) files.push(hide(entry, 'too-large', identity))
      else pending.push({ entry, filePath, size, identity, order })
    } catch (error) {
      files.push(hide(entry, error instanceof MultipleLinksError ? 'linked' : 'unreadable'))
    }
  }
  const batch = 8
  for (let i = 0; i < names.length; i += batch) {
    await Promise.all(names.slice(i, i + batch).map((name, offset) => inspect(name, i + offset)))
  }
  signal.throwIfAborted()

  let remaining = maxNewFilesBytes
  // 同样大小仍按原来 Git 清单的顺序分配，不能让磁盘读完的先后决定谁有预览。
  pending.sort((a, b) => a.size - b.size || a.order - b.order)
  const guard = { originalPath: true, asyncIdentity: true, assertCurrent: () => signal.throwIfAborted() } as const
  for (const { entry, filePath, size, identity } of pending) {
    signal.throwIfAborted()
    if (size > remaining) {
      files.push(hide(entry, 'preview-limit', identity))
      continue
    }
    // 先扣再读，读到一半出错也不能把已经读过的字节再分给别的文件。
    remaining -= size
    try {
      const content = size === 0 ? Buffer.alloc(0) : await readBoundedFile(filePath, size, '新文件', guard)
      if (content.subarray(0, 8_000).includes(0)) files.push(hide(entry, 'binary', content))
      else if (!isUtf8(content)) files.push(hide(entry, 'encoding', content))
      else files.push(describe(entry, content, describeNewFile(content.toString('utf8'))))
    } catch (error) {
      signal.throwIfAborted()
      files.push(hide(entry, error instanceof MultipleLinksError ? 'linked' : 'unreadable'))
    }
  }
  return files
}

/** 跟项目自己的版本记录比，看改了哪些文件。只读，不联网，不运行项目里指定的任何命令。 */
export function createProjectChangesReader(options: ProjectChangesOptions) {
  return async function readProjectChanges(projectPath: string, signal: AbortSignal): Promise<ProjectChanges> {
    if (!options.allowed()) return { status: 'unsupported', reason: 'elevated' }
    const found = options.findGit ? { executable: await options.findGit() } : await findUsableGit(signal)
    signal.throwIfAborted()
    const { executable } = found
    if (!executable) return { status: 'unsupported', reason: found.licensePending ? 'git-license' : 'git-missing' }
    const settings = fixedSettings(projectPath)

    function command(argv: readonly string[]) {
      signal.throwIfAborted()
      return {
        executable: executable!,
        argv: ['--no-optional-locks', '--no-pager', '-C', projectPath, ...settings.flatMap((setting) => ['-c', setting]), ...argv],
      }
    }

    // Never start a program with the project as its working directory:
    // Windows looks there for libraries.
    const gitOptions = { cwd: path.dirname(executable), env: gitEnvironment(options.env), timeoutMs, maxOutputBytes: maxListBytes, signal }
    function git(argv: readonly string[], acceptedExitCodes: readonly number[] = [0]) {
      return runCommand(command(argv), { ...gitOptions, acceptedExitCodes })
    }

    const inside = await git(['rev-parse', '--is-inside-work-tree'], [0, 128])
    if (inside.exitCode === 128 && !/not a git repository/i.test(inside.stderr)) {
      const restricted = /dubious ownership|permission denied|operation not permitted|access is denied/i.test(inside.stderr)
      return { status: 'unsupported', reason: restricted ? 'git-access' : 'git-error' }
    }
    if (inside.stdout.trim() !== 'true') return { status: 'unsupported', reason: 'no-history' }

    // A name cannot contain a line break. Everything else must have come
    // through the command runner untouched, or an override would miss.
    const named = await git(['config', '--includes', '--name-only', '--get-regexp', '^(filter|protocol)\\.'], [0, 1])
    if (Buffer.byteLength(named.stdout) + Buffer.byteLength(named.stderr) !== named.outputBytes) throw new Error('项目的 Git 设置读不完整')
    settings.push(...neutralise(named.stdout.split('\n').filter(Boolean)))

    // 一次都没保存过版本的项目，跟空的比。
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1])
    const base = head.stdout.trim() || (await git(['hash-object', '-t', 'tree', '--stdin'])).stdout.trim()

    const compare = [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=dirty', '--submodule=short', '--relative',
    ]
    const { files, truncated } = await trackedChanges((paths) => readGitChangesOutput(
      command([...compare, '--patch-with-raw', '--unified=3', base, '--', ...paths]), { ...gitOptions, maxOutputBytes: maxPatchBytes },
    ))
    await markHiddenChanges(files, projectPath, base, signal)
    const listed = await readGitChangesOutput(command(['ls-files', '--others', '--exclude-standard', '--', '.', ':(exclude,glob)**/node_modules/**']), gitOptions)
    const added = completeLines(listed).split('\n').map(unquoteName).filter(isInside)
    const room = Math.max(0, limits.maxChangedFiles - files.length)
    files.push(...await newFileChanges(projectPath, added.slice(0, room), signal))
    return { status: 'ready', truncated: truncated || listed.truncated || added.length > room, files: files.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')) }
  }
}

export type ProjectChangesReader = ReturnType<typeof createProjectChangesReader>
