import fs from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CodexSessionsService,
  type CodexSessionRecoveryWarning,
  type CodexSessionsOptions,
} from './codex-sessions'
import { setRelocatedFolderPolicy } from './relocated-folders'

const temporaryDirectories: string[] = []
const openDatabases: DatabaseSync[] = []

interface Fixture {
  root: string
  codexHome: string
  managerData: string
  databasePath: string
  rolloutPath: string
}

function fixture(sessionId = 'session-1'): Fixture {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-sessions-test-')))
  temporaryDirectories.push(root)
  const codexHome = path.join(root, '.codex')
  const managerData = path.join(root, 'manager-data')
  const sessionDirectory = path.join(codexHome, 'sessions', '2026', '07', '24')
  fs.mkdirSync(sessionDirectory, { recursive: true })
  const rolloutPath = path.join(sessionDirectory, `rollout-${sessionId}.jsonl`)
  writeRollout(rolloutPath, sessionId)
  return {
    root,
    codexHome,
    managerData,
    databasePath: path.join(codexHome, 'state_5.sqlite'),
    rolloutPath,
  }
}

function writeRollout(filePath: string, sessionId: string, extraLines: string[] = []): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const entries = [
    JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: 'C:/project' } }),
    JSON.stringify({
      timestamp: '2026-07-24T01:00:00.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请检查项目' }] },
    }),
    JSON.stringify({
      timestamp: '2026-07-24T01:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '检查完成' }] },
    }),
    ...extraLines,
  ]
  fs.writeFileSync(filePath, `${entries.join('\n')}\n`, 'utf8')
}

function createThreadsDatabase(databasePath: string, wal = false): DatabaseSync {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const database = new DatabaseSync(databasePath)
  if (wal) database.exec('PRAGMA journal_mode = WAL')
  database.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      model TEXT,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      updated_at_ms INTEGER
    )
  `)
  return database
}

function insertThread(
  database: DatabaseSync,
  values: {
    id: string
    rolloutPath: string
    title?: string
    cwd?: string
    archived?: boolean
    updatedAt?: number
    tokens?: number
  },
): void {
  const updatedAt = values.updatedAt ?? 1_721_780_000
  database.prepare(`
    INSERT INTO threads (
      id, rollout_path, created_at, updated_at, title, cwd, model_provider,
      model, tokens_used, archived, archived_at, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    values.id,
    values.rolloutPath,
    updatedAt - 100,
    updatedAt,
    values.title ?? values.id,
    values.cwd ?? 'C:/project',
    'xingmang',
    'gpt-5.6-sol',
    values.tokens ?? 10,
    values.archived ? 1 : 0,
    values.archived ? updatedAt : null,
    updatedAt * 1000,
  )
}

function service(data: Fixture, hooks?: CodexSessionsOptions['hooks']): CodexSessionsService {
  return new CodexSessionsService({
    codexHome: data.codexHome,
    databasePath: data.databasePath,
    managerDataDirectory: data.managerData,
    now: () => 1_721_800_000_123,
    hooks,
  })
}

function lastJournalEntry(journalPath: string): Record<string, unknown> {
  const lines = fs.readFileSync(journalPath, 'utf8').split(/\r?\n/).filter((line) => line.trim())
  return JSON.parse(lines[lines.length - 1]) as Record<string, unknown>
}

// Startup compaction stats the journal on the mutation queue. Let that one
// real call through without counting it as a rollout or consuming a busy error.
function trackRolloutProbes(sessions: CodexSessionsService) {
  const lstat = fsPromises.lstat
  const probe = vi.fn(lstat)
  const spy = vi.spyOn(fsPromises, 'lstat').mockImplementation(((...args: Parameters<typeof lstat>) => (
    args[0] === sessions.operationJournalPath ? lstat(...args) : probe(...args)
  )) as typeof lstat)
  return { probe, restore: () => spy.mockRestore() }
}

function sameInode(left: string, right: string): boolean {
  const leftInfo = fs.lstatSync(left, { bigint: true })
  const rightInfo = fs.lstatSync(right, { bigint: true })
  return leftInfo.dev === rightInfo.dev && leftInfo.ino === rightInfo.ino
}

/**
 * Reproduces the Windows failure this guards against: a scanner holding the
 * rollout without FILE_SHARE_DELETE makes every unlink fail with EPERM while
 * the hard link created by moveFileDurably survives. Verified against a real
 * FileShare.Read handle on Windows; mocked here so it runs on every platform.
 */
function refuseUnlink(paths: readonly string[], options: { releaseTargetAfter?: number } = {}): () => void {
  const blocked = new Set(paths)
  const realRm = fsPromises.rm
  let attempts = 0
  const spy = vi.spyOn(fsPromises, 'rm').mockImplementation(async (target, rmOptions) => {
    if (blocked.has(String(target))) {
      attempts += 1
      if (options.releaseTargetAfter === undefined || attempts <= options.releaseTargetAfter) {
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' })
      }
      if (String(target) === paths[0]) {
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' })
      }
    }
    return realRm(target, rmOptions)
  })
  return () => spy.mockRestore()
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const database of openDatabases.splice(0)) {
    try { database.close() } catch { /* Already closed by the test. */ }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('CodexSessionsService', () => {
  it.each([
    { label: 'empty', value: '' },
    { label: 'whitespace', value: '   ' },
    { label: 'relative', value: 'relative-codex' },
    { label: 'NUL', value: `invalid\0codex` },
  ])('rejects an explicitly configured $label CODEX_HOME', ({ value }) => {
    const data = fixture()

    expect(() => new CodexSessionsService({
      codexHome: value,
      managerDataDirectory: data.managerData,
    })).toThrow('CODEX_HOME')
  })

  it('trims an explicitly configured absolute CODEX_HOME', () => {
    const data = fixture()
    const selected = `  ${data.codexHome}  `

    const sessions = new CodexSessionsService({
      codexHome: selected,
      managerDataDirectory: data.managerData,
    })

    expect(sessions.codexHome).toBe(path.resolve(data.codexHome))
    expect(sessions.databasePath).toBe(path.join(data.codexHome, 'state_5.sqlite'))
  })

  it('keeps the legacy homedir fallback even when process.env.CODEX_HOME is set', () => {
    const data = fixture()
    vi.stubEnv('CODEX_HOME', path.join(data.root, 'wrong-codex'))

    const sessions = new CodexSessionsService({ managerDataDirectory: data.managerData })

    expect(sessions.codexHome).toBe(path.join(os.homedir(), '.codex'))
  })

  it('uses the live WAL threads table as the authoritative paged and searchable index', async () => {
    const data = fixture('session-1')
    fs.writeFileSync(
      path.join(data.codexHome, 'session_index.jsonl'),
      `${JSON.stringify({ id: 'stale-index-only-session', title: '旧索引会话' })}\n`,
      'utf8',
    )
    const database = createThreadsDatabase(data.databasePath, true)
    openDatabases.push(database)
    insertThread(database, {
      id: 'session-1', rolloutPath: data.rolloutPath, title: '支付项目', cwd: 'C:/pay', updatedAt: 300, tokens: 20,
    })
    const secondRollout = path.join(data.codexHome, 'archived_sessions', 'rollout-session-2.jsonl')
    writeRollout(secondRollout, 'session-2')
    insertThread(database, {
      id: 'session-2', rolloutPath: secondRollout, title: '历史会话', cwd: 'C:/old', archived: true, updatedAt: 200, tokens: 30,
    })
    const thirdRollout = path.join(data.codexHome, 'sessions', 'rollout-session-3.jsonl')
    writeRollout(thirdRollout, 'session-3')
    insertThread(database, {
      id: 'session-3', rolloutPath: thirdRollout, title: '其他会话', cwd: 'C:/pay', updatedAt: 100, tokens: 40,
    })

    const firstPage = await service(data).list({ page: 1, pageSize: 2 })
    expect(firstPage.items.map((item) => item.id)).toEqual(['session-1', 'session-2'])
    expect(firstPage).toMatchObject({ total: 3, page: 1, pageSize: 2, pages: 2 })
    expect(firstPage.stats).toEqual({ total: 3, active: 2, archived: 1, projects: 2, tokensUsed: 90 })
    expect(firstPage.schema.mutationsAllowed).toBe(true)

    const searched = await service(data).list({ search: '支付', archive: 'active' })
    expect(searched.items.map((item) => item.id)).toEqual(['session-1'])
  })

  it('does not fall back to session_index.jsonl when the authoritative SQLite database is missing', async () => {
    const data = fixture('session-1')
    fs.writeFileSync(
      path.join(data.codexHome, 'session_index.jsonl'),
      `${JSON.stringify({ id: 'index-only-session', title: '不完整旧索引' })}\n`,
      'utf8',
    )

    expect(await service(data).list()).toMatchObject({
      items: [],
      total: 0,
      schema: { kind: 'missing', readable: false, mutationsAllowed: false },
    })
  })

  it('does not open an authoritative SQLite database with multiple hard links', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.linkSync(data.databasePath, path.join(data.codexHome, 'state-linked.sqlite'))

    expect(await service(data).list()).toMatchObject({
      items: [],
      schema: { kind: 'missing', readable: false, mutationsAllowed: false },
    })
  })

  it.each(['capabilities', 'list', 'listMetadata', 'findById', 'availableRollouts'] as const)(
    'does not mistake a transient database permission error for missing data in %s',
    async (method) => {
      const data = fixture()
      const database = createThreadsDatabase(data.databasePath)
      insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
      database.close()
      const sessions = service(data)
      const lstat = fs.lstatSync
      let attempts = 0
      const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(file) === data.databasePath && ++attempts === 1) {
          throw Object.assign(new Error('busy'), { code: 'EPERM' })
        }
        return lstat(file, options)
      }) as typeof fs.lstatSync)
      const read = async () => {
        if (method === 'capabilities') return sessions.capabilities().schema.readable
        if (method === 'list') return (await sessions.list()).total === 1
        if (method === 'findById') return (await sessions.findById('session-1')).id === 'session-1'
        if (method === 'listMetadata') return (await sessions.listMetadata()).length === 1
        return (await sessions.availableRollouts(['session-1'])).has('session-1')
      }
      try {
        await expect(read()).rejects.toMatchObject({ code: 'EPERM' })
        await expect(read()).resolves.toBe(true)
      } finally {
        spy.mockRestore()
      }
    },
  )

  it('falls back to second timestamps when nullable millisecond columns are empty', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, {
      id: 'session-1', rolloutPath: data.rolloutPath, updatedAt: 321,
    })
    database.exec('ALTER TABLE threads ADD COLUMN created_at_ms INTEGER')
    database.prepare('UPDATE threads SET created_at_ms = NULL, updated_at_ms = NULL WHERE id = ?').run('session-1')
    database.close()

    expect((await service(data).list()).items[0]).toMatchObject({
      id: 'session-1',
      createdAt: 221_000,
      updatedAt: 321_000,
    })
  })

  it('checks rollout files without blocking the main process', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    let yielded = false
    setImmediate(() => { yielded = true })

    const pending = sessions.list()
    expect(yielded).toBe(false)
    const page = await pending

    expect(yielded).toBe(true)
    expect(page.items).toMatchObject([{ id: 'session-1', rolloutAvailable: true }])
  })

  it('looks up the recorded workspace by id without listing or probing any rollouts', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath, true)
    openDatabases.push(database)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    insertThread(database, { id: 'archived', rolloutPath: '', cwd: 'C:/old', archived: true })
    const sessions = service(data)
    const { probe, restore } = trackRolloutProbes(sessions)
    const list = vi.spyOn(sessions, 'list')
    try {
      await expect(sessions.findById('archived')).resolves.toEqual({ id: 'archived', cwd: 'C:/old' })
      database.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run('D:/moved', 'archived')
      await expect(sessions.findById('archived')).resolves.toEqual({ id: 'archived', cwd: 'D:/moved' })
      await expect(sessions.findById('missing')).rejects.toThrow('未找到这条记录')
      expect(list).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
    } finally {
      restore()
      list.mockRestore()
    }
  })

  it('reads ordered metadata in one snapshot and probes only the requested rollout ids', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath, updatedAt: 20, title: '' })
    const linked = path.join(data.codexHome, 'sessions', 'linked.jsonl')
    writeRollout(linked, 'linked')
    fs.linkSync(linked, `${linked}.second`)
    insertThread(database, { id: 'linked', rolloutPath: linked, updatedAt: 10 })
    insertThread(database, { id: 'outside', rolloutPath: path.join(data.root, 'outside.jsonl'), updatedAt: 10 })
    insertThread(database, { id: 'archived', rolloutPath: '', updatedAt: 30, archived: true })
    database.close()
    const sessions = service(data)
    const { probe, restore } = trackRolloutProbes(sessions)
    try {
      const rows = await sessions.listMetadata()
      expect(rows.map((row) => row.id)).toEqual(['archived', 'session-1', 'outside', 'linked'])
      expect(rows[0]).toMatchObject({ archived: true, updatedAt: 30_000 })
      expect(rows[1]).toMatchObject({ title: 'session-1', cwd: 'C:/project' })
      expect(rows[1]).not.toHaveProperty('rolloutPath')
      expect(rows[1]).not.toHaveProperty('rolloutAvailable')
      expect(probe).not.toHaveBeenCalled()
      await expect(sessions.availableRollouts(['session-1', 'session-1', 'missing']))
        .resolves.toEqual(new Set(['session-1']))
      expect(probe).toHaveBeenCalledTimes(1)
      expect(probe).toHaveBeenCalledWith(data.rolloutPath)
      await expect(sessions.availableRollouts(['linked', 'outside', 'archived'])).resolves.toEqual(new Set())
      expect(probe).toHaveBeenCalledTimes(2)
      expect(probe).toHaveBeenLastCalledWith(linked)
    } finally {
      restore()
    }
  })

  it.each(['list', 'availableRollouts'] as const)('bounds concurrent file probes while preserving the result of %s', async (method) => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    const ids = Array.from({ length: 40 }, (_, i) => `session-${i}`)
    for (const [index, id] of ids.entries()) {
      insertThread(database, { id, rolloutPath: data.rolloutPath, updatedAt: 500 - index })
    }
    database.close()
    const sessions = service(data)
    const stat = fsPromises.lstat
    let active = 0
    let peak = 0
    const spy = vi.spyOn(fsPromises, 'lstat').mockImplementation(async (target, options) => {
      if (target !== data.rolloutPath) return stat(target, options)
      active += 1
      peak = Math.max(peak, active)
      try {
        return await stat(target, options)
      } finally {
        active -= 1
      }
    })
    try {
      if (method === 'list') {
        const page = await sessions.list({ pageSize: 100 })
        expect(page.items.map((item) => item.id)).toEqual(ids)
        expect(page.items.every((item) => item.rolloutAvailable)).toBe(true)
      } else {
        await expect(sessions.availableRollouts(ids)).resolves.toEqual(new Set(ids))
      }
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(16)
    } finally {
      spy.mockRestore()
    }
  })

  it('retries busy rollouts and distinguishes an unreadable file from a missing one', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    insertThread(database, { id: 'missing', rolloutPath: path.join(data.codexHome, 'missing.jsonl') })
    database.close()
    const sessions = service(data)
    const failed = vi.fn()
    const { probe, restore } = trackRolloutProbes(sessions)
    probe.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    try {
      await expect(sessions.availableRollouts(['session-1'], failed)).resolves.toEqual(new Set(['session-1']))
      expect(probe).toHaveBeenCalledTimes(2)
      expect(probe.mock.calls.map(([file]) => file)).toEqual([data.rolloutPath, data.rolloutPath])
      await expect(sessions.availableRollouts(['missing'], failed)).resolves.toEqual(new Set())
      expect(failed).not.toHaveBeenCalled()
      probe.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
      await expect(sessions.availableRollouts(['session-1'], failed)).resolves.toEqual(new Set())
      expect(failed).toHaveBeenCalledExactlyOnceWith('session-1')
    } finally {
      restore()
    }
  })

  it('accepts Codex Windows namespace rollout paths as paths inside CODEX_HOME', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    const namespacedPath = path.toNamespacedPath(data.rolloutPath)
    insertThread(database, { id: 'session-1', rolloutPath: namespacedPath })
    database.close()

    const sessions = service(data)
    expect((await sessions.list()).items[0].rolloutAvailable).toBe(true)
    await expect(sessions.detail('session-1')).resolves.toMatchObject({
      session: { id: 'session-1', rolloutAvailable: true },
    })
  })

  it('keeps an unrecognized threads schema read-only and disables mutations', async () => {
    const data = fixture('session-1')
    const database = new DatabaseSync(data.databasePath)
    database.exec('CREATE TABLE threads (session_id TEXT PRIMARY KEY, payload TEXT)')
    database.close()

    const sessions = service(data)
    const page = await sessions.list()
    expect(page.schema).toMatchObject({ kind: 'unsupported', readable: false, mutationsAllowed: false })
    await expect(sessions.archive('session-1')).rejects.toThrow('schema')
  })

  it('rejects a rollout path that traverses outside CODEX_HOME', async () => {
    const data = fixture('session-1')
    const outside = path.join(data.root, 'outside.jsonl')
    writeRollout(outside, 'session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: outside })
    database.close()

    await expect(service(data).detail('session-1')).rejects.toThrow('CODEX_HOME')
  })

  it('rejects a rollout whose first session_meta.id does not match SQLite', async () => {
    const data = fixture('session-1')
    writeRollout(data.rolloutPath, 'different-session')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()

    await expect(service(data).detail('session-1')).rejects.toThrow('session_meta.id')
  })

  it('rejects an oversized first metadata line before parsing the rollout', async () => {
    const data = fixture('session-1')
    fs.writeFileSync(data.rolloutPath, JSON.stringify({
      type: 'session_meta',
      payload: { id: 'session-1', padding: 'x'.repeat(1024 * 1024) },
    }), 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()

    await expect(service(data).detail('session-1')).rejects.toThrow('1024 KB 安全上限')
  })

  it('marks a multiply-linked rollout unavailable and refuses to read it', async () => {
    const data = fixture('session-1')
    fs.linkSync(data.rolloutPath, path.join(path.dirname(data.rolloutPath), 'linked-rollout.jsonl'))
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()

    const sessions = service(data)
    expect((await sessions.list()).items[0].rolloutAvailable).toBe(false)
    await expect(sessions.detail('session-1')).rejects.toThrow('单链接普通文件')
  })

  it('streams message details and Markdown export without accepting damaged JSON lines as messages', async () => {
    const data = fixture('session-1')
    fs.appendFileSync(data.rolloutPath, '{broken-json\n', 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath, title: '导出测试' })
    database.close()

    const sessions = service(data)
    const detail = await sessions.detail('session-1')
    expect(detail.messages.map((message) => message.text)).toEqual(['请检查项目', '检查完成'])
    expect(detail.messageStats).toMatchObject({ total: 2, user: 1, assistant: 1, invalidLines: 1 })
    // #491: a skipped line is missing content, so the preview is not complete either.
    expect(detail.messagesTruncated).toBe(true)

    const outputPath = path.join(data.root, 'exports', 'session.md')
    const exported = await sessions.exportMarkdown('session-1', outputPath)
    expect(exported).toMatchObject({ sessionId: 'session-1', outputPath, messages: 2, truncated: true })
    expect(fs.readFileSync(outputPath, 'utf8')).toContain('## Codex\n\n检查完成')
    expect(fs.readFileSync(outputPath, 'utf8')).toContain('本导出文件已明确标记为不完整')

    const reExported = await sessions.exportMarkdown('session-1', outputPath)
    expect(reExported).toMatchObject({ sessionId: 'session-1', outputPath, messages: 2 })
    expect(fs.readdirSync(path.dirname(outputPath)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('keeps an existing non-.md file intact when export fails on extension validation', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const notesPath = path.join(data.root, 'notes.txt')
    fs.writeFileSync(notesPath, '用户原有内容', 'utf8')

    await expect(service(data).exportMarkdown('session-1', notesPath)).rejects.toThrow('.md 扩展名')
    expect(fs.readFileSync(notesPath, 'utf8')).toBe('用户原有内容')
  })

  it('hangs the commands a Codex turn ran and the files it patched on its last reply', async () => {
    const data = fixture('session-1')
    const lines = [
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } }) } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch' } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: 'apply_patch verification failed: no match' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '测试过了' }] } },
    ].map((line) => JSON.stringify(line))
    fs.appendFileSync(data.rolloutPath, `${lines.join('\n')}\n`, 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()

    const detail = await service(data).detail('session-1')

    expect(detail.messages.map((message) => message.text)).toEqual(['请检查项目', '检查完成', '测试过了'])
    expect(detail.messages.map((message) => message.activity)).toEqual([
      undefined,
      undefined,
      { commands: 1, commandNames: ['npm'], fileCount: 0, files: [], failedSteps: 1 },
    ])
    expect(detail.messageStats.total).toBe(3)
  })

  it('tells whether a session said something, reading only the first bytes it is allowed to', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const size = fs.statSync(data.rolloutPath).size

    await expect(sessions.contentMatches('session-1', '检查完成', size)).resolves.toBe(true)
    await expect(sessions.contentMatches('session-1', '没说过', size)).resolves.toBe(false)
    // The assistant line sits at the end of the file; a limit that stops short of it cannot see it.
    await expect(sessions.contentMatches('session-1', '检查完成', size - 40)).resolves.toBe(false)
  })

  it('drops an oversized JSONL record while preserving later valid messages', async () => {
    const data = fixture('session-1')
    const laterMessage = JSON.stringify({
      timestamp: '2026-07-24T01:00:02.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '后续消息' }] },
    })
    fs.appendFileSync(data.rolloutPath, `${JSON.stringify({ padding: 'x'.repeat(300) })}\n${laterMessage}\n`, 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      maxJsonLineBytes: 256,
    })

    const detail = await sessions.detail('session-1')

    expect(detail.messages.map((message) => message.text)).toEqual(['请检查项目', '检查完成', '后续消息'])
    expect(detail.messageStats).toMatchObject({ total: 3, invalidLines: 1 })
    expect(detail.messagesTruncated).toBe(true)
    const outputPath = path.join(data.root, 'exports', 'oversized.md')
    await expect(sessions.exportMarkdown('session-1', outputPath)).resolves.toMatchObject({ messages: 3, truncated: true })
    expect(fs.readFileSync(outputPath, 'utf8')).toContain('## Codex\n\n后续消息')
    expect(fs.readFileSync(outputPath, 'utf8')).toContain('本导出文件已明确标记为不完整')
  })

  // #1073: the export writer is shared with the other tools' exports; these
  // pin the bytes Codex exports already had before it was moved.
  it('keeps the exported Markdown and its default file name exactly as before', async () => {
    const data = fixture('session-1')
    const extraMessages = [
      { role: 'developer', text: '开发者说明' },
      { role: 'system', text: '系统提示' },
      { role: 'reviewer\n## 注入', text: '自定义角色\n\n## 原样保留' },
    ].map(({ role, text }) => JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
    }))
    fs.appendFileSync(data.rolloutPath, `${extraMessages.join('\n')}\n{broken-json\n`, 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, {
      id: 'session-1',
      rolloutPath: data.rolloutPath,
      title: '导出\n## 标题: a/b',
      cwd: 'C:/my `project`',
    })
    database.close()
    const exportsDirectory = path.join(data.root, 'exports')
    fs.mkdirSync(exportsDirectory)

    const exported = await service(data).exportMarkdown('session-1', exportsDirectory)

    const expectedPath = path.join(exportsDirectory, '导出_## 标题_ a_b-session-.md')
    expect(exported).toEqual({ sessionId: 'session-1', outputPath: expectedPath, messages: 5, truncated: true })
    expect(fs.readFileSync(expectedPath, 'utf8')).toBe([
      '# 导出 ## 标题: a/b',
      '',
      '- 会话 ID：`session-1`',
      '- 项目文件夹：`C:/my \\`project\\``',
      '- 模型：`gpt-5.6-sol`',
      '',
      '---',
      '',
      '## 用户',
      '',
      '请检查项目',
      '',
      '## Codex',
      '',
      '检查完成',
      '',
      '## 开发者指令',
      '',
      '开发者说明',
      '',
      '## 系统',
      '',
      '系统提示',
      '',
      '## reviewer ## 注入',
      '',
      '自定义角色\n\n## 原样保留',
      '',
      '> 注意：源会话超过安全读取上限或含有损坏记录，本导出文件已明确标记为不完整。',
      '',
    ].join('\n'))
    expect(fs.readdirSync(exportsDirectory)).toEqual(['导出_## 标题_ a_b-session-.md'])
  })

  it('names an untitled export after Codex and treats an extensionless path as a folder', async () => {
    const data = fixture('session-2')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-2', rolloutPath: data.rolloutPath, title: '' })
    database.close()
    const sessions = service(data)
    const folder = path.join(data.root, 'exports', 'by-name')

    const exported = await sessions.exportMarkdown('session-2', folder)

    const expectedPath = path.join(folder, 'Codex-session-session-.md')
    expect(exported).toEqual({ sessionId: 'session-2', outputPath: expectedPath, messages: 2, truncated: false })
    expect(fs.readFileSync(expectedPath, 'utf8')).toBe([
      '# session-2',
      '',
      '- 会话 ID：`session-2`',
      '- 项目文件夹：`C:/project`',
      '- 模型：`gpt-5.6-sol`',
      '',
      '---',
      '',
      '## 用户',
      '',
      '请检查项目',
      '',
      '## Codex',
      '',
      '检查完成',
      '',
      '',
    ].join('\n'))
    await expect(sessions.exportMarkdown('session-2', path.join(data.root, 'notes.txt')))
      .rejects.toThrow(new Error('会话导出文件必须使用 .md 扩展名'))
  })

  it('does not mark an intact session as incomplete', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    expect((await sessions.detail('session-1')).messagesTruncated).toBe(false)
    const outputPath = path.join(data.root, 'exports', 'intact.md')
    await expect(sessions.exportMarkdown('session-1', outputPath)).resolves.toMatchObject({ messages: 2, truncated: false })
    expect(fs.readFileSync(outputPath, 'utf8')).not.toContain('不完整')
  })

  it.each(['user', 'assistant'] as const)('exports the complete long %s message while bounding its preview', async (role) => {
    const data = fixture('session-1')
    const tail = `END_OF_LONG_${role.toUpperCase()}_MESSAGE`
    const text = `长消息\n${'代码🙂'.repeat(7_000)}\n${tail}`
    fs.appendFileSync(data.rolloutPath, `${JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role,
        content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      },
    })}\n`, 'utf8')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)

    const detail = await sessions.detail('session-1')
    const outputPath = path.join(data.root, 'exports', 'long-message.md')
    const exported = await sessions.exportMarkdown('session-1', outputPath)
    const markdown = fs.readFileSync(outputPath, 'utf8')

    expect(markdown.includes(text)).toBe(true)
    expect(markdown).toContain(tail)
    expect(exported).toMatchObject({ messages: 3, truncated: false })
    expect(markdown).not.toContain('不完整')
    expect(detail.messageStats).toMatchObject({ total: 3, invalidLines: 0 })
    expect(detail.messages.at(-1)?.text.length).toBeLessThanOrEqual(24_002)
    expect(detail.messages.at(-1)?.text).not.toContain(tail)
    expect(detail.messagesTruncated).toBe(true)
  })

  it('creates an online SQLite backup before archive and restores the original active path', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath, true)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath, title: '可归档会话' })
    database.close()

    const sessions = service(data)
    const archived = await sessions.archive('session-1')
    expect(fs.existsSync(archived.backupPath)).toBe(true)
    expect(fs.existsSync(data.rolloutPath)).toBe(false)
    expect(archived.rolloutPath).toContain(`${path.sep}archived_sessions${path.sep}`)
    expect(fs.existsSync(archived.rolloutPath)).toBe(true)
    const backupDatabase = new DatabaseSync(archived.backupPath, { readOnly: true })
    expect(backupDatabase.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: 0, rollout_path: data.rolloutPath })
    backupDatabase.close()

    const liveAfterArchive = new DatabaseSync(data.databasePath, { readOnly: true })
    expect(liveAfterArchive.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: 1, rollout_path: archived.rolloutPath })
    expect(liveAfterArchive.prepare('SELECT updated_at, updated_at_ms FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ updated_at: 1_721_780_000, updated_at_ms: 1_721_780_000_000 })
    liveAfterArchive.close()

    const restored = await sessions.restore('session-1')
    expect(restored.archived).toBe(false)
    expect(restored.rolloutPath).toBe(data.rolloutPath)
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(archived.rolloutPath)).toBe(false)
    const operations = fs.readFileSync(sessions.operationJournalPath, 'utf8')
      .trim().split(/\r?\n/).map((line) => JSON.parse(line) as { state: string })
    expect(operations.filter((entry) => entry.state === 'committed')).toHaveLength(2)
  })

  it('never overwrites an existing archive target with the same basename', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const directTarget = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    fs.mkdirSync(path.dirname(directTarget), { recursive: true })
    fs.writeFileSync(directTarget, 'existing archive', 'utf8')

    const archived = await service(data).archive('session-1')

    expect(archived.rolloutPath).not.toBe(directTarget)
    expect(fs.readFileSync(directTarget, 'utf8')).toBe('existing archive')
  })

  it.each(['archive', 'restore'] as const)('preserves a competing %s completed during backup and continues the queue', async (operation) => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath, true)
    openDatabases.push(database)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    const secondPath = path.join(path.dirname(data.rolloutPath), 'second.jsonl')
    writeRollout(secondPath, 'second')
    insertThread(database, { id: 'second', rolloutPath: secondPath })
    const sessions = service(data)
    const archiving = operation === 'archive'
    const source = archiving ? data.rolloutPath : (await sessions.archive('session-1')).rolloutPath
    const target = archiving
      ? path.join(data.codexHome, 'archived_sessions', path.basename(source))
      : data.rolloutPath

    // A separate SQLite connection wins after this operation chose both paths,
    // while the online backup is about to be synced, before BEGIN IMMEDIATE.
    const open = fsPromises.open
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation((file, flags, mode) => {
      if (path.dirname(String(file)) === sessions.backupDirectory) {
        spy.mockRestore()
        fs.renameSync(source, target)
        database.prepare('UPDATE threads SET archived = ?, rollout_path = ? WHERE id = ?')
          .run(archiving ? 1 : 0, target, 'session-1')
      }
      return open(file, flags, mode)
    })
    try {
      const lost = sessions[operation]('session-1')
      const next = sessions.archive('second')
      await expect(lost).rejects.toThrow('备份期间已被 Codex 修改')
      await expect(next).resolves.toMatchObject({ sessionId: 'second', archived: true })
    } finally {
      spy.mockRestore()
    }
    expect(database.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: archiving ? 1 : 0, rollout_path: target })
    expect(fs.existsSync(source)).toBe(false)
    expect(fs.existsSync(target)).toBe(true)
    await expect(service(data).detail('session-1')).resolves.toMatchObject({
      session: { archived: archiving, rolloutAvailable: true },
    })
  })

  it('does not unlink a hard link created by a competing writer before the reservation', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const link = fsPromises.link
    const spy = vi.spyOn(fsPromises, 'link').mockImplementationOnce((from, to) => {
      fs.linkSync(from, to)
      return link(from, to)
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toMatchObject({ code: 'EEXIST' })
    } finally {
      spy.mockRestore()
    }
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('rolled-back')
    service(data)
    expect(fs.existsSync(target)).toBe(true)
    expect(sameInode(data.rolloutPath, target)).toBe(true)
  })

  it('keeps the source when another writer replaces the reserved hard link before sync', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const link = fsPromises.link
    const spy = vi.spyOn(fsPromises, 'link').mockImplementationOnce(async (from, to) => {
      await link(from, to)
      fs.unlinkSync(to)
      writeRollout(target, 'other')
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toThrow('自动回滚未完成')
    } finally {
      spy.mockRestore()
    }
    await expect(service(data).detail('session-1')).resolves.toMatchObject({
      session: { archived: false, rolloutAvailable: true },
    })
    expect(fs.readFileSync(target, 'utf8')).toContain('"other"')
  })

  // D13: reads only accept a rollout that really lives inside CODEX_HOME, so a
  // move into a folder linked out of it used to succeed and then leave the
  // session impossible to open or restore from the app.
  it('refuses to archive into an archived_sessions folder linked outside CODEX_HOME before touching anything', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const outside = path.join(data.root, 'outside-archive')
    fs.mkdirSync(outside)
    // Junctions need no privilege on Windows; POSIX ignores the type argument.
    fs.symlinkSync(outside, path.join(data.codexHome, 'archived_sessions'), 'junction')
    const sessions = service(data)

    await expect(sessions.archive('session-1')).rejects.toThrow('归档目录不在 CODEX_HOME 内')

    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(sessions.operationJournalPath)).toBe(false)
    const live = new DatabaseSync(data.databasePath, { readOnly: true })
    expect(live.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: 0, rollout_path: data.rolloutPath })
    live.close()
    await expect(sessions.detail('session-1')).resolves.toMatchObject({ session: { id: 'session-1', rolloutAvailable: true } })
  })

  it('restores into sessions/recovered when the original folder now links outside CODEX_HOME', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    await sessions.archive('session-1')
    const originalDirectory = path.dirname(data.rolloutPath)
    const outside = path.join(data.root, 'outside-sessions')
    fs.mkdirSync(outside)
    fs.rmdirSync(originalDirectory)
    fs.symlinkSync(outside, originalDirectory, 'junction')

    const restored = await sessions.restore('session-1')

    expect(restored.archived).toBe(false)
    expect(restored.rolloutPath).toBe(path.join(data.codexHome, 'sessions', 'recovered', path.basename(data.rolloutPath)))
    expect(fs.readdirSync(outside)).toEqual([])
    await expect(sessions.detail('session-1')).resolves.toMatchObject({
      session: { id: 'session-1', archived: false, rolloutAvailable: true },
    })
  })

  it('keeps an archived session readable when every restore folder links outside CODEX_HOME', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const archived = await sessions.archive('session-1')
    const sessionsDirectory = path.join(data.codexHome, 'sessions')
    const outside = path.join(data.root, 'outside-sessions')
    fs.renameSync(sessionsDirectory, outside)
    fs.symlinkSync(outside, sessionsDirectory, 'junction')
    const before = fs.readFileSync(sessions.operationJournalPath, 'utf8')

    await expect(sessions.restore('session-1')).rejects.toThrow('恢复目录不在 CODEX_HOME 内')

    expect(fs.existsSync(archived.rolloutPath)).toBe(true)
    expect(fs.existsSync(path.join(outside, 'recovered'))).toBe(false)
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toBe(before)
    await expect(sessions.detail('session-1')).resolves.toMatchObject({
      session: { id: 'session-1', archived: true, rolloutAvailable: true },
    })
  })

  it('recovers a JSONL move when the process stopped before the SQLite transaction committed', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.renameSync(data.rolloutPath, targetPath)
    fs.mkdirSync(data.managerData, { recursive: true })
    const journalBase = {
      operationId: 'recover-operation',
      sessionId: 'session-1',
      operation: 'archive',
      sourcePath: data.rolloutPath,
      targetPath,
      backupPath: path.join(data.managerData, 'backups', 'state_5.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    }
    fs.writeFileSync(
      path.join(data.managerData, 'operations.jsonl'),
      `${JSON.stringify({ ...journalBase, state: 'pending' })}\n${JSON.stringify({ ...journalBase, state: 'ready' })}\n`,
      'utf8',
    )

    const sessions = service(data)
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(false)
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toContain('启动时已恢复未提交操作')
    expect((await sessions.list()).items[0]).toMatchObject({ archived: false, rolloutAvailable: true })
  })

  it.each(['link', 'copy'])('keeps both names if a %s recovery target changes while being flushed on startup', async (kind) => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const archived = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    fs.mkdirSync(path.dirname(archived), { recursive: true })
    fs.renameSync(data.rolloutPath, archived)
    fs.mkdirSync(data.managerData, { recursive: true })
    const original = fs.lstatSync(archived, { bigint: true })
    const journal = path.join(data.managerData, 'operations.jsonl')
    fs.writeFileSync(journal, `${JSON.stringify({
      operationId: 'restore-interrupted', sessionId: 'session-1', operation: 'archive', state: 'ready',
      sourcePath: data.rolloutPath, targetPath: archived, targetIdentity: `${original.dev}:${original.ino}`,
      backupPath: path.join(data.managerData, 'backup.sqlite'), timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`)
    const link = kind === 'copy' ? vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    }) : null
    const sync = fs.fsyncSync
    const flush = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce((fd) => {
      sync(fd)
      fs.renameSync(data.rolloutPath, `${data.rolloutPath}.saved`)
      writeRollout(data.rolloutPath, 'session-1', ['{"replacement":true}'])
    })
    try {
      service(data)
    } finally {
      flush.mockRestore()
      link?.mockRestore()
    }
    expect(fs.readFileSync(data.rolloutPath, 'utf8')).toContain('replacement')
    expect(fs.existsSync(archived)).toBe(true)
    expect(lastJournalEntry(journal).state).toBe('ready')
  })

  it('recovers duplicate hard links left by a crash between link and unlink', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.linkSync(data.rolloutPath, targetPath)
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), `${JSON.stringify({
      operationId: 'linked-operation',
      sessionId: 'session-1',
      operation: 'archive',
      state: 'pending',
      sourcePath: data.rolloutPath,
      targetPath,
      backupPath: path.join(data.managerData, 'backups', 'state_5.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`, 'utf8')

    const sessions = service(data)

    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(false)
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toContain('"state":"rolled-back"')
    expect((await sessions.list()).items[0]).toMatchObject({ archived: false, rolloutAvailable: true })
  })

  it('keeps refusing recovery when source and target are different files', () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    writeRollout(targetPath, 'session-1')
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), `${JSON.stringify({
      operationId: 'ambiguous-operation',
      sessionId: 'session-1',
      operation: 'archive',
      state: 'pending',
      sourcePath: data.rolloutPath,
      targetPath,
      backupPath: path.join(data.managerData, 'backups', 'state_5.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`, 'utf8')
    const warnings: CodexSessionRecoveryWarning[] = []

    new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })

    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(true)
    expect(warnings).toMatchObject([{ code: 'operation-recovery-failed' }])
  })

  it('prunes stale backups while keeping journal-referenced recovery backups', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const backupDirectory = path.join(data.managerData, 'backups')
    fs.mkdirSync(backupDirectory, { recursive: true })
    const staleBackup = path.join(backupDirectory, 'state_5-old-archive-stale.sqlite')
    const protectedBackup = path.join(backupDirectory, 'state_5-old-archive-referenced.sqlite')
    const unrelatedFile = path.join(backupDirectory, 'unrelated-notes.txt')
    const oldTime = new Date(1_721_800_000_123 - 8 * 24 * 60 * 60 * 1000)
    for (const filePath of [staleBackup, protectedBackup, unrelatedFile]) {
      fs.writeFileSync(filePath, 'backup-bytes', 'utf8')
      fs.utimesSync(filePath, oldTime, oldTime)
    }
    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), `${JSON.stringify({
      operationId: 'ghost-operation',
      sessionId: 'ghost-session',
      operation: 'archive',
      state: 'pending',
      sourcePath: path.join(data.codexHome, 'sessions', 'rollout-ghost.jsonl'),
      targetPath: path.join(data.codexHome, 'archived_sessions', 'rollout-ghost.jsonl'),
      backupPath: protectedBackup,
      timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`, 'utf8')

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      now: () => 1_721_800_000_123,
      onRecoveryWarning: () => undefined,
    })
    const archived = await sessions.archive('session-1')

    expect(fs.existsSync(staleBackup)).toBe(false)
    expect(fs.existsSync(protectedBackup)).toBe(true)
    expect(fs.existsSync(unrelatedFile)).toBe(true)
    expect(fs.existsSync(archived.backupPath)).toBe(true)
  })

  it('finalizes a ready journal entry when SQLite and JSONL were already committed', async () => {
    const data = fixture('session-1')
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.renameSync(data.rolloutPath, targetPath)
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: targetPath, archived: true })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    const journalBase = {
      operationId: 'committed-operation',
      sessionId: 'session-1',
      operation: 'archive',
      sourcePath: data.rolloutPath,
      targetPath,
      backupPath: path.join(data.managerData, 'backups', 'state_5.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    }
    fs.writeFileSync(
      path.join(data.managerData, 'operations.jsonl'),
      `${JSON.stringify({ ...journalBase, state: 'ready' })}\n`,
      'utf8',
    )

    const sessions = service(data)
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toContain('"state":"committed"')
    expect((await sessions.list()).items[0]).toMatchObject({ archived: true, rolloutAvailable: true })
  })

  it('reports journal read failures without blocking session startup', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.mkdirSync(path.join(data.managerData, 'operations.jsonl'))
    const warnings: CodexSessionRecoveryWarning[] = []

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })

    expect((await sessions.list()).items).toHaveLength(1)
    expect(warnings).toEqual([{
      code: 'journal-read-failed',
      message: 'Codex 会话操作日志读取失败，已跳过启动恢复',
      detail: { errorCode: 'Error' },
    }])
    expect(JSON.stringify(warnings)).not.toContain(data.root)
  })

  it('refuses to archive while the journal is a hard link and leaves the linked file untouched', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    const victim = path.join(data.root, 'victim.txt')
    fs.writeFileSync(victim, 'victim\n', 'utf8')
    fs.linkSync(victim, path.join(data.managerData, 'operations.jsonl'))
    const warnings: CodexSessionRecoveryWarning[] = []

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })
    expect(warnings.map((warning) => warning.code)).toEqual(['journal-read-failed'])

    await expect(sessions.archive('session-1')).rejects.toThrow('已暂停归档和恢复')
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim\n')
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(path.join(data.managerData, 'backups'))).toBe(false)
    const live = new DatabaseSync(data.databasePath, { readOnly: true })
    expect(live.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: 0, rollout_path: data.rolloutPath })
    live.close()
  })

  it('refuses to archive when the journal becomes a hard link after startup', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    fs.mkdirSync(data.managerData, { recursive: true })
    const victim = path.join(data.root, 'victim.txt')
    fs.writeFileSync(victim, 'victim\n', 'utf8')
    fs.linkSync(victim, sessions.operationJournalPath)

    await expect(sessions.archive('session-1')).rejects.toThrow('无法安全写入')
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim\n')
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
  })

  it('retries startup recovery once the journal is readable again before mutating', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(path.join(data.managerData, 'operations.jsonl'), { recursive: true })
    const sessions = service(data)
    await expect(sessions.archive('session-1')).rejects.toThrow('无法安全读取')

    fs.rmdirSync(path.join(data.managerData, 'operations.jsonl'))
    const archived = await sessions.archive('session-1')
    expect(archived.archived).toBe(true)
    expect(lastJournalEntry(sessions.operationJournalPath)).toMatchObject({ state: 'committed' })
    expect(fs.lstatSync(sessions.operationJournalPath).nlink).toBe(1)
  })

  it('warns for malformed journal records but ignores only a clearly truncated final line', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.writeFileSync(
      path.join(data.managerData, 'operations.jsonl'),
      'not-json\n{"unexpected":"private-session-content"}\n{"operationId":"truncated',
      'utf8',
    )
    const warnings: CodexSessionRecoveryWarning[] = []

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })

    expect((await sessions.list()).items).toHaveLength(1)
    expect(warnings).toMatchObject([
      { code: 'journal-invalid-line', detail: { lineNumber: 1, errorCode: 'SyntaxError' } },
      { code: 'journal-invalid-line', detail: { lineNumber: 2, errorCode: 'INVALID_RECORD' } },
    ])
    expect(warnings).toHaveLength(2)
    const serialized = JSON.stringify(warnings)
    expect(serialized).not.toContain('private-session-content')
    expect(serialized).not.toContain(data.root)
  })

  it('caps malformed journal warnings and emits one privacy-safe summary', () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.writeFileSync(
      path.join(data.managerData, 'operations.jsonl'),
      `${Array.from({ length: 100 }, (_, index) => `invalid-private-line-${index}`).join('\n')}\n`,
      'utf8',
    )
    const warnings: CodexSessionRecoveryWarning[] = []

    expect(() => new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })).not.toThrow()

    expect(warnings).toHaveLength(33)
    expect(warnings.slice(0, 32).every((warning) => warning.code === 'journal-invalid-line')).toBe(true)
    expect(warnings.at(-1)).toEqual({
      code: 'recovery-warnings-suppressed',
      message: 'Codex 会话启动恢复产生过多告警，已省略其余明细',
      detail: { suppressedWarnings: 68 },
    })
    const serialized = JSON.stringify(warnings)
    expect(serialized).not.toContain('invalid-private-line')
    expect(serialized).not.toContain(data.root)
  })

  it('reports an unavailable recovery database and tolerates a throwing logger', () => {
    const data = fixture('session-1')
    fs.mkdirSync(data.managerData, { recursive: true })
    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), `${JSON.stringify({
      operationId: 'pending-operation',
      sessionId: 'private-session-id',
      operation: 'archive',
      state: 'pending',
      sourcePath: data.rolloutPath,
      targetPath: path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath)),
      backupPath: path.join(data.managerData, 'backups', 'state.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`, 'utf8')
    const warnings: CodexSessionRecoveryWarning[] = []

    expect(() => new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })).not.toThrow()
    expect(warnings).toEqual([{
      code: 'database-unavailable',
      message: 'Codex 会话数据库不可用，未能执行启动恢复',
      detail: { pendingOperations: 1 },
    }])

    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), 'not-json\n', 'utf8')
    expect(() => new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: () => { throw new Error('logger failed') },
    })).not.toThrow()
  })

  it('reports one failed recovery without blocking readable sessions or exposing paths', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.mkdirSync(data.managerData, { recursive: true })
    const outsidePath = path.join(data.root, 'private-customer', 'rollout.jsonl')
    fs.writeFileSync(path.join(data.managerData, 'operations.jsonl'), `${JSON.stringify({
      operationId: 'failed-recovery',
      sessionId: 'private-session-id',
      operation: 'archive',
      state: 'pending',
      sourcePath: outsidePath,
      targetPath: path.join(data.codexHome, 'archived_sessions', 'rollout.jsonl'),
      backupPath: path.join(data.managerData, 'backups', 'state.sqlite'),
      timestamp: '2026-07-24T01:00:00.000Z',
    })}\n`, 'utf8')
    const warnings: CodexSessionRecoveryWarning[] = []

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: data.databasePath,
      managerDataDirectory: data.managerData,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })

    expect((await sessions.list()).items).toHaveLength(1)
    expect(warnings).toEqual([{
      code: 'operation-recovery-failed',
      message: 'Codex 会话中断操作自动恢复失败，已保留现状和备份',
      detail: { operation: 'archive', errorCode: 'Error' },
    }])
    const serialized = JSON.stringify(warnings)
    expect(serialized).not.toContain('private-session-id')
    expect(serialized).not.toContain(data.root)
  })

  it('rolls the SQLite transaction and JSONL move back when durable synchronization fails', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()

    const sessions = service(data, {
      afterMoveBeforeCommit: () => { throw new Error('injected sync failure') },
    })
    await expect(sessions.archive('session-1')).rejects.toThrow('injected sync failure')

    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    const live = new DatabaseSync(data.databasePath, { readOnly: true })
    expect(live.prepare('SELECT archived, rollout_path FROM threads WHERE id = ?').get('session-1'))
      .toMatchObject({ archived: 0, rollout_path: data.rolloutPath })
    live.close()
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toContain('rolled-back')
  })

  it.each(['link', 'copy'])('records the %s identity before the source disappears, even if the ready append never runs', async (kind) => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const link = kind === 'copy'
      ? vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }))
      : null
    const remove = fsPromises.rm
    let pending = ''
    const spy = vi.spyOn(fsPromises, 'rm').mockImplementation(async (file, options) => {
      if (file === data.rolloutPath) pending = fs.readFileSync(sessions.operationJournalPath, 'utf8')
      return remove(file, options)
    })
    try {
      await sessions.archive('session-1')
    } finally {
      spy.mockRestore()
      link?.mockRestore()
    }
    // Simulate a stop after removing the original, followed by another writer
    // replacing the copy with a different transcript that has the same id.
    const live = new DatabaseSync(data.databasePath)
    live.prepare('UPDATE threads SET archived = 0, rollout_path = ? WHERE id = ?').run(data.rolloutPath, 'session-1')
    live.close()
    fs.writeFileSync(sessions.operationJournalPath, pending)
    fs.renameSync(target, `${target}.original`)
    writeRollout(target, 'session-1', ['{"replacement":true}'])
    const restarted = service(data)
    expect(fs.existsSync(data.rolloutPath)).toBe(false)
    expect(fs.readFileSync(target, 'utf8')).toContain('replacement')
    expect(lastJournalEntry(restarted.operationJournalPath).state).toBe('pending')
    const moved = fs.lstatSync(`${target}.original`, { bigint: true })
    expect(lastJournalEntry(restarted.operationJournalPath).targetIdentity).toBe(`${moved.dev}:${moved.ino}`)
  })

  it('does not reserve a replacement source installed during backup even when its id is unchanged', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const open = fsPromises.open
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation((file, flags, mode) => {
      if (path.dirname(String(file)) === sessions.backupDirectory) {
        spy.mockRestore()
        fs.renameSync(data.rolloutPath, `${data.rolloutPath}.original`)
        writeRollout(data.rolloutPath, 'session-1', ['{"replacement":true}'])
      }
      return open(file, flags, mode)
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.lstatSync(data.rolloutPath).nlink).toBe(1)
    expect(fs.readFileSync(data.rolloutPath, 'utf8')).toContain('replacement')
    expect(fs.existsSync(sessions.operationJournalPath)).toBe(false)
    await expect(service(data).detail('session-1')).resolves.toMatchObject({ session: { archived: false } })
  })

  it('refuses to commit a replacement target even when no other error triggers rollback', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const sessions = service(data, {
      afterMoveBeforeCommit: () => {
        fs.renameSync(target, `${target}.original`)
        writeRollout(target, 'session-1', ['{"replacement":true}'])
      },
    })
    await expect(sessions.archive('session-1')).rejects.toThrow('自动回滚未完成')
    const restarted = service(data)
    expect((await restarted.list()).items[0]).toMatchObject({ archived: false, rolloutAvailable: false })
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('ready')
    expect(fs.readFileSync(target, 'utf8')).toContain('replacement')
    expect(fs.readFileSync(`${target}.original`, 'utf8')).not.toContain('replacement')
  })

  it('leaves a replacement at the target untouched during rollback and on restart', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const sessions = service(data, {
      afterMoveBeforeCommit: () => {
        fs.renameSync(target, `${target}.original`)
        // Even the same session id is not proof that this is the file we moved.
        writeRollout(target, 'session-1', ['{"replacement":true}'])
        throw new Error('interrupted')
      },
    })
    await expect(sessions.archive('session-1')).rejects.toThrow('自动回滚未完成')
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('ready')
    service(data)
    expect(fs.existsSync(data.rolloutPath)).toBe(false)
    expect(fs.readFileSync(target, 'utf8')).toContain('replacement')
    expect(fs.readFileSync(`${target}.original`, 'utf8')).not.toContain('replacement')
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('ready')
  })

  it('keeps the operation recoverable when a locked rollout leaves both hard links behind', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const restore = refuseUnlink([data.rolloutPath, targetPath])

    await expect(sessions.archive('session-1')).rejects.toThrow()
    restore()

    // Both names now point at one inode. validateRollout rejects nlink > 1, so
    // recording 'rolled-back' here would strand the session with no way back.
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(true)
    expect(sameInode(data.rolloutPath, targetPath)).toBe(true)
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('pending')
  })

  it.each(['EXDEV', 'EPERM'])('keeps a locked independent copy after %s without promising a restart repair', async (code) => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    const release = refuseUnlink([data.rolloutPath, target])
    let failure: unknown
    try {
      await sessions.archive('session-1')
    } catch (error) {
      failure = error
    } finally {
      release()
      link.mockRestore()
    }
    const entry = lastJournalEntry(sessions.operationJournalPath)
    const warnings: CodexSessionRecoveryWarning[] = []
    const recovered = new CodexSessionsService({
      codexHome: data.codexHome, managerDataDirectory: data.managerData,
      // Force compaction both at startup and after the next successful move.
      journalCompactBytes: 128,
      onRecoveryWarning: (warning) => warnings.push(warning),
    })
    expect(sameInode(data.rolloutPath, target)).toBe(false)
    expect({ message: String(failure), state: entry.state, warnings }).toEqual({
      message: expect.stringContaining('手动核对'), state: 'rolled-back', warnings: [],
    })
    expect(String(failure)).not.toContain('自动修复')
    expect(String(entry.error)).not.toContain('自动清理')
    expect((await recovered.detail('session-1')).session.archived).toBe(false)
    const backup = String(entry.backupPath)
    fs.utimesSync(backup, new Date(0), new Date(0))
    await expect(recovered.archive('session-1')).resolves.toMatchObject({ archived: true })
    expect(fs.existsSync(backup)).toBe(true)
    expect(fs.existsSync(target)).toBe(true)
    await expect(recovered.restore('session-1')).resolves.toMatchObject({ rolloutPath: data.rolloutPath })
    // The successful round trip no longer needs a journal record. The
    // independent copy still needs manual review, including its own backup.
    expect(JSON.parse(fs.readFileSync(recovered.operationJournalPath, 'utf8'))).toEqual(entry)
    expect(fs.existsSync(backup)).toBe(true)
    expect(fs.existsSync(target)).toBe(true)
  })

  it('does not adopt a replacement at the path of an independent copy', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const replace = () => {
      fs.renameSync(target, `${target}.ours`)
      writeRollout(target, 'another-writer')
    }
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
    const open = fsPromises.open
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
      if (file === target && flags === 'r+') replace()
      const handle = await open(file, flags, mode)
      if (file === target && flags === 'wx') replace()
      return handle
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toThrow()
    } finally {
      spy.mockRestore()
      link.mockRestore()
    }
    expect((await service(data).detail('session-1')).session.archived).toBe(false)
    expect(fs.readFileSync(target, 'utf8')).toContain('another-writer')
    expect(fs.existsSync(`${target}.ours`)).toBe(true)
  })

  it('retains both files if the source grows during an independent copy', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const before = fs.readFileSync(data.rolloutPath, 'utf8')
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
    const open = fsPromises.open
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode)
      if (file === target) fs.appendFileSync(data.rolloutPath, '{"next":true}\n')
      return handle
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toThrow('手动核对')
    } finally {
      spy.mockRestore()
      link.mockRestore()
    }
    expect(fs.readFileSync(data.rolloutPath, 'utf8')).toContain('"next"')
    expect(fs.readFileSync(target, 'utf8')).toBe(before)
  })

  it('does not remove the source after an equal-length change to an independent copy', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const target = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const source = fs.readFileSync(data.rolloutPath, 'utf8')
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }))
    const stat = fsPromises.lstat
    let changed = false
    const spy = vi.spyOn(fsPromises, 'lstat').mockImplementation(async (file, options) => {
      if (!changed && file === target && fs.existsSync(target)) {
        changed = true
        fs.writeFileSync(target, source.replace('检查完成', '内容变化'))
        fs.utimesSync(target, new Date(0), new Date(0))
      }
      return stat(file, options)
    })
    try {
      await expect(sessions.archive('session-1')).rejects.toThrow('手动核对')
    } finally {
      spy.mockRestore()
      link.mockRestore()
    }
    expect(fs.readFileSync(data.rolloutPath, 'utf8')).toBe(source)
    expect(fs.readFileSync(target, 'utf8')).toContain('内容变化')
    expect(lastJournalEntry(sessions.operationJournalPath).retainedCopy).toBe(true)
  })

  it('copies an unchanged rollout across multiple chunks when hard links are unavailable', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    fs.appendFileSync(data.rolloutPath, 'x'.repeat(1024 * 1024 + 15))
    const before = fs.readFileSync(data.rolloutPath)
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EXDEV' }))
    try {
      const archived = await service(data).archive('session-1')
      expect(fs.existsSync(data.rolloutPath)).toBe(false)
      expect(fs.readFileSync(archived.rolloutPath).equals(before)).toBe(true)
    } finally {
      link.mockRestore()
    }
  })

  it('repairs the leftover hard link on the next start and makes the session usable again', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const failing = service(data)
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    const restore = refuseUnlink([data.rolloutPath, targetPath])
    await expect(failing.archive('session-1')).rejects.toThrow()
    restore()
    expect((await failing.list()).items[0]).toMatchObject({ rolloutAvailable: false })

    // The scanner released the file; starting the app again must self-heal.
    const recovered = service(data)

    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(false)
    expect(lastJournalEntry(recovered.operationJournalPath).state).toBe('rolled-back')
    expect((await recovered.list()).items[0]).toMatchObject({ archived: false, rolloutAvailable: true })
  })

  it('records a real rollback when the extra hard link can still be dropped', async () => {
    const data = fixture('session-1')
    const database = createThreadsDatabase(data.databasePath)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = service(data)
    const targetPath = path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath))
    // The source stays locked for good, and the target survives both the
    // unlink and moveFileDurably's own cleanup, so the link pair really forms.
    // The scanner then lets go, so the rollback can still finish in-process.
    const restore = refuseUnlink([data.rolloutPath, targetPath], { releaseTargetAfter: 2 })

    await expect(sessions.archive('session-1')).rejects.toThrow()
    restore()

    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    expect(fs.existsSync(targetPath)).toBe(false)
    expect(lastJournalEntry(sessions.operationJournalPath).state).toBe('rolled-back')
    expect((await sessions.list()).items[0]).toMatchObject({ archived: false, rolloutAvailable: true })
  })
})

/**
 * A profile moved to "another disk" with a junction left at the old place
 * (「C 盘搬家」). Codex canonicalizes the CODEX_HOME we launch it with, so the
 * rollout paths it records name the new location while ours names the old one.
 */
function relocatedProfileFixture(sessionId: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-sessions-relocated-')))
  temporaryDirectories.push(root)
  const home = path.join(root, 'Users', 'alice')
  const movedHome = path.join(root, 'D', 'alice')
  fs.mkdirSync(path.dirname(home), { recursive: true })
  fs.mkdirSync(movedHome, { recursive: true })
  // Junctions need no privilege on Windows; POSIX ignores the type argument.
  fs.symlinkSync(movedHome, home, 'junction')
  const codexHome = path.join(home, '.codex')
  const recordedRollout = path.join(movedHome, '.codex', 'sessions', '2026', '07', '24', `rollout-${sessionId}.jsonl`)
  writeRollout(recordedRollout, sessionId)
  const databasePath = path.join(codexHome, 'state_5.sqlite')
  const database = createThreadsDatabase(databasePath, true)
  insertThread(database, { id: sessionId, rolloutPath: recordedRollout })
  database.close()
  const data: Fixture = {
    root,
    codexHome,
    managerData: path.join(root, 'manager-data'),
    databasePath,
    rolloutPath: recordedRollout,
  }
  return { home, data }
}

describe('CodexSessionsService on a relocated profile', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  it('opens, archives and restores sessions Codex recorded under the moved location', async () => {
    const { home, data } = relocatedProfileFixture('session-1')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    const sessions = service(data)

    expect((await sessions.list()).items[0].rolloutAvailable).toBe(true)
    await expect(sessions.detail('session-1')).resolves.toMatchObject({
      session: { id: 'session-1', rolloutAvailable: true },
      messages: [expect.objectContaining({ text: '请检查项目' }), expect.objectContaining({ text: '检查完成' })],
    })
    const archived = await sessions.archive('session-1')
    expect(fs.existsSync(archived.rolloutPath)).toBe(true)
    const restored = await sessions.restore('session-1')
    expect(restored.archived).toBe(false)
    expect(fs.existsSync(restored.rolloutPath)).toBe(true)
  })

  it('keeps treating the moved location as outside CODEX_HOME while no policy accepts it', async () => {
    const { data } = relocatedProfileFixture('session-1')
    const sessions = service(data)

    expect((await sessions.list()).items[0].rolloutAvailable).toBe(false)
    await expect(sessions.detail('session-1')).rejects.toThrow('不在 CODEX_HOME 内')
  })

  it('keeps refusing a link the policy does not cover', async () => {
    const { data } = relocatedProfileFixture('session-1')
    setRelocatedFolderPolicy({ homeDirectories: [path.join(data.root, 'Users', 'bob')], acceptsTarget: () => true })
    const sessions = service(data)

    expect((await sessions.list()).items[0].rolloutAvailable).toBe(false)
    await expect(sessions.detail('session-1')).rejects.toThrow('不在 CODEX_HOME 内')
  })
})

describe('CodexSessionsService operation journal compaction', () => {
  function compactingService(data: Fixture, journalCompactBytes: number, databasePath = data.databasePath): CodexSessionsService {
    return new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath,
      managerDataDirectory: data.managerData,
      now: () => 1_721_800_000_123,
      journalCompactBytes,
    })
  }

  function journalLines(journalPath: string): Record<string, unknown>[] {
    return fs.readFileSync(journalPath, 'utf8').split(/\r?\n/).filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  it('shrinks the journal past the threshold to the archive a later restore reads back', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath, true)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const sessions = compactingService(data, 128)

    await sessions.archive('session-1')
    await sessions.restore('session-1')
    const archived = await sessions.archive('session-1')

    const kept = journalLines(sessions.operationJournalPath)
    const moved = fs.lstatSync(archived.rolloutPath, { bigint: true })
    expect(kept).toEqual([expect.objectContaining({
      sessionId: 'session-1',
      operation: 'archive',
      state: 'committed',
      sourcePath: data.rolloutPath,
      targetPath: archived.rolloutPath,
      targetIdentity: `${moved.dev}:${moved.ino}`,
    })])

    const restored = await sessions.restore('session-1')
    expect(restored.rolloutPath).toBe(data.rolloutPath)
    expect(fs.existsSync(data.rolloutPath)).toBe(true)
    // The restore undid the only archive left, so nothing needs keeping.
    expect(fs.readFileSync(sessions.operationJournalPath, 'utf8')).toBe('')
  })

  it('shrinks a journal that was already past the threshold at startup', async () => {
    const data = fixture()
    const database = createThreadsDatabase(data.databasePath, true)
    insertThread(database, { id: 'session-1', rolloutPath: data.rolloutPath })
    database.close()
    const first = service(data)
    const archived = await first.archive('session-1')
    const journalPath = first.operationJournalPath
    const history = fs.readFileSync(journalPath, 'utf8')
    const filler = Array.from({ length: 200 }, (_, index) => JSON.stringify({
      operationId: `old-${index}`,
      sessionId: `old-session-${index}`,
      operation: index % 2 === 0 ? 'archive' : 'restore',
      state: 'rolled-back',
      sourcePath: path.join(data.codexHome, 'sessions', `old-${index}.jsonl`),
      targetPath: path.join(data.codexHome, 'archived_sessions', `old-${index}.jsonl`),
      backupPath: path.join(data.managerData, `old-${index}.sqlite`),
      timestamp: '2026-07-24T00:00:00.000Z',
    })).join('\n')
    fs.writeFileSync(journalPath, `${filler}\n${history}`)
    const before = fs.statSync(journalPath).size

    const reopened = compactingService(data, 4096)
    const restored = await reopened.restore('session-1')

    expect(before).toBeGreaterThan(4096)
    expect(restored.rolloutPath).toBe(data.rolloutPath)
    expect(fs.existsSync(archived.rolloutPath)).toBe(false)
    expect(journalLines(journalPath).some((entry) => String(entry.operationId).startsWith('old-'))).toBe(false)
  })

  it('keeps every record while an interrupted operation still waits for recovery', async () => {
    const data = fixture()
    const journalPath = path.join(data.managerData, 'operations.jsonl')
    fs.mkdirSync(data.managerData, { recursive: true })
    const pending = {
      operationId: 'interrupted-1',
      sessionId: 'session-1',
      operation: 'archive',
      state: 'ready',
      sourcePath: data.rolloutPath,
      targetPath: path.join(data.codexHome, 'archived_sessions', path.basename(data.rolloutPath)),
      backupPath: path.join(data.managerData, 'backups', 'state.sqlite'),
      timestamp: '2026-07-24T00:00:00.000Z',
    }
    const content = `${Array.from({ length: 40 }, () => JSON.stringify(pending)).join('\n')}\n`
    fs.writeFileSync(journalPath, content)
    const warnings: string[] = []

    const sessions = new CodexSessionsService({
      codexHome: data.codexHome,
      databasePath: path.join(data.root, 'missing.sqlite'),
      managerDataDirectory: data.managerData,
      journalCompactBytes: 128,
      onRecoveryWarning: (warning) => warnings.push(warning.code),
    })

    // Queued behind the startup compaction, so awaiting it means that pass is done.
    await sessions.archive('session-1').catch(() => undefined)

    expect(sessions.operationJournalPath).toBe(journalPath)
    expect(warnings).toContain('database-unavailable')
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(content)
  })
})
