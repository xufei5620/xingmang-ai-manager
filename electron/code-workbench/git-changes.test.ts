import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as commands from '../command-runner'
import * as macTools from '../macos-command-line-tools'
import * as darwinTrust from '../darwin-path-trust'
import { CODE_WORKBENCH_LIMITS as limits } from '../ui-bridge/core/code-workbench-contract'
import { parseFileDiff, splitPatch, unquoteName } from './diff-text'
import { createProjectChangesReader, neutralise, type ProjectChange } from './git-changes'

let root: string
let project: string
const signal = new AbortController().signal

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-code-changes-')))
  project = path.join(root, '示例 项目')
  fs.mkdirSync(project)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.promises.rm(root, { recursive: true, force: true })
})

function git(...argv: string[]): string {
  return execFileSync('git', ['-C', project, '-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'core.autocrlf=false', ...argv], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  })
}

function write(name: string, content: string | Buffer): void {
  const file = path.join(project, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function commit(): void {
  git('add', '-A')
  git('commit', '--quiet', '--allow-empty', '-m', 'first')
}

const read = createProjectChangesReader({ allowed: () => true })

async function readFiles(folder = project): Promise<readonly ProjectChange[]> {
  const result = await read(folder, signal)
  if (result.status !== 'ready') throw new Error(result.reason)
  return result.files
}

describe('project changes', () => {
  it('invalidates viewed marks for oversized files, preview overflow and tracked binary changes', async () => {
    git('init', '--quiet')
    write('tracked.txt', 'before\n')
    write('image.bin', Buffer.from([0, 1]))
    commit()
    for (let i = 0; i < 8; i++) write('a' + i, Buffer.alloc(512 * 1024))
    function edit(marker: string) {
      write('large.txt', marker.repeat(600 * 1024))
      write('tracked.txt', marker.repeat(2 * 1024 * 1024 + 1))
      write('z.txt', marker.repeat(512 * 1024))
      write('image.bin', Buffer.from([0, marker.charCodeAt(0)]))
    }
    edit('b')
    const before = await readFiles()
    expect(before.slice(-4).map(({ hidden }) => hidden)).toEqual(['binary', 'too-large', 'too-large', 'preview-limit'])
    expect(await readFiles()).toEqual(before)
    edit('c')
    const after = await readFiles()
    for (let i = 0; i < after.length; i++) {
      if (i < 8) expect(after[i].changeId).toBe(before[i].changeId)
      else expect.soft(after[i].changeId, after[i].name).not.toBe(before[i].changeId)
    }
  })

  it.runIf(process.platform === 'win32')('checks 300 new paths without synchronous Windows ancestor walks in the main process', async () => {
    git('init', '--quiet')
    const folder = path.join(project, 'many')
    for (let i = 0; i < 300; i++) write('many/one/two/three/' + i + '.txt', 'one\n')
    const stats = vi.spyOn(fs, 'lstatSync')
    expect(await readFiles()).toHaveLength(300)
    const synchronous = stats.mock.calls.filter(([file]) => String(file).startsWith(folder)).length
    expect(synchronous).toBe(0)
  })

  it('distinguishes hard links without opening either name', async () => {
    git('init', '--quiet')
    write('one', 'do not display')
    fs.linkSync(path.join(project, 'one'), path.join(project, 'two'))
    const open = vi.spyOn(fs.promises, 'open')
    const files = await readFiles()
    expect(files).toMatchObject([{ name: 'one', hidden: 'linked', lines: [] }, { name: 'two', hidden: 'linked', lines: [] }])
    expect(open.mock.calls.filter(([file]) => path.dirname(String(file)) === project)).toEqual([])
  })

  it('keeps corrupt text out of the preview and separates distant edits without changing line counts', async () => {
    git('init', '--quiet')
    write('existing.txt', 'utf8\n')
    write('parts.txt', 'first\n' + 'between\n'.repeat(30) + 'last\n')
    commit()
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
    write('existing.txt', gbk)
    write('fresh.txt', gbk)
    write('parts.txt', 'FIRST\n' + 'between\n'.repeat(30) + 'LAST\n')
    const files = await readFiles()
    expect.soft(files.slice(0, 2)).toMatchObject([{ hidden: 'encoding', lines: [] }, { hidden: 'encoding', lines: [] }])
    expect(files[2]).toMatchObject({ added: 2, removed: 2 })
    expect(files[2].lines.filter(line => 'hunkStart' in line && line.hunkStart)).toMatchObject([{ number: 29, text: 'between' }])
  })

  it('shows a changed gitlink without traversing a submodule working tree', async () => {
    git('init', '--quiet')
    commit()
    const first = git('rev-parse', 'HEAD').trim()
    git('update-index', '--add', '--cacheinfo', '160000,' + first + ',library')
    git('commit', '--quiet', '-m', 'link')
    const second = git('rev-parse', 'HEAD').trim()
    git('update-index', '--cacheinfo', '160000,' + second + ',library')
    fs.mkdirSync(path.join(project, 'library'))
    expect(await readFiles()).toMatchObject([{ name: 'library', kind: 'modified', added: 1, removed: 1 }])
  })

  it.each([
    ['fatal: detected dubious ownership in repository at /repo', 'git-access'],
    ['fatal: cannot change to folder: Permission denied', 'git-access'],
    ['fatal: bad config line 1', 'git-error'],
  ])('does not misreport a Git error as a folder with no history: %s', async (stderr, reason) => {
    vi.spyOn(commands, 'runCommand').mockResolvedValueOnce({
      executable: 'git', argv: [], exitCode: 128, stdout: '', stderr, signal: null, durationMs: 1, outputBytes: stderr.length,
    })
    expect(await read(project, signal)).toEqual({ status: 'unsupported', reason })
  })

  it('looks for another trusted Git when the Mac shim cannot be used and distinguishes a pending license', async () => {
    const actual = path.join(root, 'git')
    fs.writeFileSync(actual, '')
    const shim = '/usr/bin/git'
    vi.spyOn(macTools, 'isMacOsCommandLineToolsShim').mockImplementation(candidate => candidate === shim)
    const probe = vi.spyOn(macTools, 'inspectCommandLineToolsShim').mockResolvedValue('license-pending')
    vi.spyOn(commands, 'findExecutable').mockImplementation(async name => name === 'git' ? shim : name === '/opt/homebrew/bin/git' ? actual : null)
    const untrusted = vi.spyOn(darwinTrust, 'isDarwinForeignWritablePath').mockReturnValue(true)
    const run = vi.spyOn(commands, 'runCommand').mockResolvedValue({
      executable: actual, argv: [], exitCode: 0, stdout: 'false', stderr: '', signal: null, durationMs: 1, outputBytes: 5,
    })
    expect.soft(await read(project, signal)).toEqual({ status: 'unsupported', reason: 'git-license' })
    expect(run).not.toHaveBeenCalled()
    untrusted.mockReturnValue(false)
    expect(await read(project, signal)).toEqual({ status: 'unsupported', reason: 'no-history' })
    expect(run.mock.calls.map(([command]) => command.executable)).toEqual([actual])
    expect(probe).toHaveBeenCalledWith(shim, expect.objectContaining({ signal }))
  })

  it('lists edited, deleted, staged and new files with their lines', async () => {
    git('init', '--quiet')
    write('src/一 二.txt', 'one\ntwo\nthree\n')
    write('old.txt', 'gone\n')
    write('same.txt', 'same\n')
    write('.gitignore', 'ignored.txt\n')
    commit()
    write('src/一 二.txt', 'one\nTWO\nthree\nfour')
    fs.rmSync(path.join(project, 'old.txt'))
    write('staged.txt', 'staged\n')
    git('add', 'staged.txt')
    write('new.txt', 'a\r\nb\r\n')
    write('ignored.txt', 'no\n')
    write('node_modules/pkg/index.js', 'no\n')

    const files = await readFiles()
    expect(files.map(({ name, kind, added, removed }) => [name, kind, added, removed])).toEqual([
      ['new.txt', 'added', 2, 0], ['old.txt', 'deleted', 0, 1], ['src/一 二.txt', 'modified', 2, 1], ['staged.txt', 'added', 1, 0],
    ])
    expect(files[2].lines).toEqual([
      { kind: 'context', number: 1, text: 'one' }, { kind: 'removed', number: 2, text: 'two' }, { kind: 'added', number: 2, text: 'TWO' },
      { kind: 'context', number: 3, text: 'three' }, { kind: 'added', number: 4, text: 'four' },
    ])
    expect(files[0].lines).toEqual([{ kind: 'added', number: 1, text: 'a' }, { kind: 'added', number: 2, text: 'b' }])
    expect(JSON.stringify(files)).not.toContain(path.basename(root))
  })

  it('keeps ordinary fields, later patches and untracked names intact even when a hunk ends inside an object', async () => {
    git('init', '--quiet')
    const settings = (mode: string) => [
      '{', '  "auth": {', '    "mode": "' + mode + '",', '    "a": 1,', '    "b": 2,', '    "c": 3,', '    "d": 4', '  }', '}', '',
    ].join('\n')
    write('a.json', settings('light'))
    write('b.json', '{"tokens": {"color": "red"}}\n')
    commit()
    write('a.json', settings('dark'))
    write('b.json', '{"tokens": {"color": "blue"}}\n')
    write('token=fixture.txt', 'new file\n')

    const files = await readFiles()
    expect(files.map(({ name, added, removed }) => [name, added, removed])).toEqual([
      ['a.json', 1, 1], ['b.json', 1, 1], ['token=fixture.txt', 1, 0],
    ])
    expect(files[0].lines).toContainEqual({ kind: 'context', number: 2, text: '  "auth": {' })
    expect(files[1].lines).toContainEqual({ kind: 'added', number: 1, text: '{"tokens": {"color": "blue"}}' })
    expect(files[2].lines[0].text).toBe('new file')
  })

  it('gives a change a new number once its content changes, and the same one until then', async () => {
    git('init', '--quiet')
    write('a.txt', '1\n')
    commit()
    write('a.txt', '2\n')
    write('b.txt', '1\n')
    const before = await readFiles()
    expect((await readFiles()).map(({ changeId }) => changeId)).toEqual(before.map(({ changeId }) => changeId))
    write('a.txt', '3\n')
    write('b.txt', '2\n')
    const after = await readFiles()
    expect(after[0].changeId).not.toBe(before[0].changeId)
    expect(after[1].changeId).not.toBe(before[1].changeId)
  })

  it('compares a project without any version against nothing, and only looks inside the project folder', async () => {
    git('init', '--quiet')
    write('inner/a.txt', 'a\n')
    write('outer.txt', 'o\n')
    git('add', '-A')
    expect((await readFiles(path.join(project, 'inner'))).map(({ name }) => name)).toEqual(['a.txt'])
  })

  it('does not report a line ending the repository settings alone would change', async () => {
    git('init', '--quiet')
    write('a.txt', 'one\ntwo\n')
    commit()
    write('a.txt', 'one\r\nTWO\r\n')
    expect(await readFiles()).toMatchObject([{ name: 'a.txt', added: 1, removed: 1 }])
  })

  it('shows no lines for binary, very large and too many files, but still lists them', async () => {
    git('init', '--quiet')
    write('picture.bin', Buffer.from([0, 1, 2, 3]))
    commit()
    write('picture.bin', Buffer.from([0, 9, 9, 9]))
    write('fresh.bin', Buffer.from([1, 0, 1]))
    write('huge.txt', 'x'.repeat(600 * 1024))
    write('long.txt', 'line\n'.repeat(limits.maxLinesPerFile + 5))
    const files = await readFiles()
    expect(files).toMatchObject([
      { name: 'fresh.bin', hidden: 'binary', lines: [] }, { name: 'huge.txt', hidden: 'too-large', lines: [] },
      { name: 'long.txt', added: limits.maxLinesPerFile + 5, truncated: true }, { name: 'picture.bin', hidden: 'binary', lines: [] },
    ])
    expect(files[2].lines).toHaveLength(limits.maxLinesPerFile)

    for (let index = 0; index < limits.maxChangedFiles; index += 1) write(`many/${index}.txt`, 'x\n')
    const result = await read(project, signal)
    expect(result).toMatchObject({ status: 'ready', truncated: true })
    expect(result.status === 'ready' && result.files).toHaveLength(limits.maxChangedFiles)
  })

  it('keeps a small new file and its full count regardless of where its name sorts', async () => {
    git('init', '--quiet')
    for (let i = 0; i < 10; i++) write('middle-' + i + '.bin', Buffer.alloc(400 * 1024))
    write('z.txt', '123456789\n'.repeat(10_240))
    for (const name of ['z.txt', 'a.txt']) {
      if (name === 'a.txt') fs.renameSync(path.join(project, 'z.txt'), path.join(project, name))
      const files = await readFiles()
      const small = name === 'a.txt' ? files[0] : files.at(-1)
      expect(small).toMatchObject({ name, added: 10_240, removed: 0, truncated: true })
      expect(small?.lines).toHaveLength(limits.maxLinesPerFile)
      expect(small?.lines.at(-1)).toEqual({ kind: 'added', number: 2_000, text: '123456789' })
      expect(files.filter((file) => file.hidden === 'binary')).toHaveLength(9)
      expect(files.filter((file) => file.hidden === 'preview-limit')).toHaveLength(1)
    }
  })

  it('distinguishes an exact new file budget from one byte over without losing a 17-byte preview', async () => {
    git('init', '--quiet')
    const limit = 512 * 1024
    for (let i = 0; i < 7; i++) write('a' + i + '.bin', Buffer.alloc(limit))
    write('b.bin', Buffer.alloc(limit - 17))
    write('z.txt', '1234567890123456\n')
    const exact = await readFiles()
    expect(exact.filter((file) => file.hidden === 'binary')).toHaveLength(8)
    expect(exact.at(-1)).toMatchObject({ name: 'z.txt', added: 1, lines: [{ text: '1234567890123456' }] })

    write('b.bin', Buffer.alloc(limit - 16))
    const over = await readFiles()
    expect(over.at(-1)).toEqual(exact.at(-1))
    expect(over.filter((file) => file.hidden === 'preview-limit')).toHaveLength(1)
    expect(over.some((file) => file.hidden === 'too-large')).toBe(false)
  })

  it('does not open oversized new files for a prefix that cannot be shown', async () => {
    git('init', '--quiet')
    for (let i = 0; i < 12; i++) write('a' + i + '.txt', Buffer.alloc(600 * 1024))
    write('z.txt', 'ok\n')
    const open = vi.spyOn(fs.promises, 'open')
    try {
      const files = await readFiles()
      expect(files.filter((file) => file.hidden === 'too-large')).toHaveLength(12)
      expect(files.at(-1)).toMatchObject({ name: 'z.txt', added: 1, lines: [{ text: 'ok' }] })
      const opened = open.mock.calls.map(([file]) => String(file)).filter((file) => path.dirname(file) === project)
      expect(opened).toEqual([path.join(project, 'z.txt')])
    } finally {
      open.mockRestore()
    }
  })

  it('keeps small patches and their counts when another patch exceeds the output limit', async () => {
    git('init', '--quiet')
    write('a.txt', 'a\n')
    write('b.txt', 'b\n')
    commit()
    write('a.txt', 'line of text\n'.repeat(200_000))
    write('b.txt', 'changed\n')
    expect(await readFiles()).toMatchObject([
      { name: 'a.txt', hidden: 'too-large', lines: [] },
      { name: 'b.txt', added: 1, removed: 1, lines: [{ kind: 'removed', text: 'b' }, { kind: 'added', text: 'changed' }] },
    ])
  })

  it('keeps literal names and separate patches in a subfolder when only their sum is too large', async () => {
    git('init', '--quiet')
    const names = ['-one.txt', '中 [a].txt', '中 a.txt']
    for (const name of names) write('inner/' + name, 'before\n')
    write('outer.txt', 'outside\n')
    commit()
    for (const name of names) write('inner/' + name, name + '\n' + 'line of text\n'.repeat(64_000))
    write('outer.txt', 'still outside\n')
    const files = await readFiles(path.join(project, 'inner'))
    expect(files).toHaveLength(names.length)
    for (const name of names) {
      expect(files.find((file) => file.name === name)).toMatchObject({ added: 64_001, removed: 1, truncated: true })
      expect(files.find((file) => file.name === name)?.lines[1].text).toBe(name)
    }
  })

  it('keeps the combined preview bounded after splitting without starving a small file at the end', async () => {
    git('init', '--quiet')
    const large = ['a.txt', 'b.txt', 'c.txt']
    for (const name of [...large, 'z.txt']) write(name, 'before\n')
    commit()
    for (const name of large) write(name, ('中'.repeat(300) + '\n').repeat(1200))
    write('z.txt', 'after\n')
    const files = await readFiles()
    expect(files.map(({ added, removed }) => [added, removed])).toEqual([[1200, 1], [1200, 1], [1200, 1], [1, 1]])
    const textBytes = files.reduce((sum, file) => sum + file.lines.reduce((bytes, line) => bytes + Buffer.byteLength(line.text), 0), 0)
    expect(textBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(files[0].truncated).toBe(true)
    expect(files[3].lines.map(({ text }) => text)).toEqual(['before', 'after'])
  })

  it('keeps names and lines together while a merge conflict is open', async () => {
    git('init', '--quiet')
    write('a.txt', 'base\n')
    write('z.txt', 'z\n')
    commit()
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim()
    git('checkout', '--quiet', '-b', 'other')
    write('a.txt', 'theirs\n')
    commit()
    git('checkout', '--quiet', branch)
    write('a.txt', 'ours\n')
    commit()
    expect(() => git('merge', '--quiet', 'other')).toThrow()
    write('z.txt', 'zz\n')
    const files = await readFiles()
    expect(files.map(({ name }) => name)).toEqual(['a.txt', 'z.txt'])
    expect(files[0].lines.some(({ text }) => text.startsWith('<<<<<<<'))).toBe(true)
    expect(files[1].lines.map(({ text }) => text)).toEqual(['z', 'zz'])
  })

  it('says so when there is no version history, no git, or the app runs elevated', async () => {
    write('a.txt', 'a\n')
    expect(await read(project, signal)).toEqual({ status: 'unsupported', reason: 'no-history' })
    expect(await createProjectChangesReader({ allowed: () => true, findGit: async () => null })(project, signal)).toEqual({ status: 'unsupported', reason: 'git-missing' })
    const findGit = async () => { throw new Error('must not run') }
    expect(await createProjectChangesReader({ allowed: () => false, findGit })(project, signal)).toEqual({ status: 'unsupported', reason: 'elevated' })
  })

  it('stops when asked', async () => {
    git('init', '--quiet')
    const stop = new AbortController()
    stop.abort()
    await expect(read(project, stop.signal)).rejects.toThrow()
  })

  it('runs none of the commands a repository names in its own settings', async () => {
    const marker = path.join(root, 'ran.txt')
    // git hands these to a shell; the marker proves that one of them ran.
    const command = `echo ran >> '${marker.replaceAll('\\', '/')}'; cat`
    git('init', '--quiet')
    write('.gitattributes', '*.txt filter=plain diff=plain\n*.md filter=needed\n*.log filter=streaming\n')
    for (const name of ['a.txt', 'b.md', 'c.log']) write(name, 'before\n')
    commit()
    const extra = path.join(root, 'extra-settings')
    fs.writeFileSync(extra, `[filter "needed"]\n\tclean = "${command}"\n\tsmudge = "${command}"\n\trequired = true\n`)
    for (const [key, value] of [
      ['filter.plain.clean', command], ['filter.plain.smudge', command], ['filter.streaming.process', command], ['filter.streaming.required', 'true'],
      ['diff.plain.textconv', command], ['diff.plain.command', command], ['diff.external', command], ['core.fsmonitor', command], ['core.pager', command],
      ['pager.diff', command], ['core.hooksPath', path.join(root, 'hooks')], ['core.sshCommand', command], ['alias.diff', `!${command}`],
      ['remote.origin.url', `ext::sh -c "${command}"`], ['protocol.ext.allow', 'always'], ['include.path', extra],
    ]) git('config', key, value)
    fs.mkdirSync(path.join(root, 'hooks'))
    fs.writeFileSync(path.join(root, 'hooks', 'post-index-change'), `#!/bin/sh\n${command}\n`, { mode: 0o755 })
    for (const name of ['a.txt', 'b.md', 'c.log']) write(name, 'after!\n')
    write('new.txt', 'new\n')

    expect((await readFiles()).map(({ name, added, removed }) => [name, added, removed])).toEqual([
      ['a.txt', 1, 1], ['b.md', 1, 1], ['c.log', 1, 1], ['new.txt', 1, 0],
    ])
    expect(fs.existsSync(marker)).toBe(false)
    // The same repository does run them for a plain git, so the check above means something.
    try { git('diff', 'HEAD') } catch { /* A made-up filter may well fail. */ }
    expect(fs.existsSync(marker)).toBe(true)
  })

  it.each([
    ['an escape sequence the command runner drops', 'a\u001b[0mb'],
    ['something that looks like a secret', `sk-${'a1B2'.repeat(12)}`],
    ['a sign that ends the name early', 'a=b'],
    ['nothing at all', ''],
  ])('reads nothing when a filter is named with %s', async (_, name) => {
    git('init', '--quiet')
    write('a.txt', 'before\n')
    commit()
    fs.appendFileSync(path.join(project, '.git', 'config'), `[filter "${name}"]\n\tclean = cat\n`)
    write('a.txt', 'after!\n')
    await expect(read(project, signal)).rejects.toThrow('项目的 Git 设置')
  })

  it('overrides every filter and protocol by name', () => {
    expect(neutralise(['filter.lfs.clean', 'filter.lfs.process', 'protocol.ext.allow', 'filter.a b.process'])).toEqual([
      'filter.lfs.clean=', 'filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.required=false', 'protocol.ext.allow=never',
      'filter.a b.clean=', 'filter.a b.smudge=', 'filter.a b.process=', 'filter.a b.required=false',
    ])
  })
})

describe('git file lists', () => {
  it('reads names git had to quote', () => {
    expect(unquoteName('plain name.txt')).toBe('plain name.txt')
    expect(unquoteName('"a \\"b\\" \\\\ \\t\\001.txt"')).toBe('a "b" \\ \t\u0001.txt')
  })

  it('reads a file that became something else as one deletion and one addition', () => {
    const output = [
      ':100644 120000 1 2 T\ta.txt', '', 'diff --git a/a.txt b/a.txt', 'deleted file mode 100644', '--- a/a.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@',
      '-one', '--- two', 'diff --git a/a.txt b/a.txt', 'new file mode 120000', '--- /dev/null', '+++ b/a.txt', '@@ -0,0 +1 @@', '+target',
      '\\ No newline at end of file', '',
    ].join('\n')
    const [entry, ...others] = splitPatch(output)
    expect(others).toEqual([])
    expect(parseFileDiff(entry.section!)).toMatchObject({
      added: 1, removed: 2, lines: [{ kind: 'removed', text: 'one' }, { kind: 'removed', text: '-- two' }, { kind: 'added', text: 'target' }],
    })
  })

  it('never shows the lines of one file under the name of another', () => {
    const list = ':100644 100644 1 0 M\ta.txt\n:100644 100644 1 0 M\tb.txt\n\n'
    const section = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-1\n+2\n`
    expect(splitPatch(list + section('a.txt') + section('b.txt')).map(({ section: text }) => text)).toEqual([section('a.txt'), section('b.txt')])
    expect(splitPatch(list + section('b.txt')).map(({ name, section: text }) => [name, text])).toEqual([['a.txt', null], ['b.txt', null]])
  })
})
