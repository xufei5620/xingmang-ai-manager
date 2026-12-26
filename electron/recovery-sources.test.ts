import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseRecoveryVideoTasks } from './ai-video-task-store'
import * as files from './recovery-files'
import * as index from './recovery-record-index'
import { listRecoveryImages, readRecoveryImage, readRecoverySources } from './recovery-sources'
import * as local from './safe-local-data'

const roots: string[] = []
const now = '2026-10-28T12:34:56.000Z'
const task = {
  version: 2, userId: 7, taskId: 'video_1', group: '视频分组', model: 'model', requestId: 'request-1', createdAt: now,
}
const finished = {
  requestId: 'request-2', taskId: 'video_2', assetId: 'a'.repeat(43), width: 1280, height: 720, durationSeconds: 5.5, finishedAt: now,
}
const unconfirmed = { requestId: 'request-3', submittedAt: now }
const state = { version: 2, userId: 7, tasks: [task], finished: [finished], unconfirmed: [unconfirmed] }
const empty = { tasks: [], finished: [], unconfirmed: [] }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')

function fixture(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(process.cwd()), '.tmp-recovery-sources-'))
  roots.push(root)
  return root
}

function seed(root: string, source: string, name: string, contents: Buffer | string, userId = 7): string {
  const dir = path.join(root, source, 'user-' + userId)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, contents)
  return file
}

function imageName(bytes: Buffer, extension = 'png'): string {
  return createHash('sha256').update(bytes).digest('hex') + '.' + extension
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('readRecoverySources', () => {
  it('leaves absent stores absent and does not inspect siblings or another realm with the same number', async () => {
    const root = fixture()
    await expect(readRecoverySources(root, 7, vi.fn())).resolves.toEqual({ 'chat-video': empty, 'canvas-video': empty })
    await expect(listRecoveryImages(root, 7, vi.fn())).resolves.toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
    seed(root, 'chat-video-tasks', 'video-tasks.json', '{malformed', 8)
    seed(root, 'ai-unsaved-images', 'unexpected.txt', 'bad', 8)
    const other = path.join(root, 'realms', 'api-account')
    seed(other, 'canvas-video-tasks', 'video-tasks.json', JSON.stringify(state))
    seed(other, 'ai-unsaved-images', imageName(png), png)
    await expect(readRecoverySources(root, 7, vi.fn())).resolves.toEqual({ 'chat-video': empty, 'canvas-video': empty })
    await expect(listRecoveryImages(root, 7, vi.fn())).resolves.toEqual([])
    await expect(readRecoveryImage(root, 7, imageName(png))).rejects.toThrow()
    expect((await readRecoverySources(other, 7, vi.fn()))['canvas-video'].tasks).toEqual([task])
    await expect(listRecoveryImages(other, 7, vi.fn())).resolves.toEqual([imageName(png)])
  })

  it('reads both generations without writing, omitting, reconciling or replacing any evidence', async () => {
    const root = fixture()
    const old = JSON.stringify({ version: 1, userId: 7, tasks: [{ ...task, version: 1 }] })
    const current = {
      ...state,
      tasks: [{
        ...task, projectId: '11111111-1111-4111-8111-111111111111', prompt: '参考 https://example.org/ 构图',
        runId: 'run', nodeId: 'node', attemptId: 'attempt', graphRevision: 'a'.repeat(64),
      }],
      unconfirmed: [unconfirmed, { ...unconfirmed, requestId: task.requestId }],
    }
    const chat = seed(root, 'chat-video-tasks', 'video-tasks.json', old)
    const canvas = seed(root, 'canvas-video-tasks', 'video-tasks.json', JSON.stringify(current))
    await expect(readRecoverySources(root, 7, vi.fn())).resolves.toEqual({
      'chat-video': { ...empty, tasks: [task] },
      'canvas-video': { tasks: current.tasks, finished: [finished], unconfirmed: current.unconfirmed },
    })
    expect(fs.readFileSync(chat, 'utf8')).toBe(old)
    expect(fs.readFileSync(canvas, 'utf8')).toBe(JSON.stringify(current))
    for (const source of [chat, canvas]) expect(fs.readdirSync(path.dirname(source))).toEqual(['video-tasks.json'])
  })

  it('retains every row and its order exactly at all three limits', async () => {
    const root = fixture()
    const lists = {
      tasks: Array.from({ length: 200 }, (_, i) => ({ ...task, taskId: 'v' + i, requestId: 't' + i })),
      finished: Array.from({ length: 100 }, (_, i) => ({ ...finished, taskId: 'd' + i, requestId: 'f' + i })),
      unconfirmed: Array.from({ length: 100 }, (_, i) => ({ ...unconfirmed, requestId: 'u' + i })),
    }
    seed(root, 'chat-video-tasks', 'video-tasks.json', JSON.stringify({ ...state, ...lists }))
    await expect(readRecoverySources(root, 7, vi.fn())).resolves.toEqual({ 'chat-video': lists, 'canvas-video': empty })
  })

  it.each([
    ['unknown version', { ...state, version: 3 }],
    ['wrong owner', { ...state, userId: 8 }],
    ['wrong task owner', { ...state, tasks: [{ ...task, userId: '7' }] }],
    ['invalid task id', { ...state, tasks: [{ ...task, taskId: ['task'] }] }],
    ['unknown task field', { ...state, tasks: [{ ...task, arbitrary: 1 }] }],
    ['invalid calendar date', { ...state, tasks: [{ ...task, createdAt: '2026-02-31T00:00:00.000Z' }] }],
    ['unexpected v1 prompt', { ...state, tasks: [{ ...task, version: 1, prompt: 'extra' }] }],
    ['partial correlation', { ...state, tasks: [{ ...task, nodeId: 'node' }] }],
    ['unknown envelope field', { ...state, site: 'other' }],
    ['malformed finished list', { ...state, finished: null }],
    ['malformed unconfirmed list', { ...state, unconfirmed: {} }],
    ['malformed finished entry', { ...state, finished: [finished, { ...finished, requestId: 'bad', width: '16' }] }],
    ['wrong asset id', { ...state, finished: [{ ...finished, assetId: 'invalid' }] }],
    ['coercible date', { ...state, finished: [{ ...finished, finishedAt: '1' }] }],
    ['invalid duration', { ...state, finished: [{ ...finished, durationSeconds: -1 }] }],
    ['unknown finished field', { ...state, finished: [{ ...finished, unexpected: 1 }] }],
    ['invalid submission', { ...state, unconfirmed: [unconfirmed, { requestId: 'bad', submittedAt: false }] }],
    ['unexpected unconfirmed field', { ...state, unconfirmed: [{ ...unconfirmed, taskId: 'video' }] }],
    ['too many tasks', { ...state, tasks: Array.from({ length: 201 }, (_, i) => ({ ...task, taskId: 'v' + i, requestId: 't' + i })) }],
    ['too many completions', { ...state, finished: Array.from({ length: 101 }, (_, i) => ({ ...finished, taskId: 'v' + i, requestId: 'f' + i })) }],
    ['too many submissions', { ...state, unconfirmed: Array.from({ length: 101 }, (_, i) => ({ ...unconfirmed, requestId: 'u' + i })) }],
  ] as const)('rejects the entire legacy structure on %s', (_reason, bad) => {
    expect(() => parseRecoveryVideoTasks(bad, 7)).toThrow()
  })

  it.each([
    ['unsafe request', { ...state, tasks: [{ ...task, requestId: 'file:///private' }] }],
    ['duplicate task', { ...state, tasks: [task, task] }],
    ['duplicate completion', { ...state, finished: [finished, finished] }],
    ['duplicate submission', { ...state, unconfirmed: [unconfirmed, unconfirmed] }],
    ['malformed completion', { ...state, finished: [finished, null] }],
  ] as const)('trusts nothing in a table with an %s and leaves it untouched', async (_reason, bad) => {
    const root = fixture()
    const contents = JSON.stringify(bad)
    const file = seed(root, 'canvas-video-tasks', 'video-tasks.json', contents)
    expect((await readRecoverySources(root, 7, vi.fn()))['canvas-video']).toEqual({ tasks: [], finished: [], unconfirmed: [], damaged: true })
    expect(fs.readFileSync(file, 'utf8')).toBe(contents)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
  })

  it('marks an unreadable table without losing the other one or changing the file', async () => {
    const root = fixture()
    seed(root, 'canvas-video-tasks', 'video-tasks.json', JSON.stringify(state))
    for (const raw of [
      '', '{"version":2,"userId":8,"user\\u0049d":7,"tasks":[]}',
      Buffer.concat([Buffer.from('{"version":2,"userId":7,"tasks":[]}'), Buffer.from([0xff])]), '{broken',
    ]) {
      const file = seed(root, 'chat-video-tasks', 'video-tasks.json', raw)
      const sources = await readRecoverySources(root, 7, vi.fn())
      expect(sources['chat-video']).toEqual({ tasks: [], finished: [], unconfirmed: [], damaged: true })
      expect(sources['canvas-video'].tasks).toHaveLength(state.tasks.length)
      expect(sources['canvas-video'].damaged).toBeUndefined()
      expect(fs.readFileSync(file).equals(Buffer.from(raw))).toBe(true)
      expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
    }
    seed(root, 'chat-video-tasks', 'video-tasks.json', JSON.stringify(state).padEnd(2 * 1024 * 1024 + 1))
    await expect(readRecoverySources(root, 7, vi.fn())).rejects.toThrow()
  })

  it('propagates denied reads and stops before another read when authorization changes', async () => {
    const root = fixture()
    const read = vi.spyOn(files, 'readRecoveryFile').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(readRecoverySources(root, 7, vi.fn())).rejects.toMatchObject({ code: 'EACCES' })
    let current = true
    read.mockClear().mockImplementationOnce(async () => {
      current = false
      return null
    })
    await expect(readRecoverySources(root, 7, () => { if (!current) throw new Error('stale') })).rejects.toThrow('stale')
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('legacy stashed images', () => {
  it('lists only names in batches, including more than one hundred files, without opening the contents', async () => {
    const root = fixture()
    const names = Array.from({ length: 101 }, (_, i) => imageName(Buffer.from(String(i))))
    for (const name of names) seed(root, 'ai-unsaved-images', name, 'not read during the scan')
    const open = vi.spyOn(files, 'readRecoveryFile')
    const check = vi.fn()
    await expect(listRecoveryImages(root, 7, check)).resolves.toEqual(names.sort())
    expect(open).not.toHaveBeenCalled()
    expect(check.mock.calls.length).toBeGreaterThan(3)
    expect(fs.readdirSync(path.join(root, 'ai-unsaved-images', 'user-7')).sort()).toEqual(names)
  })

  it('checks image bytes, digest and extension and leaves all original files intact', async () => {
    const root = fixture()
    const bytes = Buffer.from('not an image')
    const name = imageName(png)
    const source = seed(root, 'ai-unsaved-images', name, png)
    await expect(readRecoveryImage(root, 7, name)).resolves.toEqual(png)
    for (const [bad, contents] of [[imageName(bytes), bytes], [imageName(png, 'jpg'), png], ['a'.repeat(64) + '.png', png]] as const) {
      const file = seed(root, 'ai-unsaved-images', bad, contents)
      await expect(readRecoveryImage(root, 7, bad)).rejects.toThrow()
      expect(fs.readFileSync(file)).toEqual(contents)
    }
    expect(fs.readFileSync(source)).toEqual(png)
  })

  it('rejects arbitrary filename suffixes before opening a source', async () => {
    const root = fixture()
    const open = vi.spyOn(files, 'readRecoveryFile')
    await fc.assert(fc.asyncProperty(fc.string({ minLength: 1 }), async (suffix) => {
      await expect(readRecoveryImage(root, 7, imageName(png) + suffix)).rejects.toThrow('文件名')
    }))
    expect(open).not.toHaveBeenCalled()
  })

  it('does not certify a partial scan or two names for one digest', async () => {
    const root = fixture()
    const file = seed(root, 'ai-unsaved-images', imageName(png), png)
    const open = vi.spyOn(fs.promises, 'opendir')
    let changed = false
    await expect(listRecoveryImages(root, 7, () => {
      if (open.mock.calls.length && !changed) {
        changed = true
        fs.utimesSync(path.dirname(file), 1, 1)
      }
    })).rejects.toThrow()
    expect(changed).toBe(true)
    await expect(listRecoveryImages(root, 7, vi.fn())).resolves.toEqual([imageName(png)])
    seed(root, 'ai-unsaved-images', imageName(png, 'webp'), png)
    await expect(listRecoveryImages(root, 7, vi.fn())).rejects.toThrow()
  })

  it('fails closed on exceeding either scan budget without allocating thousands of images', async () => {
    const root = fixture()
    const file = seed(root, 'ai-unsaved-images', imageName(png), png)
    const [entry] = fs.readdirSync(path.dirname(file), { withFileTypes: true })
    const scan = vi.spyOn(index, 'scanRecoveryDirectory')
    const sizes = vi.spyOn(local, 'assertSafeDataFiles')
    // The entries below are synthetic. The real directory walk and path
    // checks are covered separately with ordinary fixtures above.
    vi.spyOn(files, 'assertRecoveryPath').mockImplementation(() => {})
    for (const [count, bytes, error] of [[9, 64 * 1024 * 1024, '总量'], [4097, 1, '目录']] as const) {
      sizes.mockImplementation((_directory, names) => names.map(() => bytes))
      scan.mockImplementationOnce(async (_directory, _check, visit) => {
        for (let i = 0; i < count; i += 1) {
          entry.name = i.toString(16).padStart(64, '0') + '.png'
          await visit(entry)
        }
      })
      await expect(listRecoveryImages(root, 7, vi.fn())).rejects.toThrow(error)
    }
    expect(sizes).toHaveBeenCalledTimes(1 + 4096 / 32)
    expect(sizes.mock.calls.every(([, names]) => names.length <= 32)).toBe(true)
  })

  it('refuses unsafe names and oversized files', async () => {
    const root = fixture()
    const name = imageName(png)
    const source = seed(root, 'ai-unsaved-images', name, png)
    for (const unsafe of ['../user-7/' + name, '..\\user-7\\' + name, name.toUpperCase(), name + '.tmp', source]) {
      await expect(readRecoveryImage(root, 7, unsafe)).rejects.toThrow()
    }
    fs.truncateSync(source, 64 * 1024 * 1024 + 1)
    await expect(readRecoveryImage(root, 7, name)).rejects.toThrow()
  })

  it('skips files that are not complete images, without touching them', async () => {
    const root = fixture()
    const good = imageName(png)
    const directory = path.dirname(seed(root, 'ai-unsaved-images', good, png))
    const strays = ['.' + good + '.4f0c1d4e-0000-4000-8000-000000000000.tmp', 'desktop.ini', 'Thumbs.db', imageName(Buffer.from('empty'))]
    for (const stray of strays) seed(root, 'ai-unsaved-images', stray, stray.endsWith('.png') ? '' : 'x')
    fs.mkdirSync(path.join(directory, imageName(Buffer.from('folder'))))
    await expect(listRecoveryImages(root, 7, vi.fn())).resolves.toEqual([good])
    expect(fs.readdirSync(directory)).toHaveLength(strays.length + 2)
    fs.linkSync(path.join(directory, good), path.join(root, 'second-name'))
    await expect(listRecoveryImages(root, 7, vi.fn())).rejects.toThrow()
  })

  it('closes a stopped scan and rejects invalid owners before touching the filesystem', async () => {
    const root = fixture()
    seed(root, 'ai-unsaved-images', imageName(png), png)
    const open = vi.spyOn(fs.promises, 'opendir')
    const read = vi.spyOn(files, 'readRecoveryFile')
    for (const userId of [0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
      await expect(readRecoverySources(root, userId, vi.fn())).rejects.toThrow()
      await expect(listRecoveryImages(root, userId, vi.fn())).rejects.toThrow()
      await expect(readRecoveryImage(root, userId, imageName(png))).rejects.toThrow()
    }
    expect(open).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    await expect(listRecoveryImages(root, 7, () => { if (open.mock.calls.length) throw new Error('stale') })).rejects.toThrow('stale')
    const handle = await open.mock.results[0].value as fs.Dir
    expect(() => handle.readSync()).toThrow()
  })
})
