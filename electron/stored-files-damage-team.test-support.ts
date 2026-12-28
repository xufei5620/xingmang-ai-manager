import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { readJournal } from './group-chat/adoption'
import { FakeFolders, FakeGroupChatPort } from './group-chat/fake-port.test-support'
import { createGroupChatFolders } from './group-chat/folder-list'
import { createGroupChatService, type GroupChatService } from './group-chat/service'
import { GroupChatStore } from './group-chat/store'
import { createFakeAgents } from './orchestration/fake-agents.test-support'
import { createTeamworkService } from './orchestration/service'
import { createTeamworkStore } from './orchestration/store'
import { damageFile, damageSuite, knownOverwrite, type Damage } from './stored-files-damage-fixtures.test-support'
import { createTaskRollbackService } from './task-rollback/service'
import type { UiResult } from './ui-bridge/core/common'
import { until } from './until.test-support'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const original = '{"text":"original document"}'
const revised = '{"text":"revised document"}'
const provider = { providerId: 'codex', providerName: 'Codex' }

function data<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.customerMessage)
  return result.data
}

function rollback(root: string) {
  return createTaskRollbackService({
    rootDirectory: path.join(root, 'task-rollback'),
    getLease: () => lease,
    trashItem: async () => { throw new Error('Unexpected recycle request') },
  })
}

async function recordChange(root: string, taskId: string) {
  const { recorder } = rollback(root)
  const name = `${taskId}.json`
  const target = path.join(root, name)
  await writeFile(target, original)
  await recorder.beginTask({ taskId, folder: root, projectId: 'project', conversationId: taskId, title: taskId, ...provider })
  const pending = await recorder.prepareWrite({ taskId, path: name, kind: 'write', ...provider })
  if (!pending.ok) throw new Error(pending.customerMessage)
  await writeFile(target, 'edited')
  await recorder.settleWrite(taskId, pending.changeId)
  await recorder.finishTask(taskId, 'completed')
  expect(data(await rollback(root).domain.getTaskSnapshot({ taskId })).files).toMatchObject([{ canRollback: true, relativeLocation: name }])
  return target
}

function registerTaskTests() {
  knownOverwrite('resuming paused teamwork with a newer rollback record', async root => {
    const folder = path.join(root, 'project')
    await mkdir(folder)
    const target = path.join(folder, 'note.txt')
    await writeFile(target, '原文')
    const agents = createFakeAgents([
      { providerId: 'claude', displayName: 'Claude Code', available: true, unavailableLabel: null, billingSource: 'xingmang-account', asksBeforeWriting: true },
    ], turn => {
      if (turn.purpose === 'plan') turn.finish({
        title: '周报', main: 1,
        tasks: [{ title: '整理', goal: '完成', requirements: ['写清楚'], steps: ['撰写'], reads: [], writes: ['note.txt'], after: [], provider: 'claude' }],
      })
    })
    const open = () => createTeamworkService({
      rootDirectory: path.join(root, 'teamwork'), getLease: () => lease, agents: agents.port,
      recorder: rollback(root).recorder, resolveProject: async () => ({ folder, displayName: 'project' }),
    })
    const before = open()
    const conversationId = 'paused'
    try {
      data(await before.domain.create({
        clientRequestId: 'first', conversationId, projectId: 'project', coordinatorProviderId: 'claude', permissionMode: 'auto', text: '整理笔记',
      }))
      const { teamworkId, revision } = await until(async () => {
        const plan = data(await before.domain.getByConversation({ conversationId }))
        if (plan?.status !== 'awaiting-start') throw new Error('Waiting for the plan')
        return plan
      })
      data(await before.domain.start({ teamworkId, revision }))
      const work = await until(() => {
        const turn = agents.turns.find(item => item.purpose === 'work')
        if (!turn) throw new Error('Waiting for the work turn')
        return turn
      })
      const permission = await work.request({ kind: 'files', files: [{ path: 'note.txt', operation: 'write' }] })
      expect(permission.allow).toBe(true)
      await writeFile(target, '修订')
      permission.done()
      expect(data(await before.domain.stop({ teamworkId })).status).toBe('stopped')
    } finally {
      await before.dispose()
    }
    const after = open()
    try {
      const stopped = data(await after.domain.getByConversation({ conversationId }))
      if (!stopped) throw new Error('Missing paused teamwork')
      const { teamworkId, revision } = stopped
      const task = { taskId: teamworkId }
      expect(data(await rollback(root).domain.getTaskSnapshot(task)).files).toMatchObject([{ canRollback: true }])
      const file = path.join(root, 'task-rollback', 'xm-7', teamworkId, 'task.json')
      const newer = await damageFile(file, 'future', { versionKey: 'schemaVersion' })
      data(await after.domain.resume({ teamworkId, revision }))
      expect(await readFile(target, 'utf8')).toBe('修订')
      return (await readFile(file)).equals(newer)
    } finally {
      await after.dispose()
    }
  })

  damageSuite('teamwork records', async (root, kind) => {
    const rootDirectory = path.join(root, 'teamwork')
    const store = createTeamworkStore(rootDirectory)
    for (const id of ['first', 'second']) {
      await store.save({
        schemaVersion: 1, teamworkId: id, conversationId: id, projectId: 'project', owner: { siteId: 'xm', userId: 7 },
        folder: { requested: root, real: root }, folderName: 'project', permissionMode: 'ask', coordinatorProviderId: 'codex',
        request: id, title: id, revision: 1, status: 'completed', planProblem: null, reviewEnabled: true, hold: null,
        coordinatorSessionId: null, providers: [], tasks: [], rounds: [], allowance: 0, requestIds: [id],
        entries: [], summary: [id], primaryTaskId: null, updatedAt: new Date().toISOString(),
      })
    }
    expect(await store.load(lease)).toHaveLength(2)
    const file = path.join(rootDirectory, 'xm-7', 'first.json')
    const bytes = await damageFile(file, kind, { versionKey: 'schemaVersion' })
    const service = createTeamworkService({
      rootDirectory, getLease: () => lease, agents: createFakeAgents([], () => undefined).port,
      recorder: rollback(root).recorder, resolveProject: async () => null,
    })
    try {
      const ids = data(await service.domain.list()).map((item) => item.teamworkId).sort()
      expect(ids).toEqual(kind === 'unknown' ? ['first', 'second'] : ['second'])
      const opened = data(await service.domain.getByConversation({ conversationId: 'first' }))
      expect(opened?.teamworkId ?? null).toBe(kind === 'unknown' ? 'first' : null)
      if (kind === 'future') {
        expect(await service.domain.start({ teamworkId: 'first', revision: 1 })).toMatchObject({ ok: false, error: { code: 'TEAMWORK_NOT_FOUND' } })
      }
    } finally {
      await service.dispose()
    }
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('task rollback records', async (root, kind) => {
    const target = await recordChange(root, 'first')
    await recordChange(root, 'second')
    const file = path.join(root, 'task-rollback', 'xm-7', 'first', 'task.json')
    const bytes = await damageFile(file, kind, { versionKey: 'schemaVersion' })
    const { domain } = rollback(root)
    const opened = await domain.getTaskSnapshot({ taskId: 'first' })
    if (kind === 'unknown') expect(data(opened).files).toMatchObject([{ canRollback: true }])
    else {
      expect(opened).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
      expect(await domain.previewRollback({ taskId: 'first', scope: 'whole-task' })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    }
    expect(data(await domain.getTaskSnapshot({ taskId: 'second' })).files).toMatchObject([{ canRollback: true }])
    expect(await readFile(target, 'utf8')).toBe('edited')
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('task rollback original file copies', async (root, kind) => {
    const target = await recordChange(root, 'first')
    const copies = path.join(root, 'task-rollback', 'xm-7', 'first', 'files')
    const file = path.join(copies, (await readdir(copies))[0])
    expect(await readFile(file, 'utf8')).toBe(original)
    // 副本是原文件的字节，样本选 JSON；新字段和版本号也会改变副本的大小。
    const bytes = await damageFile(file, kind, { versionKey: null })
    const snapshot = data(await rollback(root).domain.getTaskSnapshot({ taskId: 'first' }))
    expect(snapshot.files).toMatchObject([{ canRollback: false, cannotRollbackCode: 'backup-missing-or-expired' }])
    expect(await readFile(target, 'utf8')).toBe('edited')
    expect(await readFile(file)).toEqual(bytes)
  })
}

function registerFolderTests() {
  damageSuite('group chat project folders', async (root, kind) => {
    const projects = path.join(root, 'projects')
    const lists = path.join(root, 'group-chat-folders')
    await mkdir(projects)
    const open = () => createGroupChatFolders({
      root: lists, platform: process.platform, home: root, projectsDirectory: () => projects,
      currentLease: () => lease, pickFolder: async () => projects,
    })
    const { folderId, name } = await open().create('sample', lease)
    expect(await open().list()).toEqual([{ folderId, name }])
    const file = path.join(lists, 'xm-7.json')
    let bytes: Buffer
    if (kind === 'unknown' || kind === 'future') {
      // 名单是数组，没有格式版本。新字段只能放到名单项上。
      const entries: object[] = JSON.parse(await readFile(file, 'utf8'))
      const extra = kind === 'future' ? { version: 999 } : { futureOption: 'keep' }
      bytes = Buffer.from(JSON.stringify(entries.map((entry) => ({ ...entry, ...extra }))))
      await writeFile(file, bytes)
      expect(await open().list()).toEqual([{ folderId, name }])
    } else {
      bytes = await damageFile(file, kind)
      const reopened = open()
      await expect(reopened.list()).rejects.toThrow()
      await expect(reopened.choose()).rejects.toThrow()
    }
    expect(await readFile(file)).toEqual(bytes)
  })
}

interface GroupSample {
  service: GroupChatService
  store: GroupChatStore
  open(): GroupChatService
  groupId: string
  groupRoot: string
  project: string
}

function groupSuite(name: string, check: (sample: GroupSample, kind: Damage) => Promise<void>) {
  damageSuite(name, async (root, kind) => {
    const port = new FakeGroupChatPort()
    const folders = new FakeFolders(path.join(root, 'projects'))
    const project = folders.add('shop', { 'note.json': original })
    const directory = path.join(root, 'group-chats')
    const store = new GroupChatStore(directory, lease)
    const open = () => createGroupChatService({
      root: directory, port, folders, currentLease: () => lease, freeBytes: async () => 100 * 1024 ** 3,
      pictures: { draw: async () => { throw new Error('Unexpected preview') }, dispose: () => undefined },
    })
    const service = open()
    try {
      const { groupId } = data(await service.start({
        text: '修改说明', clientRequestId: 'request-1', providerIds: ['codex', 'claude'], folder: { kind: 'project', folderId: 'shop' },
      }))
      await until(() => expect(port.sends).toHaveLength(2))
      port.finish('codex', { 'note.json': revised }, original)
      port.finish('claude', { 'note.json': 'other' }, 'other answer')
      await until(async () => expect(data(await service.getSnapshot()).groups[0].members.map(({ state }) => state)).toEqual(['ready', 'ready']))
      await check({ service, store, open, groupId, groupRoot: store.groupRoot(groupId), project }, kind)
      expect(port.sends).toHaveLength(2)
    } finally {
      await service.prepareToQuit()
      service.dispose()
    }
  })
}

function registerGroupTests() {
  groupSuite('group chat records', async ({ service, store, open, groupRoot, groupId }, kind) => {
    await service.prepareToQuit()
    const { groups: [group] } = await store.loadAll()
    expect(group.groupId).toBe(groupId)
    const other = (groupId[0] === 'a' ? 'b' : 'a') + groupId.slice(1)
    await store.create({ ...group, groupId: other, requests: [] })
    const file = path.join(groupRoot, 'group.json')
    const bytes = await damageFile(file, kind, { versionKey: 'formatVersion' })
    const reopened = open()
    try {
      const { groups, unreadable } = data(await reopened.getSnapshot())
      expect(unreadable).toBe(kind === 'unknown' ? 0 : 1)
      expect(groups.map((item) => item.groupId).sort()).toEqual(kind === 'unknown' ? [groupId, other].sort() : [other])
      if (kind === 'future') {
        expect(await reopened.selectVersion({ groupId, providerId: 'codex', version: 1 })).toMatchObject({ ok: false, error: { code: 'GROUP_NOT_FOUND' } })
      }
    } finally {
      await reopened.prepareToQuit()
      reopened.dispose()
    }
    expect(await readFile(file)).toEqual(bytes)
  })

  // 两种清单都没有格式版本。顶层 version 与其他陌生字段一样不参与解析。
  for (const manifest of ['base.json', 'version.json']) {
    groupSuite(`group chat ${manifest}`, async ({ service, groupRoot, groupId }, kind) => {
      const version = { groupId, providerId: 'codex', version: 1 }
      const healthy = data(await service.describeVersion(version))
      expect(healthy.files).toMatchObject([{ relativePath: 'note.json', change: 'modified' }])
      const file = manifest === 'base.json' ? path.join(groupRoot, manifest) : path.join(groupRoot, 'versions', 'codex', '1', manifest)
      const bytes = await damageFile(file, kind, { versionKey: null })
      const described = await service.describeVersion(version)
      if (kind === 'unknown' || kind === 'future') expect(data(described)).toEqual(healthy)
      else expect(described).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      if (manifest === 'version.json') expect(data(await service.describeVersion({ ...version, providerId: 'claude' })).files).toHaveLength(1)
      expect(await readFile(file)).toEqual(bytes)
    })
  }

  groupSuite('group chat plain text answers', async ({ service, groupRoot, groupId }, kind) => {
    const answers = async () => data(await service.readRound({ groupId, round: 1 })).answers.map(({ text }) => text)
    expect(await answers()).toEqual([original, 'other answer'])
    const file = path.join(groupRoot, 'answers', 'codex', '1.txt')
    // 回复是纯文本，写成 JSON 的内容也没有格式版本，按现存的 UTF-8 文本展示。
    const bytes = await damageFile(file, kind, { versionKey: null })
    expect(await answers()).toEqual([bytes.toString('utf8'), 'other answer'])
    expect(await readFile(file)).toEqual(bytes)
  })

  for (const folder of ['base', 'work']) {
    groupSuite('group chat ' + folder + ' file contents', async ({ service, store, groupId, project }, kind) => {
      const directory = folder === 'base' ? store.baseRoot(groupId) : store.workRoot(groupId, 'codex')
      const file = path.join(directory, 'note.json')
      expect(await readFile(file, 'utf8')).toBe(folder === 'base' ? original : revised)
      const bytes = await damageFile(file, kind, { versionKey: null })
      // A completed, modified file has its own copy in versions/. Reading it
      // must not take the damaged base or the mutable work directory instead.
      const { previewId } = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
      data(await service.adopt({ previewId }))
      expect(await readFile(path.join(project, 'note.json'), 'utf8')).toBe(revised)
      expect(await readFile(file)).toEqual(bytes)
    })
  }

  groupSuite('group chat version file contents', async ({ service, store, groupId, project }, kind) => {
    const file = path.join(store.versionRoot(groupId, 'codex', 1), 'files', 'note.json')
    expect(await readFile(file, 'utf8')).toBe(revised)
    const { previewId } = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    const bytes = await damageFile(file, kind, { versionKey: null })
    expect(await service.adopt({ previewId })).toMatchObject({ ok: false, error: { code: 'FILE_CHANGED' } })
    expect(await readFile(path.join(project, 'note.json'), 'utf8')).toBe(original)
    expect(await readFile(file)).toEqual(bytes)
  })

  for (const part of ['journal', 'backup']) {
    groupSuite(`group chat adoption ${part}`, async ({ service, groupRoot, groupId, project }, kind) => {
      const { previewId } = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
      data(await service.adopt({ previewId }))
      const adoptions = path.join(groupRoot, 'adoptions')
      const directory = path.join(adoptions, (await readdir(adoptions))[0])
      expect(await readJournal(directory)).toMatchObject({ phase: 'applied' })
      const file = part === 'journal' ? path.join(directory, 'journal.json') : path.join(directory, 'backup', '0')
      if (part === 'backup') expect(await readFile(file, 'utf8')).toBe(original)
      const bytes = await damageFile(file, kind, { versionKey: null })
      if (part === 'backup') {
        expect(data(await service.undoAdoption({ groupId })).blocked).toEqual(['note.json'])
      } else if (kind === 'unknown' || kind === 'future') {
        // 写入日志没有格式版本。只读检查不推进撤销进度。
        expect(await readJournal(directory)).toMatchObject({ phase: 'applied' })
      } else {
        expect(await service.undoAdoption({ groupId })).toMatchObject({
          ok: false, error: { code: 'STORAGE_FAILED', customerMessage: expect.stringContaining('写入记录已损坏') },
        })
      }
      expect(await readFile(path.join(project, 'note.json'), 'utf8')).toBe(revised)
      expect(await readFile(file)).toEqual(bytes)
    })
  }
}

export function registerTeamTests() {
  registerTaskTests()
  registerFolderTests()
  registerGroupTests()
}
