import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAiVideoService } from './ai-video-service'
import { AI_VIDEO_TASK_VERSION, AiVideoTaskStore, MAXIMUM_FINISHED_VIDEO_TASKS, MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS, parseRecoveryVideoTasks, type StoredAiVideoTask } from './ai-video-task-store'

// Lets a test make the next few reads fail the way a file held open by an
// antivirus scanner or backup tool does on Windows; everything else is the real
// safe-local-data module.
const failingReads = vi.hoisted(() => ({ remaining: 0, code: 'EBUSY', calls: 0 }))
vi.mock('./safe-local-data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./safe-local-data')>()
  return {
    ...actual,
    readSafeUtf8File: async (...args: Parameters<typeof actual.readSafeUtf8File>) => {
      failingReads.calls += 1
      if (failingReads.remaining > 0) {
        failingReads.remaining -= 1
        throw Object.assign(new Error(`${failingReads.code}: resource busy or locked, open '${String(args[0])}'`), { code: failingReads.code })
      }
      return actual.readSafeUtf8File(...args)
    },
  }
})

const roots: string[] = []

afterEach(() => {
  failingReads.remaining = 0
  failingReads.code = 'EBUSY'
  failingReads.calls = 0
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-tasks-'))
  roots.push(root)
  return { root, store: new AiVideoTaskStore({ rootDirectory: root }) }
}

function task(taskId = 'video_123'): StoredAiVideoTask {
  return {
    version: AI_VIDEO_TASK_VERSION, userId: 7, taskId, group: '生图分组', model: 'grok-imagine-video',
    requestId: 'request-1', createdAt: '2026-08-14T00:00:00.000Z',
  }
}

// 测上限的用例把上限前那些条直接写进文件，只让越过上限的那一条经过 store。一条条经
// store 存满就是一百次带路径检查和刷盘的原子写，Windows CI 上一次几十到三百多毫秒，
// 整条用例撞过 30 秒（#1513 的 vitest-1）。
function seedState(root: string, state: Record<string, unknown>): string {
  const directory = path.join(root, 'user-7')
  fs.mkdirSync(directory, { recursive: true })
  const filePath = path.join(directory, 'video-tasks.json')
  fs.writeFileSync(filePath, `${JSON.stringify(state)}\n`, 'utf8')
  return filePath
}

describe('AiVideoTaskStore after takeover', () => {
  function strictFixture(beforeWrite?: (userId: number) => void) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-strict-tasks-'))
    roots.push(root)
    return { root, store: new AiVideoTaskStore({ rootDirectory: root, strict: true, beforeWrite }) }
  }

  const pending = task()
  const submitted = { requestId: 'unclear', submittedAt: pending.createdAt }
  const finished = { requestId: 'done', taskId: 'done-task', assetId: 'C'.repeat(43), finishedAt: pending.createdAt }
  const state = { version: AI_VIDEO_TASK_VERSION, userId: 7, tasks: [pending], finished: [finished], unconfirmed: [submitted] }

  it('never repairs, filters or overwrites an unreadable queue, even from a mutation', async () => {
    const beforeWrite = vi.fn()
    const { root, store } = strictFixture(beforeWrite)
    const file = seedState(root, state)
    const invalidEncoding = Buffer.from(JSON.stringify(state))
    invalidEncoding[invalidEncoding.indexOf(pending.requestId)] = 0xff
    for (const bytes of [
      Buffer.from('{broken'), invalidEncoding,
      Buffer.from('{"version":2,"userId":9,"userId":7,"tasks":[]}'),
      Buffer.from(JSON.stringify({ ...state, userId: 8 })),
      Buffer.from(JSON.stringify({ ...state, finished: [finished, null] })),
      Buffer.from(JSON.stringify({ ...state, unconfirmed: [submitted, submitted] })),
      Buffer.from(JSON.stringify({ ...state, unconfirmed: [{ requestId: 'x', submittedAt: 1 }] })),
      Buffer.from(JSON.stringify({ ...state, unconfirmed: Array.from({ length: 101 }, (_, i) => ({ ...submitted, requestId: 'u' + i })) })),
      ...[
        [pending.requestId], [finished.requestId], [submitted.requestId], ['dup', 'dup'],
        ['bad\u0000id'], ['/invalid'], [42], 'not-an-array', null, Array.from({ length: 101 }, (_, i) => 'n' + i),
      ].map((notSubmitted) => Buffer.from(JSON.stringify({ ...state, notSubmitted }))),
    ]) {
      fs.writeFileSync(file, bytes)
      await expect(store.list(7)).rejects.toThrow()
      await expect(store.markUnconfirmed(7, 'new')).rejects.toThrow()
      expect(fs.readFileSync(file).equals(bytes)).toBe(true)
      expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
    }
    expect(beforeWrite).not.toHaveBeenCalled()
  })

  it('atomically swaps a cleared request for account-local evidence and restores the hold before retrying', async () => {
    // A second commit would see an intermediate queue in the ownership check.
    const { root, store } = strictFixture(() => expect(fs.readFileSync(file, 'utf8')).toBe(before))
    const file = seedState(root, state)
    let before = fs.readFileSync(file, 'utf8')
    await store.clearUnconfirmed(7, 'unknown')
    await expect(store.isNotSubmitted(7, 'unknown')).resolves.toBe(false)
    await store.clearUnconfirmed(7, submitted.requestId)
    before = fs.readFileSync(file, 'utf8')
    expect(() => parseRecoveryVideoTasks(JSON.parse(before), 7)).toThrow()
    const reopened = new AiVideoTaskStore({ rootDirectory: root, strict: true })
    await expect(reopened.isNotSubmitted(7, submitted.requestId)).resolves.toBe(true)
    await expect(reopened.isNotSubmitted(8, submitted.requestId)).resolves.toBe(false)
    await expect(reopened.findUnconfirmed(7, submitted.requestId)).resolves.toBeNull()
    await expect(store.markUnconfirmed(7, submitted.requestId)).resolves.toBe(false)
    const restarted = new AiVideoTaskStore({ rootDirectory: root, strict: true })
    await expect(restarted.isNotSubmitted(7, submitted.requestId)).resolves.toBe(false)
    await expect(restarted.findUnconfirmed(7, submitted.requestId)).resolves.toMatchObject({ requestId: submitted.requestId })
    await expect(restarted.markUnconfirmed(7, submitted.requestId)).rejects.toThrow('核对')
  })

  it('retains only the newest 100 clearances and never treats an evicted request as not submitted', async () => {
    const { root, store } = strictFixture()
    seedState(root, { ...state, notSubmitted: Array.from({ length: 100 }, (_, i) => 'n' + (99 - i)) })
    await expect(store.isNotSubmitted(7, 'n0')).resolves.toBe(true)
    await store.clearUnconfirmed(7, submitted.requestId)
    await expect(store.isNotSubmitted(7, 'n0')).resolves.toBe(false)
    await expect(store.isNotSubmitted(7, 'n1')).resolves.toBe(true)
    await expect(store.isNotSubmitted(7, submitted.requestId)).resolves.toBe(true)
  })

  it('refuses every known request before writing and preserves all three lists', async () => {
    const beforeWrite = vi.fn()
    const { root, store } = strictFixture(beforeWrite)
    const file = seedState(root, state)
    const original = fs.readFileSync(file)
    for (const { requestId } of [pending, finished, submitted]) {
      await expect(store.markUnconfirmed(7, requestId)).rejects.toThrow('核对')
    }
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(fs.readFileSync(file)).toEqual(original)
  })

  it('does not dispatch a paid POST on a duplicate request or a full strict queue', async () => {
    const { root, store } = strictFixture()
    const unconfirmed = [submitted, ...Array.from({ length: 99 }, (_, i) => ({ ...submitted, requestId: 'u' + i }))]
    const file = seedState(root, { ...state, unconfirmed })
    const original = fs.readFileSync(file)
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error('unexpected dispatch') })
    const forbidden = vi.fn(async (): Promise<never> => { throw new Error('unexpected asset access') })
    const service = createAiVideoService({
      baseUrl: 'https://relay.example.test', fetchImpl, tasks: store, captureVideoRoute: () => () => {},
      credentials: { resolveCredential: async (group) => ({
        userId: 7, group, models: [pending.model], keyCreated: false, apiKey: 'test', keyId: 1, keyName: 'video',
      }) },
      assets: { storeMp4: forbidden, readImageDataUri: forbidden, assertWritable: async () => {} },
    })
    for (const requestId of [pending.requestId, submitted.requestId, finished.requestId, 'too-many']) {
      await expect(service.generate(41, { requestId, group: pending.group, model: pending.model, prompt: '海浪', seconds: '5' }))
        .rejects.toThrow('核对')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(forbidden).not.toHaveBeenCalled()
    expect(fs.readFileSync(file)).toEqual(original)
  })

  it('still lets a new request progress from reserved to confirmed to finished across restarts', async () => {
    const { root, store } = strictFixture()
    const reservation = await store.reserve(7)
    await store.markUnconfirmed(7, pending.requestId)
    await store.commitReservation(reservation, pending)
    await expect(store.findUnconfirmed(7, pending.requestId)).resolves.toBeNull()
    await expect(store.markUnconfirmed(7, pending.requestId)).rejects.toThrow('核对')
    await expect(store.finish(pending, { assetId: 'broken' })).rejects.toThrow('核对')
    await expect(store.list(7)).resolves.toEqual([pending])
    await store.finish(pending, { assetId: finished.assetId })
    const reopened = new AiVideoTaskStore({ rootDirectory: root, strict: true })
    await expect(reopened.list(7)).resolves.toEqual([])
    await expect(reopened.findFinished(7, pending.requestId)).resolves.toMatchObject({ assetId: finished.assetId })
    await expect(reopened.markUnconfirmed(7, pending.requestId)).rejects.toThrow('核对')
  })

  it('serializes concurrent checks with the write and isolates equal requests from other accounts', async () => {
    const { store } = strictFixture()
    const [first, repeated, other] = await Promise.allSettled([
      store.markUnconfirmed(7, 'same'), store.markUnconfirmed(7, 'same'), store.markUnconfirmed(8, 'same'),
    ])
    expect(first).toEqual({ status: 'fulfilled', value: false })
    expect(repeated.status).toBe('rejected')
    expect(other).toEqual({ status: 'fulfilled', value: false })
    await expect(store.findUnconfirmed(7, 'same')).resolves.toMatchObject({ requestId: 'same' })
    await expect(store.findUnconfirmed(8, 'same')).resolves.toMatchObject({ requestId: 'same' })
  })

  it('keeps the oldest unresolved request when two submissions compete for the final slot', async () => {
    const { root, store } = strictFixture()
    const unconfirmed = Array.from({ length: 99 }, (_, i) => ({ ...submitted, requestId: 'u' + i }))
    const file = seedState(root, { ...state, unconfirmed })
    const [first, second] = await Promise.allSettled([store.markUnconfirmed(7, 'last'), store.markUnconfirmed(7, 'overflow')])
    expect(first).toEqual({ status: 'fulfilled', value: false })
    expect(second).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/100.*核对.*提交/) }) })
    const after = fs.readFileSync(file, 'utf8')
    expect(JSON.parse(after).unconfirmed).toEqual([expect.objectContaining({ requestId: 'last' }), ...unconfirmed])
    await expect(store.markUnconfirmed(7, 'another')).rejects.toThrow('核对')
    expect(fs.readFileSync(file, 'utf8')).toBe(after)
    await store.clearUnconfirmed(7, 'last')
    await expect(store.markUnconfirmed(7, 'next')).resolves.toBe(false)
  })

  it('checks the account before creating directories and again before replacing the queue', async () => {
    let allowStaging = false
    const { root, store } = strictFixture((userId) => {
      expect(userId).toBe(7)
      if (!allowStaging || fs.readdirSync(path.join(root, 'user-7')).some((name) => name.endsWith('.tmp'))) throw new Error('stale')
    })
    await expect(store.markUnconfirmed(7, 'new')).rejects.toThrow('stale')
    expect(fs.readdirSync(root)).toEqual([])
    allowStaging = true
    const file = seedState(root, state)
    const original = fs.readFileSync(file)
    await expect(store.remove(7, pending.taskId)).rejects.toThrow('stale')
    expect(fs.readFileSync(file)).toEqual(original)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
  })

  it('refuses to replace a queue that changed while a write was staged', async () => {
    const { root, store } = strictFixture(() => {
      if (fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp'))) fs.writeFileSync(file, '{damaged')
    })
    const file = seedState(root, state)
    await expect(store.markUnconfirmed(7, 'new')).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{damaged')
    expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
  })

  it('checks ownership again after a transient rename failure', async () => {
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    try {
      const { root, store } = strictFixture(() => {
        if (rename.mock.calls.length) throw new Error('stale')
      })
      const file = seedState(root, state)
      const original = fs.readFileSync(file)
      await expect(store.markUnconfirmed(7, 'new')).rejects.toThrow('stale')
      expect(rename).toHaveBeenCalledTimes(1)
      expect(fs.readFileSync(file)).toEqual(original)
      expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
    } finally {
      rename.mockRestore()
    }
  })

  it('does not move a corrupt classic queue if takeover started while it was being read', async () => {
    const { root } = fixture()
    const store = new AiVideoTaskStore({ rootDirectory: root, beforeWrite() { throw new Error('taken over') } })
    const file = seedState(root, { broken: true })
    await expect(store.list(7)).rejects.toThrow('taken over')
    expect(fs.readdirSync(path.dirname(file))).toEqual(['video-tasks.json'])
  })
})

describe('AiVideoTaskStore', () => {
  it('persists pending tasks per account without credentials or remote URLs', async () => {
    const { root, store } = fixture()
    const scopedTask = { ...task(), projectId: '11111111-1111-4111-8111-111111111111' }
    await store.upsert(scopedTask)
    expect(await store.list(7)).toEqual([scopedTask])
    expect(await store.list(8)).toEqual([])
    const content = fs.readFileSync(path.join(root, 'user-7', 'video-tasks.json'), 'utf8')
    expect(content).not.toMatch(/apiKey|accessToken|refreshToken|https?:\/\//)
  })

  it('round-trips complete canvas run correlation and rejects partial or unsafe fields', async () => {
    const { store } = fixture()
    const correlated = {
      ...task(),
      runId: 'run-123',
      nodeId: 'video-node',
      attemptId: 'attempt-123',
      graphRevision: 'a'.repeat(64),
    }
    await store.upsert(correlated)
    await expect(store.list(7)).resolves.toEqual([correlated])
    await expect(store.upsert({ ...task('partial'), runId: 'run-only' })).rejects.toThrow('任务记录格式错误')
    await expect(store.upsert({ ...task('control'), runId: 'run\u0000bad', nodeId: 'node', attemptId: 'attempt', graphRevision: 'revision' }))
      .rejects.toThrow('任务记录格式错误')
    await expect(store.upsert({ ...task('long'), runId: 'x'.repeat(257), nodeId: 'node', attemptId: 'attempt', graphRevision: 'revision' }))
      .rejects.toThrow('任务记录格式错误')
    await expect(store.upsert({ ...task('revision'), runId: 'run', nodeId: 'node', attemptId: 'attempt', graphRevision: 'not-a-sha256' }))
      .rejects.toThrow('任务记录格式错误')
  })

  it('removes only an owned task and rejects unsafe identifiers', async () => {
    const { store } = fixture()
    await store.upsert(task('video-a'))
    await store.upsert(task('video-b'))
    await store.remove(7, 'video-a')
    expect((await store.list(7)).map(({ taskId }) => taskId)).toEqual(['video-b'])
    await expect(store.remove(7, '../escape')).rejects.toThrow('任务标识')
  })

  it('backs up corrupt state and degrades to an empty list', async () => {
    const { root, store } = fixture()
    await store.upsert(task())
    const filePath = path.join(root, 'user-7', 'video-tasks.json')
    fs.writeFileSync(filePath, '{invalid', 'utf8')
    expect(await store.list(7)).toEqual([])
    expect(fs.readdirSync(path.dirname(filePath)).some((entry) => entry.includes('.corrupt-'))).toBe(true)
  })

  it('keeps every paid task when the record cannot be opened for a moment', async () => {
    const { root, store } = fixture()
    await store.upsert(task())
    const filePath = path.join(root, 'user-7', 'video-tasks.json')
    failingReads.calls = 0
    failingReads.remaining = 1

    expect(await store.list(7)).toEqual([task()])
    expect(failingReads.calls).toBe(2)
    expect(fs.readdirSync(path.dirname(filePath)).some((entry) => entry.includes('.corrupt-'))).toBe(false)
  })

  it('leaves a record it cannot read in place and refuses, rather than starting over empty', async () => {
    const { root, store } = fixture()
    await store.upsert(task())
    const filePath = path.join(root, 'user-7', 'video-tasks.json')
    const before = fs.readFileSync(filePath, 'utf8')
    failingReads.code = 'EPERM'
    failingReads.remaining = 100

    await expect(store.list(7)).rejects.toMatchObject({ code: 'EPERM' })
    // Nothing is paid for yet here, so refusing costs nothing; writing an empty
    // list over the file would have cost every clip still waiting to come back.
    await expect(store.reserve(7)).rejects.toMatchObject({ code: 'EPERM' })
    await expect(store.markUnconfirmed(7, 'request-2')).rejects.toMatchObject({ code: 'EPERM' })
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before)
    expect(fs.readdirSync(path.dirname(filePath)).some((entry) => entry.includes('.corrupt-'))).toBe(false)

    failingReads.remaining = 0
    expect(await store.list(7)).toEqual([task()])
  })

  it('does not wait on a read failure that will not clear by itself', async () => {
    const { root, store } = fixture()
    await store.upsert(task())
    failingReads.code = 'EIO'
    failingReads.calls = 0
    failingReads.remaining = 1

    await expect(store.list(7)).rejects.toMatchObject({ code: 'EIO' })
    expect(failingReads.calls).toBe(1)
    expect(fs.readdirSync(path.join(root, 'user-7')).some((entry) => entry.includes('.corrupt-'))).toBe(false)
    expect(await store.list(7)).toEqual([task()])
  })

  it('carries the prompt so a task resumed after a restart can still label its clip', async () => {
    const { root, store } = fixture()
    const prompted = { ...task(), prompt: '海边的黄昏，镜头缓慢推近' }
    await store.upsert(prompted)
    await expect(store.list(7)).resolves.toEqual([prompted])
    const reopened = new AiVideoTaskStore({ rootDirectory: root })
    await expect(reopened.list(7)).resolves.toEqual([prompted])
  })

  it('refuses a prompt that is empty, over-long or carries control characters', async () => {
    const { store } = fixture()
    await expect(store.upsert({ ...task('blank'), prompt: '   ' })).rejects.toThrow('任务记录格式错误')
    await expect(store.upsert({ ...task('long'), prompt: 'x'.repeat(2_001) })).rejects.toThrow('任务记录格式错误')
    await expect(store.upsert({ ...task('control'), prompt: 'a\u0000b' })).rejects.toThrow('任务记录格式错误')
    // Newlines are ordinary in a prompt and must survive.
    await expect(store.upsert({ ...task('lines'), prompt: '第一行\n第二行' })).resolves.toBeUndefined()
  })

  it('reads a version 1 record written before prompts existed', async () => {
    const { root, store } = fixture()
    const directory = path.join(root, 'user-7')
    fs.mkdirSync(directory, { recursive: true })
    const legacy = {
      version: 1, userId: 7, taskId: 'video-legacy', group: '生图分组', model: 'grok-imagine-video',
      requestId: 'request-1', createdAt: '2026-08-14T00:00:00.000Z',
    }
    fs.writeFileSync(path.join(directory, 'video-tasks.json'), `${JSON.stringify({ version: 1, userId: 7, tasks: [legacy] })}\n`, 'utf8')

    // A task submitted before the upgrade still has to be resumable; it just
    // has no prompt to put on the finished asset.
    await expect(store.list(7)).resolves.toEqual([{ ...legacy, version: AI_VIDEO_TASK_VERSION }])
    expect(fs.readdirSync(directory).some((entry) => entry.includes('.corrupt-'))).toBe(false)
  })

  it('rejects an unknown schema version rather than reading fields it cannot vouch for', async () => {
    const { root, store } = fixture()
    const directory = path.join(root, 'user-7')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(
      path.join(directory, 'video-tasks.json'),
      `${JSON.stringify({ version: AI_VIDEO_TASK_VERSION + 1, userId: 7, tasks: [task()] })}\n`,
      'utf8',
    )
    expect(await store.list(7)).toEqual([])
    expect(fs.readdirSync(directory).some((entry) => entry.includes('.corrupt-'))).toBe(true)
  })

  it('keeps one prompt quoting a URL from condemning every task waiting to resume', async () => {
    const { root, store } = fixture()
    // The tripwire against credentials and endpoints still runs over the rest
    // of the record, but a prompt is text the user wrote and is never fetched.
    const quoting = { ...task('video-quoting'), prompt: '参考 https://example.com/board 的构图' }
    await store.upsert(quoting)
    await store.upsert(task('video-other'))
    const reopened = new AiVideoTaskStore({ rootDirectory: root })
    expect((await reopened.list(7)).map(({ taskId }) => taskId)).toEqual(['video-other', 'video-quoting'])

    const filePath = path.join(root, 'user-7', 'video-tasks.json')
    const state = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { tasks: Record<string, unknown>[] }
    state.tasks[0].group = 'https://evil.example/relay'
    fs.writeFileSync(filePath, `${JSON.stringify(state)}\n`, 'utf8')
    expect(await new AiVideoTaskStore({ rootDirectory: root }).list(7)).toEqual([])
  })

  it('preserves all existing paid task ids when the recovery store reaches its limit', async () => {
    const { root, store } = fixture()
    const tasks = Array.from({ length: 200 }, (_, index) => ({
      ...task(`video-${index}`), requestId: `request-${index}`,
    }))
    const directory = path.join(root, 'user-7')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'video-tasks.json'), `${JSON.stringify({ version: 1, userId: 7, tasks })}\n`, 'utf8')

    await expect(store.upsert(task('video-new'))).rejects.toThrow('200 条上限')
    expect((await store.list(7)).map(({ taskId }) => taskId)).toEqual(tasks.map(({ taskId }) => taskId))

    await expect(store.upsert({ ...tasks[199], group: 'grok' })).resolves.toBeUndefined()
    const updated = await store.list(7)
    expect(updated).toHaveLength(200)
    expect(updated[0]).toMatchObject({ taskId: tasks[199].taskId, group: 'grok' })
  })

  it('reserves the final slot atomically and prevents ordinary writes from stealing it', async () => {
    const { root, store } = fixture()
    const tasks = Array.from({ length: 199 }, (_, index) => ({
      ...task(`video-${index}`), requestId: `request-${index}`,
    }))
    const directory = path.join(root, 'user-7')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'video-tasks.json'), `${JSON.stringify({ version: 1, userId: 7, tasks })}\n`, 'utf8')

    const reservationId = await store.reserve(7)
    await expect(store.reserve(7)).rejects.toThrow('200 条上限')
    await expect(store.upsert(task('video-unreserved'))).rejects.toThrow('200 条上限')

    await store.commitReservation(reservationId, task('video-reserved'))
    expect(await store.list(7)).toHaveLength(200)
    await expect(store.releaseReservation(7, reservationId)).resolves.toBeUndefined()
  })

  // 视频剪辑页关掉软件再打开时，按请求号找回那一段（审查清单 JJ-1）。
  it('drops a finished task and remembers which clip its request became', async () => {
    const { root, store } = fixture()
    await store.upsert(task('video-done'))
    await store.upsert({ ...task('video-waiting'), requestId: 'request-2' })
    const clip = { assetId: 'C'.repeat(43), width: 720, height: 1280, durationSeconds: 6 }
    await store.finish(task('video-done'), clip)

    const reopened = new AiVideoTaskStore({ rootDirectory: root, now: () => new Date('2026-10-26T00:00:00.000Z') })
    expect((await reopened.list(7)).map(({ taskId }) => taskId)).toEqual(['video-waiting'])
    await expect(reopened.findFinished(7, 'request-1')).resolves.toMatchObject({ requestId: 'request-1', taskId: 'video-done', ...clip })
    await expect(reopened.findFinished(7, 'request-2')).resolves.toBeNull()
    await expect(reopened.findFinished(8, 'request-1')).resolves.toBeNull()
    await expect(reopened.findFinished(7, 'bad\u0000id')).resolves.toBeNull()
    const content = fs.readFileSync(path.join(root, 'user-7', 'video-tasks.json'), 'utf8')
    expect(content).not.toMatch(/apiKey|accessToken|refreshToken|https?:\/\//)
  })

  it('keeps only the newest finished requests', async () => {
    const { root, store } = fixture()
    const newest = MAXIMUM_FINISHED_VIDEO_TASKS
    seedState(root, {
      version: AI_VIDEO_TASK_VERSION, userId: 7, tasks: [],
      // Newest first, the order the store writes them in and trims by.
      finished: Array.from({ length: MAXIMUM_FINISHED_VIDEO_TASKS }, (_, offset) => {
        const index = newest - 1 - offset
        return { requestId: `request-${index}`, taskId: `video-${index}`, assetId: String(index).padStart(43, 'a'), finishedAt: '2026-10-26T00:00:00.000Z' }
      }),
    })
    // Exactly at the limit nothing is dropped yet.
    await expect(store.findFinished(7, 'request-0')).resolves.toMatchObject({ taskId: 'video-0' })
    await store.finish({ userId: 7, taskId: `video-${newest}`, requestId: `request-${newest}` }, { assetId: String(newest).padStart(43, 'a') })
    await expect(store.findFinished(7, 'request-0')).resolves.toBeNull()
    await expect(store.findFinished(7, 'request-1')).resolves.toMatchObject({ taskId: 'video-1' })
    await expect(store.findFinished(7, `request-${MAXIMUM_FINISHED_VIDEO_TASKS}`)).resolves.toMatchObject({ taskId: `video-${MAXIMUM_FINISHED_VIDEO_TASKS}` })
  })

  it('drops a damaged finished entry on its own without losing the tasks still waiting', async () => {
    const { root, store } = fixture()
    await store.upsert(task('video-waiting'))
    await store.finish({ userId: 7, taskId: 'video-done', requestId: 'request-done' }, { assetId: 'C'.repeat(43) })
    const filePath = path.join(root, 'user-7', 'video-tasks.json')
    const state = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { finished: Record<string, unknown>[] }
    state.finished.push({ ...state.finished[0], requestId: 'request-bad', assetId: '../escape' })
    state.finished.push({ ...state.finished[0], requestId: 'https://evil.example/relay' })
    fs.writeFileSync(filePath, `${JSON.stringify(state)}\n`, 'utf8')

    const reopened = new AiVideoTaskStore({ rootDirectory: root })
    expect((await reopened.list(7)).map(({ taskId }) => taskId)).toEqual(['video-waiting'])
    await expect(reopened.findFinished(7, 'request-done')).resolves.toMatchObject({ assetId: 'C'.repeat(43) })
    await expect(reopened.findFinished(7, 'request-bad')).resolves.toBeNull()
    await expect(reopened.findFinished(7, 'https://evil.example/relay')).resolves.toBeNull()
    expect(fs.readdirSync(path.dirname(filePath)).some((entry) => entry.includes('.corrupt-'))).toBe(false)
  })

  it('writes no finished list until there is one, so the file stays what older builds wrote', async () => {
    const { root, store } = fixture()
    await store.upsert(task())
    const state = JSON.parse(fs.readFileSync(path.join(root, 'user-7', 'video-tasks.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(state).sort()).toEqual(['tasks', 'userId', 'version'])
  })

  it('remembers a request sent without a task id until it is cleared or its task is recorded', async () => {
    const { root, store } = fixture()
    const now = () => new Date('2026-10-28T00:00:00.000Z')
    const dated = new AiVideoTaskStore({ rootDirectory: root, now })
    await expect(dated.markUnconfirmed(7, 'request-1')).resolves.toBe(false)
    await dated.markUnconfirmed(7, 'request-2')
    // Sent again under the same id: the earlier, unclear attempt is reported so it is not forgotten.
    await expect(dated.markUnconfirmed(7, 'request-2')).resolves.toBe(true)

    const reopened = new AiVideoTaskStore({ rootDirectory: root })
    await expect(reopened.findUnconfirmed(7, 'request-1')).resolves.toEqual({ requestId: 'request-1', submittedAt: '2026-10-28T00:00:00.000Z' })
    await expect(reopened.findUnconfirmed(8, 'request-1')).resolves.toBeNull()
    await expect(reopened.findUnconfirmed(7, 'bad\u0000id')).resolves.toBeNull()
    await expect(reopened.markUnconfirmed(7, 'bad\u0000id')).rejects.toThrow('请求标识格式错误')

    // The task id came back: the request is no longer unclear, in the same write that records the task.
    const reservation = await store.reserve(7)
    await store.commitReservation(reservation, task())
    await expect(store.findUnconfirmed(7, 'request-1')).resolves.toBeNull()
    await store.clearUnconfirmed(7, 'request-2')
    await expect(store.findUnconfirmed(7, 'request-2')).resolves.toBeNull()
    const state = JSON.parse(fs.readFileSync(path.join(root, 'user-7', 'video-tasks.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(state).sort()).toEqual(['tasks', 'userId', 'version'])
    seedState(root, { ...state, notSubmitted: ['request-2'] })
    await expect(store.isNotSubmitted(7, 'request-2')).resolves.toBe(false)
  })

  it('keeps only the newest unclear requests and drops a damaged one on its own', async () => {
    const { root, store } = fixture()
    const newest = MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS
    const filePath = seedState(root, {
      version: AI_VIDEO_TASK_VERSION, userId: 7, tasks: [task('video-waiting')],
      // Newest first, the order the store writes them in and trims by.
      unconfirmed: Array.from({ length: MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS }, (_, offset) => ({
        requestId: `request-${newest - 1 - offset}`, submittedAt: '2026-10-28T00:00:00.000Z',
      })),
    })
    // Exactly at the limit nothing is dropped yet.
    await expect(store.findUnconfirmed(7, 'request-0')).resolves.toMatchObject({ requestId: 'request-0' })
    await store.markUnconfirmed(7, `request-${newest}`)
    await expect(store.findUnconfirmed(7, 'request-0')).resolves.toBeNull()
    await expect(store.findUnconfirmed(7, `request-${MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS}`)).resolves.toMatchObject({ requestId: `request-${MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS}` })

    // A request id is whatever the page sent; one that looks like an endpoint must not condemn the paid tasks.
    await store.markUnconfirmed(7, 'https://evil.example/relay')
    const state = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { unconfirmed: Record<string, unknown>[] }
    state.unconfirmed.push({ requestId: 'request-undated', submittedAt: 'yesterday' })
    fs.writeFileSync(filePath, `${JSON.stringify(state)}\n`, 'utf8')
    const reopened = new AiVideoTaskStore({ rootDirectory: root })
    expect((await reopened.list(7)).map(({ taskId }) => taskId)).toEqual(['video-waiting'])
    await expect(reopened.findUnconfirmed(7, 'https://evil.example/relay')).resolves.toBeNull()
    await expect(reopened.findUnconfirmed(7, 'request-undated')).resolves.toBeNull()
    await expect(reopened.findUnconfirmed(7, 'request-50')).resolves.toMatchObject({ requestId: 'request-50' })
    expect(fs.readdirSync(path.dirname(filePath)).some((entry) => entry.includes('.corrupt-'))).toBe(false)
  })
})
