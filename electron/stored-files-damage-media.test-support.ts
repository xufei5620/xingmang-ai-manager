import { randomUUID } from 'node:crypto'
import { readFile, readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { AiVideoTaskStore } from './ai-video-task-store'
import { createGenerationDesk, generationUnresolvedMessage } from './generation-desk'
import { createGenerationStore } from './generation-store'
import { countMissingWorks, noteKnownWork } from './media-root-known-works'
import { readAbandoned } from './media-root-move'
import { fixture, folders, hash, now, png, save } from './media-root-move.test-support'
import { readMediaRootTable } from './media-root-registry'
import { accountScope, mediaRootTablePath } from './media-root-setup'
import { recoveryRoot } from './recovery-delivery'
import { recoveryRecordPath } from './recovery-record-index'
import { readRecoverySources } from './recovery-sources'
import { damageFile, damageSuite, knownOverwrite } from './stored-files-damage-fixtures.test-support'

const userId = 7
const unreadable = /找回记录格式无效|作品待核对/
const moveError = /找回记录格式无效|搬家记录无法核对/

function home(root: string) {
  // This root belongs to withStore, not the media move suite's afterEach.
  const f = fixture(root, userId)
  const index = folders.indexOf(root)
  if (index !== -1) folders.splice(index, 1)
  return f
}

async function withFolder(root: string) {
  const f = home(root)
  await f.manager.takeOver(userId)
  await f.manager.chooseFirstRoot(userId, f.a)
  const session = f.manager.capture(userId)
  const active = await recoveryRoot(session)
  const desk = () => createGenerationDesk({
    capture: f.manager.capture, limiter: { acquire: async () => undefined }, readSpace: async () => null,
  })
  return { ...f, session, active, desk, budget: path.join(f.userData, 'budget', 'v1', accountScope(session)) }
}

function sharded(directory: string, id: string) {
  return path.join(directory, id.slice(0, 2), id + '.json')
}

function backupOf(file: string) {
  return path.join(path.dirname(file), '.' + path.basename(file) + '.bak')
}

function registerRecoveryTests() {
  for (const source of ['chat-video', 'canvas-video'] as const) {
    damageSuite(source + ' tasks left by the classic app', async (root, kind) => {
      const f = home(root)
      const { oldRoot, assertCurrent } = f.manager.capture(userId)
      const rootDirectory = path.join(oldRoot, source + '-tasks')
      const tasks = new AiVideoTaskStore({ rootDirectory })
      await tasks.commitReservation(await tasks.reserve(userId), {
        version: 2, userId, taskId: 'old-task', requestId: 'old-request', group: '视频', model: 'm', createdAt: now,
        ...(source === 'canvas-video' ? { projectId: randomUUID() } : {}),
      })
      const read = async () => (await readRecoverySources(oldRoot, userId, assertCurrent))[source]
      expect((await read()).tasks).toMatchObject([{ taskId: 'old-task' }])
      const file = path.join(rootDirectory, 'user-7', 'video-tasks.json')
      const bytes = await damageFile(file, kind)
      expect(await read()).toMatchObject({ damaged: true, tasks: [] })
      expect(await f.manager.takeOver(userId)).toMatchObject({ waiting: 0, needsReview: 1 })
      expect(await readFile(file)).toEqual(bytes)
    })

    damageSuite(source + ' tasks after takeover', async (root, kind) => {
      const f = home(root)
      await f.manager.takeOver(userId)
      const rootDirectory = path.join(f.manager.capture(userId).oldRoot, source + '-tasks-after-takeover')
      const tasks = () => new AiVideoTaskStore({ rootDirectory, strict: true })
      await tasks().markUnconfirmed(userId, 'first')
      expect(await tasks().findUnconfirmed(userId, 'first')).toMatchObject({ requestId: 'first' })
      const file = path.join(rootDirectory, 'user-7', 'video-tasks.json')
      const bytes = await damageFile(file, kind)
      await expect(tasks().list(userId)).rejects.toThrow(/找回记录格式无效|无法核对旧版视频任务记录/)
      await expect(tasks().markUnconfirmed(userId, 'next')).rejects.toThrow(/找回记录格式无效|无法核对旧版视频任务记录/)
      expect(await readFile(file)).toEqual(bytes)
    })
  }

  damageSuite('recovery inbox state', async (root, kind) => {
    const f = home(root)
    await f.manager.takeOver(userId)
    expect(await f.login()).toMatchObject({ created: false, mediaRoot: 'missing' })
    const file = path.join(f.inbox, 'state.json')
    const bytes = await damageFile(file, kind)
    await expect(f.login()).rejects.toThrow('找回记录格式无效')
    expect(await f.manager.images.flush(userId)).toBe('review')
    expect(await readFile(file)).toEqual(bytes)
  })

  for (const target of ['receipt', 'receipt backup', 'object index row']) {
    damageSuite('recovered work ' + target, async (root, kind) => {
      const f = home(root)
      const { oldRoot } = f.manager.capture(userId)
      save(path.join(oldRoot, 'ai-unsaved-images', 'user-7', hash(png) + '.png'), png)
      expect(await f.manager.takeOver(userId)).toMatchObject({ waiting: 1 })
      await f.manager.chooseFirstRoot(userId, f.a)
      expect(await f.manager.images.flush(userId)).toBe('complete')
      const [record] = await f.records()
      expect(record).toMatchObject({ phase: 'delivered', source: 'stashed-image' })
      const receipt = recoveryRecordPath(f.inbox, record.deliveryId)
      const row = sharded(path.join(f.account(f.a), 'objects', 'v1'), record.deliveryId)
      const file = target === 'object index row' ? row : target === 'receipt' ? receipt : backupOf(receipt)
      const bytes = await damageFile(file, kind)
      if (file !== row) await expect(f.login()).rejects.toThrow('找回记录不完整或存在冲突')
      expect(await f.manager.images.flush(userId)).toBe('review')
      expect(await readFile(file)).toEqual(bytes)
    })
  }
}

function registerGenerationTests() {
  damageSuite('standalone project identity', async (root, kind) => {
    const { active, desk } = await withFolder(root)
    const id = await desk().standaloneProject(userId)
    expect(await desk().standaloneProject(userId)).toBe(id)
    const file = path.join(active.directory, 'requests', 'standalone.json')
    const bytes = await damageFile(file, kind)
    await expect(desk().standaloneProject(userId)).rejects.toThrow(unreadable)
    expect(await readFile(file)).toEqual(bytes)
  })

  for (const backup of [false, true]) {
    damageSuite(backup ? 'automatic run backup' : 'paused automatic generation run', async (root, kind) => {
      const { desk, budget } = await withFolder(root)
      const runId = randomUUID()
      if (backup) await desk().continueRun(userId, runId)
      await desk().stopRun(userId, runId)
      const paused = await desk().inspectRun(userId, runId)
      expect(paused).toMatchObject({ paused: 'stopped' })
      const primary = path.join(budget, 'runs', runId + '.json')
      const file = backup ? backupOf(primary) : primary
      const bytes = await damageFile(file, kind)
      await expect(desk().continueRun(userId, runId)).rejects.toThrow(unreadable)
      if (backup) expect(await desk().inspectRun(userId, runId)).toEqual(paused)
      else await expect(desk().inspectRun(userId, runId)).rejects.toThrow(unreadable)
      expect(await readFile(file)).toEqual(bytes)
    })
  }

  for (const target of ['request', 'request backup', 'ledger entry', 'ledger entry backup']) {
    damageSuite('generation ' + target, async (root, kind) => {
      const { desk, session, active, budget } = await withFolder(root)
      const projectId = randomUUID()
      const requestId = randomUUID()
      const input = { projectId, requestId, operationId: randomUUID(), trigger: 'manual' as const, unitCount: 1 }
      const send = vi.fn(async () => ({ kind: 'content' as const, files: [png] }))
      const { request } = await desk().generate(userId, input, send)
      expect(request.phase).toBe('saved')
      const store = createGenerationStore(session, active, Date.now)
      const entry = await store.readEntry(input)
      expect(entry).toMatchObject({ phase: 'armed', requestId })
      expect(await store.readRequest(input)).toEqual(request)
      const directory = target.startsWith('request') ? path.join(active.directory, 'requests', 'v1') : path.join(budget, 'entries')
      const primary = sharded(path.join(directory, projectId), requestId)
      const file = target.endsWith('backup') ? backupOf(primary) : primary
      const bytes = await damageFile(file, kind)
      const reopened = desk()
      if (target === 'request') {
        expect(await reopened.list(userId, projectId)).toEqual({ requests: [], damaged: 1 })
        await expect(reopened.generate(userId, { ...input, requestId: randomUUID() }, send)).rejects.toThrow(generationUnresolvedMessage)
        await expect(reopened.noteRecheck(userId, input, null)).rejects.toThrow(unreadable)
      } else {
        if (target === 'request backup') {
          await expect(reopened.noteRecheck(userId, input, null)).rejects.toThrow(unreadable)
        } else {
          await expect(session.locked(() => store.writeEntry(entry, entry!), active.directory)).rejects.toThrow(unreadable)
          if (target === 'ledger entry') {
            expect(await store.entries()).toEqual([])
            await expect(store.readEntry(input)).rejects.toThrow(unreadable)
          } else expect(await store.readEntry(input)).toEqual(entry)
        }
        expect(await store.readRequest(input)).toEqual(request)
        expect(await reopened.generate(userId, input, send)).toMatchObject({ sent: false, request: { phase: 'saved' } })
      }
      expect(send).toHaveBeenCalledTimes(1)
      expect(await readFile(file)).toEqual(bytes)
    })
  }
}

function registerRootTests() {
  for (const target of ['registry', 'marker', 'manifest']) {
    damageSuite('media folder ' + target, async (root, kind) => {
      const f = await withFolder(root)
      expect(await f.manager.mediaRoots.describe(userId)).toMatchObject({ directory: f.a })
      const file = target === 'registry' ? mediaRootTablePath(f.session)
        : target === 'marker' ? path.join(f.a, '.xingmang-media-root.json') : path.join(f.active.directory, 'manifest.json')
      const bytes = await damageFile(file, kind)
      expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
      expect(await f.manager.mediaRoots.describe(userId)).toMatchObject({ directory: null })
      await expect(f.manager.chooseFirstRoot(userId, f.a)).rejects.toThrow(/找回记录格式无效|已经设置过了/)
      expect(await readFile(file)).toEqual(bytes)
    })
  }

  damageSuite('known works in a previous copy of the media folder', async (root, kind) => {
    const { session, active, a, registry } = await withFolder(root)
    // A copy made before the last work was added still has the same identity.
    await noteKnownWork(session, active, randomUUID())
    const missing = () => countMissingWorks(session, a, active.rootId, active.generation)
    expect(await missing()).toBe(1)
    const file = path.join(registry, 'known-works.json')
    const bytes = await damageFile(file, kind)
    expect(await missing()).toBe(kind === 'unknown' ? 1 : 0)
    expect(await readFile(file)).toEqual(bytes)
  })

  knownOverwrite('keeps newer known works when signing in again', async root => {
    const f = await withFolder(root)
    await noteKnownWork(f.session, f.active, randomUUID())
    const file = path.join(f.registry, 'known-works.json')
    const bytes = await damageFile(file, 'future')
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    return (await readFile(file)).equals(bytes)
  })
}

function registerMoveTests() {
  for (const target of ['journal', 'abandoned moves']) {
    damageSuite('media move ' + target, async (root, kind) => {
      const f = await withFolder(root)
      // End the login during copying. This leaves a real journal on disk.
      await expect(f.move(f.b, { readSpace: async () => null, onProgress: f.expire })).rejects.toThrow('搬家停在一半')
      expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
      if (target === 'journal') {
        const bytes = await damageFile(f.transaction, kind)
        expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
        await expect(f.manager.mediaRoots.continueMove(userId)).rejects.toThrow(moveError)
        await expect(f.manager.mediaRoots.cancelMove(userId)).rejects.toThrow(moveError)
        expect(await readFile(f.transaction)).toEqual(bytes)
      } else {
        await rename(f.b, f.b + '-away')
        await f.manager.mediaRoots.cancelMove(userId)
        const read = () => readAbandoned(f.manager.capture(userId))
        const { ids } = await read()
        expect(ids).toHaveLength(1)
        const file = path.join(f.registry, 'abandoned-moves.json')
        const bytes = await damageFile(file, kind)
        if (kind === 'unknown') expect((await read()).ids).toEqual(ids)
        else await expect(read()).rejects.toThrow(moveError)
        expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
        expect(await readFile(file)).toEqual(bytes)
      }
    })
  }

  for (const target of ['registry backup', 'move.json', 'commit.json', 'files-00001.json']) {
    damageSuite('completed media move ' + target, async (root, kind) => {
      const f = await withFolder(root)
      const project = await f.desk().standaloneProject(userId)
      expect(await f.move(f.b, { readSpace: async () => null })).toMatchObject({ files: 1 })
      expect(await f.desk().standaloneProject(userId)).toBe(project)
      const moves = path.join(f.account(f.b), 'moves', 'v1')
      const [id] = await readdir(moves)
      const file = target === 'registry backup' ? path.join(f.registry, '.roots.json.bak') : path.join(moves, id, target)
      if (target === 'registry backup') {
        const read = () => readMediaRootTable(f.session, file)
        expect((await read())?.table.activeRootId).toBe(f.active.rootId)
        const bytes = await damageFile(file, kind)
        await expect(read()).rejects.toThrow(/找回记录格式无效|素材位置或清单无法核实/)
        expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
        expect(await readFile(file)).toEqual(bytes)
      } else if (target === 'files-00001.json') {
        // With the table in place, login consults the list only when the
        // move's final receipt is missing. It must never rewrite the list.
        const commit = path.join(moves, id, 'commit.json')
        const before = await readFile(commit)
        await rename(commit, commit + '-away')
        const bytes = await damageFile(file, kind)
        expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
        if (kind === 'unknown' || kind === 'future') expect(await readFile(commit)).toEqual(before)
        else await expect(readFile(commit)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(file)).toEqual(bytes)
      } else {
        // Reinstall: the table is gone, so rebuilding it must check this
        // generation's predecessor locations and its matching receipt.
        await rename(mediaRootTablePath(f.session), path.join(f.registry, 'saved-table'))
        const inspect = () => f.manager.mediaRoots.inspect(userId, f.b)
        expect(await inspect()).toMatchObject({ kind: 'rebuild' })
        const bytes = await damageFile(file, kind)
        if (target === 'move.json' && (kind === 'unknown' || kind === 'future')) {
          expect(await inspect()).toMatchObject({ kind: 'rebuild' })
        } else {
          await expect(inspect()).rejects.toThrow(/找回记录格式无效|搬家记录不完整/)
        }
        expect(await readFile(file)).toEqual(bytes)
      }
    })
  }

  knownOverwrite('keeps a newer registry backup when moving again', async root => {
    const f = await withFolder(root)
    const options = { readSpace: async () => null }
    await f.move(f.b, options)
    const file = backupOf(mediaRootTablePath(f.session))
    expect((await readMediaRootTable(f.session, file))?.table.activeRootId).toBe(f.active.rootId)
    const bytes = await damageFile(file, 'future')
    await f.move(f.c, options)
    return (await readFile(file)).equals(bytes)
  })
}

export function registerMediaTests(): void {
  registerRecoveryTests()
  registerGenerationTests()
  registerRootTests()
  registerMoveTests()
}
