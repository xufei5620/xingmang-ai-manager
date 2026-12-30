import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import * as recoveryFiles from './recovery-files'
import { createRecoveryInbox } from './recovery-inbox'
import {
  createGenerationDesk, GenerationNotSubmitted, GenerationPaused, GenerationTaskFailed, type GenerationDesk, type GenerationInput, type GenerationReply,
  type GenerationSendContext, type UnattendedLimiter,
} from './generation-desk'
import { parseGenerationLedgerEntry, parseGenerationRequest } from './generation-records'
import * as results from './generation-results'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const folders: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
})

interface Shared { time: number; revision: number; userId: number; siteId: 'solov' | 'solov-api'; signedOut?: boolean }

async function fixture(options: { base?: string; siteId?: Shared['siteId']; userId?: number } = {}) {
  const base = options.base ?? fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-desk-'))
  if (!options.base) folders.push(base)
  const userData = path.join(base, 'app')
  fs.mkdirSync(userData, { recursive: true })
  const state: Shared = { time: Date.parse('2026-12-26T00:00:00.000Z'), revision: 1, userId: options.userId ?? 7, siteId: options.siteId ?? 'solov' }
  const realmId = state.siteId === 'solov' ? 'xm-account' : 'api-account'
  const identities = createActiveIdentityReader({ siteId: state.siteId, realmId, accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => state.revision,
    getSessionState: () => state.signedOut ? { authenticated: false, account: null } : { authenticated: true, account: { userId: state.userId } },
  })
  const desks: GenerationDesk[] = []
  const inbox = createRecoveryInbox({
    userData, identities, assertReady() {}, resolveLegacyVideo: async (): Promise<string> => { throw new Error('none') },
    media: { localVolumes: async () => [path.parse(base).root] },
    takeover: { hasClassicWork: () => false, hasActiveGeneration: () => desks.some((desk) => desk.hasActiveRequests()), mayAlreadyBeStored: async () => false },
  })
  const custom = path.join(base, '星芒AI素材')
  await inbox.takeOver(state.userId)
  if (!fs.existsSync(path.join(userData, 'media-roots', 'v1', realmId, 'user-' + state.userId, 'roots.json'))) {
    await inbox.chooseFirstRoot(state.userId, custom)
  }
  const waits: number[] = []
  const wait = vi.fn(async (milliseconds: number, signal: AbortSignal) => {
    signal.throwIfAborted()
    waits.push(milliseconds)
    state.time += milliseconds
  })
  /** Same rule as the shared counter of the automations: 12 units in 60 seconds, first come first served. */
  function createLimiter() {
    let granted: { at: number; units: number }[] = []
    let line: Promise<unknown> = Promise.resolve()
    const acquire = vi.fn(({ units, signal = new AbortController().signal, onQueued }: Parameters<UnattendedLimiter['acquire']>[0]) => {
      const turn = line.then(async () => {
        const full = () => {
          granted = granted.filter((entry) => entry.at > state.time - 60_000)
          return granted.reduce((total, entry) => total + entry.units, 0) + units > 12
        }
        if (full()) onQueued?.()
        signal.throwIfAborted()
        while (full()) await wait(granted[0].at + 60_000 - state.time, signal)
        signal.throwIfAborted()
        granted.push({ at: state.time, units })
      })
      line = turn.catch(() => undefined)
      return turn
    })
    return { acquire }
  }
  const limiter = createLimiter()
  const open = (shared = limiter) => {
    const desk = createGenerationDesk({ capture: inbox.capture, now: () => state.time, limiter: shared })
    desks.push(desk)
    return desk
  }
  const account = (root = custom) => path.join(root, realmId, 'user-' + state.userId)
  const owner = { siteId: state.siteId, userId: String(state.userId) }
  const projectId = randomUUID()
  const requestFile = (key: { projectId: string; requestId: string }, root = custom) =>
    path.join(account(root), 'requests', 'v1', key.projectId, key.requestId.slice(0, 2), key.requestId + '.json')
  const entryFile = (key: { projectId: string; requestId: string }) =>
    path.join(userData, 'budget', 'v1', realmId, 'user-' + state.userId, 'entries', key.projectId, key.requestId.slice(0, 2), key.requestId + '.json')
  const input = (extra: Partial<GenerationInput> = {}): GenerationInput => ({
    projectId, operationId: randomUUID(), requestId: randomUUID(), trigger: 'manual', unitCount: 1, ...extra,
  })
  const key = (value: GenerationInput) => ({ projectId: value.projectId, requestId: value.requestId! })
  const request = (value: GenerationInput, root = custom) => parseGenerationRequest(fs.readFileSync(requestFile(key(value), root)), owner, key(value))
  const entry = (value: GenerationInput) => parseGenerationLedgerEntry(fs.readFileSync(entryFile(key(value))), owner, key(value))
  return {
    base, custom, state, inbox, desk: open(), open, limiter, createLimiter, wait, waits, account, projectId, input, key, request, entry, requestFile, entryFile,
    relogin: () => {
      state.revision += 2
      state.signedOut = false
    },
    signOut: () => {
      state.revision++
      state.signedOut = true
    },
  }
}

const picture = async (): Promise<GenerationReply> => ({ kind: 'content', files: [png] })

/** Tells when it is called for the first time. Several writes come before that, and a slow disk takes its time over them. */
function watched<Input extends unknown[], Output>(run: (...input: Input) => Output) {
  let notice = () => {}
  const called = new Promise<void>((resolve) => { notice = resolve })
  return {
    called,
    run: vi.fn((...input: Input): Output => {
      notice()
      return run(...input)
    }),
  }
}

/** Every file with its bytes. */
function files(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter((item) => item.isFile()).map((item) => item.name)
}

describe('interrupted account records', () => {
  it('stashes the returned bytes before publishing an unchanged request backup', async () => {
    const f = await fixture()
    const value = f.input()
    const file = f.requestFile(f.key(value))
    const backup = path.join(path.dirname(file), '.' + path.basename(file) + '.bak')
    const link = fs.linkSync
    const onDisk: number[] = []
    const observed = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to)
      if (to === backup) onDisk.push(files(path.join(f.account(), 'stash')).length)
    })
    try {
      await expect(f.desk.generate(7, value, picture)).resolves.toMatchObject({ request: { phase: 'saved' } })
      expect(onDisk).toEqual([1])
    } finally { observed.mockRestore() }
  })

  function interrupt(file: string) {
    const unlink = fs.unlinkSync
    return vi.spyOn(fs, 'unlinkSync').mockImplementation((name) => {
      if (typeof name === 'string' && name.startsWith(path.join(path.dirname(file), '.' + path.basename(file) + '.'))
        && name.endsWith('.tmp') && fs.lstatSync(name).nlink === 2) {
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(name)
    })
  }

  it('recovers the interrupted standalone project without replacing its id', async () => {
    const f = await fixture()
    const file = path.join(f.account(), 'requests', 'standalone.json')
    const stop = interrupt(file)
    await expect(f.desk.standaloneProject(7)).rejects.toThrow()
    stop.mockRestore()
    expect(fs.lstatSync(file).nlink).toBe(2)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).projectId
    f.relogin()
    expect(await f.open().standaloneProject(7)).toBe(saved)
    expect(fs.lstatSync(file).nlink).toBe(1)
    expect(await f.open().standaloneProject(7)).toBe(saved)
  })

  it.each(['request', 'ledger', 'ledger backup'])('finishes the first %s before reconciling other orders', async (kind) => {
    const f = await fixture()
    const value = f.input()
    const key = f.key(value)
    const main = kind === 'request' ? f.requestFile(key) : f.entryFile(key)
    const file = kind === 'ledger backup' ? path.join(path.dirname(main), '.' + path.basename(main) + '.bak') : main
    const stop = interrupt(file)
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    stop.mockRestore()
    expect(fs.lstatSync(file).nlink).toBe(2)
    f.relogin()
    const desk = f.open()
    await expect(desk.generate(7, f.input(), picture)).resolves.toMatchObject({ request: { phase: 'saved' } })
    expect(fs.lstatSync(file).nlink).toBe(1)
    expect(f.entry(value).phase).toBe('released')
    if (kind === 'ledger') {
      await expect(desk.generate(7, value, send)).rejects.toThrow()
    } else {
      await expect(desk.generate(7, value, send)).resolves.toMatchObject({ sent: false, request: { phase: 'not_submitted' } })
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('finishes the request backup before saving an already received result', async () => {
    const f = await fixture()
    const value = f.input()
    const key = f.key(value)
    const file = f.requestFile(key)
    const backup = path.join(path.dirname(file), '.' + path.basename(file) + '.bak')
    const stop = interrupt(backup)
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, value, send)).resolves.toMatchObject({ request: { phase: 'save_failed_after_charge' } })
    stop.mockRestore()
    expect(fs.lstatSync(backup).nlink).toBe(2)
    f.relogin()
    const desk = f.open()
    await expect(desk.generate(7, value, send)).resolves.toMatchObject({ sent: false })
    expect(fs.lstatSync(backup).nlink).toBe(1)
    await expect(desk.recover(7, key)).resolves.toMatchObject({ phase: 'saved' })
    expect(f.request(value).phase).toBe('saved')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('keeps a damaged registration open without blocking unrelated projects', async () => {
    const f = await fixture()
    const value = f.input()
    const key = f.key(value)
    const file = f.requestFile(key)
    const stop = interrupt(file)
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    stop.mockRestore()
    const tmp = fs.readdirSync(path.dirname(file)).find(name => name.endsWith('.tmp'))!
    fs.unlinkSync(path.join(path.dirname(file), tmp))
    fs.writeFileSync(file, '{')
    f.relogin()
    const desk = f.open()
    await expect(desk.generate(7, f.input({ projectId: randomUUID() }), picture)).resolves.toMatchObject({ request: { phase: 'saved' } })
    await expect(desk.generate(7, value, send)).rejects.toThrow()
    await expect(desk.generate(7, f.input(), send)).rejects.toThrow(/还没有核对清楚/)
    expect(send).not.toHaveBeenCalled()
    expect(f.entry(value).phase).toBe('registered')
    expect(fs.readFileSync(file, 'utf8')).toBe('{')
  })
})

describe('one paid request', () => {
  it('is recorded on both sides before it is sent, and saved with its row', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (context: GenerationSendContext): Promise<GenerationReply> => {
      expect(f.request(value)).toMatchObject({ phase: 'unconfirmed', gatewayRequestId: null })
      expect(f.entry(value)).toMatchObject({ phase: 'armed', trigger: 'manual', runId: null, settledMicros: null })
      await context.note({ gatewayRequestId: 'gateway-1' })
      expect(f.request(value)).toMatchObject({ gatewayRequestId: 'gateway-1' })
      return { kind: 'content', files: [png, { stream: async (write) => { await write(mp4); return mp4 } }] }
    })
    const result = await f.desk.generate(7, value, send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ sent: true, request: { phase: 'saved', recovery: null, gatewayRequestId: 'gateway-1' } })
    expect(result.request.assets.map((asset) => asset.sha256)).toEqual([hash(png), hash(mp4)])
    for (const asset of result.request.assets) {
      expect(hash(fs.readFileSync(path.join(f.account(), asset.relativePath)))).toBe(asset.sha256)
      const row = path.join(f.account(), 'objects', 'v1', asset.objectId.slice(0, 2), asset.objectId + '.json')
      expect(JSON.parse(fs.readFileSync(row, 'utf8'))).toMatchObject({ relativePath: asset.relativePath, sha256: asset.sha256 })
    }
    expect(files(path.join(f.account(), 'stash'))).toEqual([])
    expect(f.desk.hasActiveRequests()).toBe(false)
  })

  it('never sends the same request twice, in the same moment or after a restart', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(picture)
    const clicks = await Promise.allSettled([f.desk.generate(7, value, send), f.desk.generate(7, value, send)])
    expect(clicks.map((click) => click.status).sort()).toEqual(['fulfilled', 'rejected'])
    f.relogin()
    expect(await f.open().generate(7, value, send)).toMatchObject({ sent: false, request: { phase: 'saved' } })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([1, 2, 3])('sends nothing when write %i of the records fails, and lets the customer try again', async (failing) => {
    const f = await fixture()
    const value = f.input()
    const write = recoveryFiles.writeRecoveryJson
    let calls = 0
    vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (...args) => {
      if (++calls === failing) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return write(...args)
    })
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, value, send)).rejects.toThrow('请求未提交，本次未扣费')
    expect(send).not.toHaveBeenCalled()
    if (failing > 1) expect(f.entry(value).phase).toBe('released')
    if (failing > 2) expect(f.request(value).phase).toBe('not_submitted')
    await f.desk.generate(7, { ...value, requestId: randomUUID() }, send)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('refuses before any record when the disk is full or no folder is set', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(picture)
    const full = createGenerationDesk({
      capture: f.inbox.capture, limiter: f.limiter,
      readSpace: async () => ({ availableBytes: 1, totalBytes: 2, measuredPath: '/', deviceId: null }),
    })
    await expect(full.generate(7, value, send)).rejects.toThrow(/空间不足/)
    expect(fs.existsSync(f.entryFile(f.key(value)))).toBe(false)
    fs.renameSync(f.custom, f.custom + '-gone')
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps an unclear result open across restarts and blocks a second order until the customer confirms', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (): Promise<GenerationReply> => { throw new Error('socket closed with secret') })
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    expect(f.request(value)).toMatchObject({ phase: 'pending_reconcile', recovery: null })
    expect(f.entry(value).phase).toBe('armed')
    expect(fs.readFileSync(f.requestFile(f.key(value)), 'utf8')).not.toContain('secret')
    f.relogin()
    const desk = f.open()
    const again = { ...value, requestId: randomUUID() }
    await expect(desk.generate(7, again, send)).rejects.toThrow(/还没有核对清楚/)
    await expect(desk.generate(7, { ...again, trigger: 'mcp', runId: randomUUID(), startNew: true }, send)).rejects.toThrow(/还没有核对清楚/)
    expect(send).toHaveBeenCalledTimes(1)
    await desk.generate(7, { ...again, startNew: true }, picture)
    expect(f.request(value).phase).toBe('pending_reconcile')
  })

  it.each([{ kind: 'content', files: [] }, { kind: 'task' }] as const)('keeps an answer without a result open ($kind)', async (reply) => {
    const f = await fixture()
    const value = f.input()
    await expect(f.desk.generate(7, value, async () => ({ ...reply, files: [] }))).rejects.toThrow(/没有返回可用的结果/)
    expect(f.request(value)).toMatchObject({ phase: 'pending_reconcile' })
  })

  it.each([
    ['registered', 'not_submitted', 'released'],
    ['armed', 'pending_reconcile', 'armed'],
  ] as const)('reads the truth from disk after a power cut at %s', async (entryPhase, requestPhase, finalPhase) => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (): Promise<GenerationReply> => {
      // From here on nothing can be written any more.
      f.signOut()
      throw new Error('power cut')
    })
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    f.relogin()
    if (entryPhase === 'registered') {
      const armed = f.entry(value)
      fs.writeFileSync(f.entryFile(f.key(value)), JSON.stringify({ ...armed, phase: 'registered', armedAt: null, revision: 1 }))
      fs.unlinkSync(path.join(path.dirname(f.entryFile(f.key(value))), '.' + value.requestId + '.json.bak'))
    }
    const { requests } = await f.open().list(7, f.projectId)
    expect(requests).toMatchObject([{ phase: requestPhase }])
    expect(f.entry(value).phase).toBe(finalPhase)
  })

  it('never drops the oldest open request, and treats a damaged record as open', async () => {
    const f = await fixture()
    const first = f.input()
    const lost = async (): Promise<GenerationReply> => { throw new Error('lost') }
    await expect(f.desk.generate(7, first, lost)).rejects.toThrow()
    const sample = f.request(first)
    for (let index = 0; index < 105; index++) {
      const requestId = randomUUID()
      const file = f.requestFile({ projectId: f.projectId, requestId })
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ ...sample, requestId, operationId: randomUUID() }))
    }
    f.relogin()
    const desk = f.open()
    expect((await desk.list(7, f.projectId)).requests).toHaveLength(106)
    await expect(desk.generate(7, { ...first, requestId: randomUUID() }, picture)).rejects.toThrow(/还没有核对清楚/)
    const damaged = f.input({ projectId: randomUUID() })
    fs.mkdirSync(path.dirname(f.requestFile(f.key(damaged))), { recursive: true })
    fs.writeFileSync(f.requestFile(f.key(damaged)), '{"version":1')
    expect(await desk.list(7, damaged.projectId)).toEqual({ requests: [], damaged: 1 })
    await expect(desk.generate(7, { ...damaged, requestId: randomUUID() }, picture)).rejects.toThrow(/还没有核对清楚/)
    expect(fs.readFileSync(f.requestFile(f.key(damaged)), 'utf8')).toBe('{"version":1')
  })

  it('keeps two sites, two accounts and two projects apart although every id is the same', async () => {
    const f = await fixture()
    const other = await fixture({ base: f.base, siteId: 'solov-api' })
    const second = await fixture({ base: f.base, userId: 8 })
    const value = f.input()
    const send = vi.fn(picture)
    for (const [desk, userId] of [[f.desk, 7], [other.desk, 7], [second.desk, 8]] as const) {
      expect(await desk.generate(userId, value, send)).toMatchObject({ sent: true })
    }
    expect(await f.desk.generate(7, { ...value, projectId: randomUUID() }, send)).toMatchObject({ sent: true })
    expect(send).toHaveBeenCalledTimes(4)
  })

  it('travels with the media folder while the ledger stays, and is not sent again afterwards', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, picture)
    const scope = await f.desk.standaloneProject(7)
    const target = path.join(f.base, 'other', '星芒AI素材')
    await f.inbox.mediaRoots.move(7, target)
    const send = vi.fn(picture)
    expect(await f.desk.generate(7, value, send)).toMatchObject({ sent: false })
    expect(send).not.toHaveBeenCalled()
    const next = f.input()
    await f.desk.generate(7, next, send)
    expect(f.request(next, target).phase).toBe('saved')
    expect(fs.existsSync(f.requestFile(f.key(next)))).toBe(false)
    expect(await f.desk.standaloneProject(7)).toBe(scope)
  })
})

describe('results that could not be saved', () => {
  function failStash() {
    return vi.spyOn(results, 'stashGenerationResult').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
  }

  it('does not change the folder while an order waits for its task number, whichever came first', async () => {
    const f = await fixture()
    const target = path.join(f.base, '乙', '星芒AI素材')
    const value = f.input()
    let arrive = () => {}
    const arrived = new Promise<void>((resolve) => { arrive = resolve })
    const { run: send, called } = watched(async (context: GenerationSendContext): Promise<GenerationReply> => {
      await arrived
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    const first = f.desk.generate(7, value, send)
    await Promise.race([called, first])
    await expect(f.inbox.mediaRoots.move(7, target)).rejects.toThrow(/正在生成/)
    arrive()
    expect((await first).request).toMatchObject({ recovery: 'task', taskId: 'task-1' })

    // Started while the move was already looking at the disks, after its first question.
    const second = f.input()
    let started: ReturnType<typeof f.desk.generate> | undefined
    const readSpace = async () => {
      started ??= f.desk.generate(7, second, send)
      return null
    }
    await expect(f.inbox.mediaRoots.move(7, target, { readSpace })).rejects.toThrow(/正在生成/)
    expect((await started)?.request).toMatchObject({ recovery: 'task', taskId: 'task-1' })
    f.relogin()
    await f.inbox.mediaRoots.move(7, target)
    const task = vi.fn(async () => [mp4])
    const desk = f.open()
    for (const item of [value, second]) expect(await desk.recover(7, f.key(item), { task })).toMatchObject({ phase: 'saved' })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('publishes a stashed work later without another order', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(picture)
    const publish = vi.spyOn(results, 'publishGenerationResult').mockRejectedValueOnce(new Error('denied'))
    const { request } = await f.desk.generate(7, value, send)
    expect(request).toMatchObject({ phase: 'save_failed_after_charge', recovery: 'disk' })
    expect(files(path.join(f.account(), 'stash'))).toHaveLength(1)
    publish.mockRestore()
    f.relogin()
    const saved = await f.open().recover(7, f.key(value))
    expect(saved).toMatchObject({ phase: 'saved', recovery: null })
    expect(hash(fs.readFileSync(path.join(f.account(), saved.assets[0].relativePath)))).toBe(hash(png))
    expect(files(path.join(f.account(), 'stash'))).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('finishes a publication that stopped between the file and its row', async () => {
    const f = await fixture()
    const value = f.input()
    const write = recoveryFiles.writeRecoveryJson
    const spy = vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
      if (file.includes(path.join('objects', 'v1'))) throw new Error('power cut')
      return write(file, ...rest)
    })
    await f.desk.generate(7, value, picture)
    spy.mockRestore()
    expect(files(path.join(f.account(), 'assets'))).toHaveLength(1)
    expect(await f.desk.recover(7, f.key(value))).toMatchObject({ phase: 'saved' })
    expect(files(path.join(f.account(), 'assets'))).toHaveLength(1)
  })

  it('warns while the only copy is in memory, saves it from there, and does not pretend after a restart', async () => {
    const f = await fixture()
    const [first, second] = [f.input(), f.input()]
    const spy = failStash()
    expect((await f.desk.generate(7, first, picture)).request.recovery).toBe('memory')
    await f.desk.generate(7, second, picture)
    expect(f.desk.countUnsavedResults()).toBeGreaterThan(0)
    spy.mockRestore()
    expect(await f.desk.recover(7, f.key(first))).toMatchObject({ phase: 'saved' })
    f.relogin()
    const desk = f.open()
    await expect(desk.recover(7, f.key(second))).rejects.toThrow(/暂无可恢复/)
    expect(f.request(second)).toMatchObject({ phase: 'save_failed_after_charge', recovery: null })
  })

  /** The disk takes nothing any more, neither the work nor its record. */
  function fillDisk() {
    const full = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    const spies = [
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockRejectedValue(full),
      vi.spyOn(recoveryFiles, 'createRecoveryPart').mockRejectedValue(full),
    ]
    return () => { for (const spy of spies) spy.mockRestore() }
  }

  it('still says that nothing was sent when that could not be written down', async () => {
    const f = await fixture()
    let release = () => {}
    await expect(f.desk.generate(7, f.input(), async () => {
      release = fillDisk()
      throw new GenerationNotSubmitted('没有发出去')
    })).rejects.toBeInstanceOf(GenerationNotSubmitted)
    release()
  })

  it.each(['manual', 'automation'] as const)('saves a result from memory although not even its record could be written (%s)', async (trigger) => {
    const f = await fixture()
    const value = f.input({ trigger, ...(trigger === 'manual' ? {} : { runId: randomUUID() }) })
    let free = () => {}
    const send = vi.fn(async (): Promise<GenerationReply> => {
      free = fillDisk()
      return { kind: 'content', files: [png] }
    })
    expect(await f.desk.generate(7, value, send)).toMatchObject({ sent: true, request: { phase: 'save_failed_after_charge', recovery: 'memory' } })
    expect(f.request(value)).toMatchObject({ phase: 'unconfirmed', recovery: null })
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'save_failed_after_charge', recovery: 'memory' }])
    expect(f.desk.countUnsavedResults()).toBeGreaterThan(0)
    await expect(f.desk.recover(7, f.key(value))).resolves.toMatchObject({ recovery: 'memory' })
    free()
    expect(await f.desk.recover(7, f.key(value))).toMatchObject({ phase: 'saved' })
    expect(f.desk.countUnsavedResults()).toBe(0)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('counts a result once that two logins of the same person share', async () => {
    const f = await fixture()
    const kept = f.input()
    let free = () => {}
    await f.desk.generate(7, kept, async () => {
      free = fillDisk()
      return { kind: 'content', files: [png] }
    })
    free()
    expect(f.desk.countUnsavedResults()).toBe(1)
    let answer: (reply: GenerationReply) => void = () => {}
    const { run: sent, called } = watched(() => new Promise<GenerationReply>((resolve) => { answer = resolve }))
    const running = f.desk.generate(7, f.input(), sent)
    await Promise.race([called, running])
    f.relogin()
    await f.desk.list(7, f.projectId)
    expect(f.desk.countUnsavedResults()).toBe(1)
    answer({ kind: 'content', files: [png] })
    await running.catch(() => undefined)
  })

  it('downloads by an address and by a task number that are only in memory', async () => {
    const f = await fixture()
    const [linked, tasked] = [f.input(), f.input()]
    let free = () => {}
    const send = vi.fn(async (context: GenerationSendContext): Promise<GenerationReply> => {
      free = fillDisk()
      if (context.requestId === linked.requestId) return { kind: 'link', url: 'https://files.example.test/result' }
      await context.note({ taskId: 'task-9' })
      return { kind: 'task' }
    })
    expect((await f.desk.generate(7, linked, send)).request).toMatchObject({ recovery: 'temp-url' })
    free()
    expect((await f.desk.generate(7, tasked, send)).request).toMatchObject({ phase: 'pending_reconcile', recovery: 'task', taskId: 'task-9' })
    expect(f.request(tasked)).toMatchObject({ phase: 'unconfirmed', taskId: null })
    expect(f.desk.countUnsavedResults()).toBeGreaterThan(0)
    free()
    expect(await f.desk.recover(7, f.key(linked), { download: async () => ({ status: 200, files: [png] }) })).toMatchObject({ phase: 'saved' })
    const task = vi.fn(async () => [mp4])
    expect(await f.desk.recover(7, f.key(tasked), { task })).toMatchObject({ phase: 'saved', taskId: 'task-9' })
    expect(task).toHaveBeenCalledWith('task-9', expect.anything())
    expect(f.desk.countUnsavedResults()).toBe(0)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    { unitCount: 2, stashed: [png, mp4], first: 'saved' },
    { unitCount: 2, stashed: [png, png], first: 'pending_reconcile' },
    { unitCount: 1, stashed: [], first: null },
  ])('finds work that was stashed just before the power went out ($first)', async ({ unitCount, stashed, first }) => {
    const f = await fixture()
    const value = f.input({ unitCount })
    const send = vi.fn(async (): Promise<GenerationReply> => {
      const root = { directory: f.account(), rootId: f.inbox.capture(7).owner.userId, generation: 1 }
      for (const content of stashed) await results.stashGenerationResult(root, f.key(value), content, () => {})
      const folder = path.join(f.account(), 'stash', 'v1', value.projectId, value.requestId!)
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, randomUUID() + '.part'), png)
      fs.writeFileSync(path.join(folder, randomUUID() + '.png'), 'not a picture')
      // Everything after this point never happened.
      f.signOut()
      return { kind: 'content', files: stashed }
    })
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    f.relogin()
    expect(f.request(value)).toMatchObject({ phase: 'unconfirmed', assets: [] })
    const desk = f.open()
    if (first === null) await expect(desk.recover(7, f.key(value))).rejects.toThrow(/暂无可恢复/)
    else {
      const request = await desk.recover(7, f.key(value))
      expect(request).toMatchObject({ phase: first, recovery: null })
      expect(request.assets.map((asset) => asset.sha256).sort()).toEqual([...new Set(stashed.map(hash))].sort())
      for (const asset of request.assets) expect(hash(fs.readFileSync(path.join(f.account(), asset.relativePath)))).toBe(asset.sha256)
      f.relogin()
      expect((await f.open().list(7, f.projectId)).requests).toMatchObject([{ phase: first, assets: request.assets }])
    }
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('treats an order whose record is missing from the folder as still open', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, picture)
    fs.rmSync(f.requestFile(f.key(value)))
    f.relogin()
    const desk = f.open()
    expect(await desk.list(7, f.projectId)).toEqual({ requests: [], damaged: 1 })
    const send = vi.fn(picture)
    await expect(desk.generate(7, f.input({ operationId: value.operationId }), send)).rejects.toThrow(/还没有核对清楚/)
    expect(send).not.toHaveBeenCalled()
    await desk.generate(7, f.input({ operationId: value.operationId, startNew: true }), send)
  })

  it('still knows an unclear order after its lost folder was replaced during the same login', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, async (context) => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    await fs.promises.rm(f.custom, { recursive: true })
    await f.inbox.mediaRoots.replaceLost(7, path.join(f.base, '新硬盘'))
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, f.input({ operationId: value.operationId }), send)).rejects.toThrow(/还没有核对清楚/)
    expect(send).not.toHaveBeenCalled()
    expect(await f.desk.list(7, f.projectId)).toEqual({ requests: [], damaged: 1 })
    await f.desk.generate(7, f.input({ operationId: value.operationId, startNew: true }), send)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('requires live contents, the same owner and the original ledger before restoring an edit', async () => {
    const f = await fixture()
    const value = f.input()
    const key = f.key(value)
    const { request } = await f.desk.generate(7, value, async () => ({ kind: 'link', url: 'https://files.example.test/edit' }))
    const target = path.join(f.base, '新硬盘')
    await fs.promises.rename(f.custom, path.join(f.base, '离线'))
    await f.inbox.mediaRoots.replaceLost(7, target)
    await expect(f.desk.restore(7, key, { ...request, userId: '8' })).rejects.toThrow()
    await expect(f.desk.restore(7, key, { ...request, requestId: randomUUID() })).rejects.toThrow()
    await expect(f.open().restore(7, key, request)).rejects.toThrow()
    const ledger = f.entryFile(key)
    await fs.promises.rename(ledger, ledger + '.hold')
    await expect(f.desk.restore(7, key, request)).rejects.toThrow()
    expect(fs.existsSync(f.requestFile(key, target))).toBe(false)
    await fs.promises.rename(ledger + '.hold', ledger)
    await expect(f.desk.restore(7, key, request)).resolves.toMatchObject({ recovery: 'temp-url' })
  })

  it('enters an order again in the folder that replaced a lost one only when the caller still knows it and the ledger agrees', async () => {
    const f = await fixture()
    const value = f.input()
    const { request: remembered } = await f.desk.generate(7, value, async (context) => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    const target = path.join(f.base, '新硬盘')
    await fs.promises.rm(f.custom, { recursive: true })
    await f.inbox.mediaRoots.replaceLost(7, target)
    const task = vi.fn(async () => [mp4])
    await expect(f.desk.recover(7, f.key(value), { task })).rejects.toThrow()
    const stranger = { ...remembered, requestId: randomUUID() }
    await expect(f.desk.recover(7, { projectId: stranger.projectId, requestId: stranger.requestId }, { task }, stranger)).rejects.toThrow()
    await expect(f.desk.recover(7, f.key(value), { task }, stranger)).rejects.toThrow()
    expect(task).not.toHaveBeenCalled()
    expect(await f.desk.recover(7, f.key(value), { task }, remembered)).toMatchObject({ phase: 'saved', taskId: 'task-1' })
    expect(f.request(value, target)).toMatchObject({ phase: 'saved' })
    // It is no longer an order without a record.
    expect(await f.desk.list(7, f.projectId)).toMatchObject({ requests: [{ phase: 'saved' }], damaged: 0 })
    expect(f.entry(value)).toMatchObject({ phase: 'armed' })
  })

  it('writes a task number that the disk refused as soon as there is room, so that a restart still has it', async () => {
    const f = await fixture()
    const value = f.input()
    let free = () => {}
    await f.desk.generate(7, value, async (context) => {
      free = fillDisk()
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    expect(f.request(value).taskId).toBeNull()
    // Still full: shown from memory, nothing thrown.
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ recovery: 'task', taskId: 'task-1' }])
    free()
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ recovery: 'task', taskId: 'task-1' }])
    expect(f.request(value).taskId).toBe('task-1')
    expect(f.desk.countUnsavedResults()).toBe(0)
    f.relogin()
    const task = vi.fn(async () => [mp4])
    expect(await f.open().recover(7, f.key(value), { task })).toMatchObject({ phase: 'saved' })
    expect(task).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))
  })

  it('puts an order back into the folder without asking anyone, and gives a number only to a record that has none', async () => {
    const f = await fixture()
    const value = f.input()
    let free = () => {}
    const { request: remembered } = await f.desk.generate(7, value, async (context) => {
      free = fillDisk()
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    free()
    expect(f.request(value)).toMatchObject({ phase: 'unconfirmed', taskId: null })
    f.relogin()
    const desk = f.open()
    // Without what the caller still knows the clip is lost: nobody can ask for it.
    expect((await desk.list(7, f.projectId)).requests).toMatchObject([{ recovery: null, taskId: null }])
    expect(await desk.restore(7, f.key(value), remembered)).toMatchObject({ phase: 'pending_reconcile', recovery: 'task', taskId: 'task-1' })
    expect(f.request(value).taskId).toBe('task-1')
    // A number that is there stays, and somebody else's order goes nowhere.
    expect(await desk.restore(7, f.key(value), { ...remembered, taskId: 'task-2' })).toMatchObject({ taskId: 'task-1' })
    const stranger = { ...remembered, requestId: randomUUID() }
    await expect(desk.restore(7, { projectId: stranger.projectId, requestId: stranger.requestId }, stranger)).rejects.toThrow()

    const target = path.join(f.base, '新硬盘')
    await fs.promises.rm(f.custom, { recursive: true })
    await f.inbox.mediaRoots.replaceLost(7, target)
    expect(await desk.restore(7, f.key(value), remembered)).toMatchObject({ phase: 'pending_reconcile', recovery: 'task', taskId: 'task-1' })
    expect(await desk.list(7, f.projectId)).toMatchObject({ requests: [{ recovery: 'task' }], damaged: 0 })
    expect(await desk.recover(7, f.key(value), { task: async () => [mp4] })).toMatchObject({ phase: 'saved' })
    // Finished is finished, whatever the caller remembers.
    expect(await desk.restore(7, f.key(value), remembered)).toMatchObject({ phase: 'saved' })
  })

  it('keeps only the number of an order whose answer came while someone else was signed in, and only for its owner', async () => {
    const f = await fixture()
    const second = await fixture({ base: f.base, userId: 8 })
    const value = f.input()
    let answer = () => {}
    const arrived = new Promise<void>((resolve) => { answer = resolve })
    const { run: send, called } = watched(async (context: GenerationSendContext): Promise<GenerationReply> => {
      await arrived
      await context.note({ gatewayRequestId: 'gateway-1', taskId: 'task-1' })
      return { kind: 'task' }
    })
    const running = f.desk.generate(7, value, send)
    await Promise.race([called, running])
    f.relogin()
    f.state.userId = 8
    expect((await f.desk.list(8, f.projectId)).requests).toEqual([])
    answer()
    await expect(running).rejects.toThrow()
    expect(f.desk.countUnsavedResults()).toBe(1)
    expect((await f.desk.list(8, f.projectId)).requests).toEqual([])
    expect(second.state.userId).toBe(8)
    // Reopen the other account with a matching local request. An empty project would hide a misplaced task number.
    await expect(second.desk.generate(8, value, async () => { throw new Error('reset') })).rejects.toThrow('reset')
    const other = second.request(value)
    expect(other).toMatchObject({ userId: '8', taskId: null, gatewayRequestId: null, recovery: null })
    f.relogin()
    expect(await f.desk.list(8, f.projectId)).toEqual({ requests: [other], damaged: 0 })
    expect(second.request(value)).toEqual(other)
    expect(f.desk.countUnsavedResults()).toBe(1)
    const task = vi.fn(async () => [mp4])
    await expect(f.desk.recover(8, f.key(value), { task })).rejects.toThrow(/暂无可恢复/)
    expect(task).not.toHaveBeenCalled()
    f.relogin()
    f.state.userId = 7
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{
      ...f.key(value), userId: '7', phase: 'pending_reconcile', recovery: 'task', gatewayRequestId: 'gateway-1', taskId: 'task-1',
    }])
    expect(f.request(value).taskId).toBe('task-1')
    expect(f.desk.countUnsavedResults()).toBe(0)
    expect(await f.desk.recover(7, f.key(value), { task })).toMatchObject({ phase: 'saved', taskId: 'task-1' })
    expect(task).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))
  })

  it('downloads a short-lived address once for two clicks, and forgets it when it has expired', async () => {
    const f = await fixture()
    const url = 'https://files.example.test/result?token=secret'
    const link = async (): Promise<GenerationReply> => ({ kind: 'link', url })
    const [first, second] = [f.input(), f.input()]
    await f.desk.generate(7, first, link)
    await f.desk.generate(7, second, link)
    expect(fs.readFileSync(f.requestFile(f.key(first)), 'utf8')).not.toContain('secret')
    const download = vi.fn(async () => ({ status: 200, files: [png] }))
    const clicks = await Promise.all([f.desk.recover(7, f.key(first), { download }), f.desk.recover(7, f.key(first), { download })])
    expect(clicks.map((request) => request.phase)).toEqual(['saved', 'saved'])
    expect(download).toHaveBeenCalledTimes(1)
    const expired = vi.fn(async () => ({ status: 410, files: [] }))
    await expect(f.desk.recover(7, f.key(second), { download: expired })).rejects.toThrow(/暂无可恢复/)
    await expect(f.desk.recover(7, f.key(second), { download: expired })).rejects.toThrow(/暂无可恢复/)
    expect(expired).toHaveBeenCalledTimes(1)
  })

  it.each(['memory', 'disk'] as const)('recovers both a picture held on %s and a missing sibling without a second order', async (recovery) => {
    const f = await fixture()
    const value = f.input()
    const url = 'https://files.example.test/next?signature=private-download'
    const send = vi.fn(async (): Promise<GenerationReply> => ({ kind: 'link', url, files: [png] }))
    const failed = recovery === 'memory' ? failStash() : vi.spyOn(results, 'publishGenerationResult').mockRejectedValue(new Error('full'))
    expect((await f.desk.generate(7, value, send)).request.recovery).toBe(recovery)
    failed.mockRestore()
    const download = vi.fn(async () => ({ status: 200, files: [png] }))
    const saved = await f.desk.recover(7, f.key(value), { download })
    expect(saved.phase).toBe('saved')
    expect(saved.assets).toHaveLength(2)
    expect(download).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledWith(url, expect.any(AbortSignal))
    expect(send).toHaveBeenCalledTimes(1)
    expect(f.desk.countUnsavedResults()).toBe(0)
  })

  it('retires an expired address without losing previously saved pictures or skipping other downloads', async () => {
    const f = await fixture()
    const value = f.input()
    const url = 'https://files.example.test/expired'
    const next = 'https://files.example.test/next'
    const { request } = await f.desk.generate(7, value, async () => ({ kind: 'link', url, moreUrls: [next], files: [png] }))
    expect(request.assets).toHaveLength(1)
    const download = vi.fn(async (address: string) => address === url ? { status: 410, files: [] } : { status: 200, files: [png] })
    await f.desk.recover(7, f.key(value), { download })
    const partial = f.request(value)
    expect(partial.assets[0]).toEqual(request.assets[0])
    expect(partial.assets).toHaveLength(2)
    expect(partial).toMatchObject({ phase: 'pending_reconcile', recovery: null })
    await expect(f.desk.recover(7, f.key(value), { download })).rejects.toThrow(/暂无可恢复/)
    expect(download.mock.calls.map(([address]) => address)).toEqual([url, next])
    expect(f.desk.countUnsavedResults()).toBe(0)
  })

  it('hands a pending set of downloads back to the same account only, and never from disk', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, async () => ({
      kind: 'link', url: 'https://files.example.test/one', moreUrls: ['https://files.example.test/two'], files: [png],
    }))
    expect(f.request(value).assets).toHaveLength(1)
    await fixture({ base: f.base, userId: 8 })
    f.relogin()
    f.state.userId = 8
    const download = vi.fn(async () => ({ status: 200, files: [png] }))
    await expect(f.desk.recover(8, f.key(value), { download })).rejects.toThrow()
    expect(f.desk.countUnsavedResults(8)).toBe(0)
    expect(f.desk.countUnsavedResults()).toBe(1)
    f.relogin()
    f.state.userId = 7
    const restarted = f.open()
    await expect(restarted.recover(7, f.key(value), { download })).rejects.toThrow(/暂无可恢复/)
    expect((await restarted.list(7, f.projectId)).requests[0].assets).toHaveLength(1)
    expect(download).not.toHaveBeenCalled()
    expect(f.desk.countUnsavedResults(7)).toBe(1)
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'save_failed_after_charge', recovery: 'temp-url' }])
    expect(await f.desk.recover(7, f.key(value), { download })).toMatchObject({ phase: 'saved' })
    expect(download.mock.calls.flat().filter((item) => typeof item === 'string')).toEqual(['https://files.example.test/one', 'https://files.example.test/two'])
    expect(f.desk.countUnsavedResults()).toBe(0)
  })

  it('keeps the addresses still to download when the account changes while the other pictures are being written', async () => {
    const f = await fixture()
    const value = f.input()
    await expect(f.desk.generate(7, value, async () => {
      setImmediate(() => {
        f.relogin()
        f.state.userId = 8
        void f.desk.list(8, f.projectId).catch(() => undefined)
      })
      return { kind: 'link', url: 'https://files.example.test/one', moreUrls: ['https://files.example.test/two'], files: [png] }
    })).rejects.toThrow()
    f.relogin()
    f.state.userId = 7
    const download = vi.fn(async () => ({ status: 200, files: [png] }))
    await f.desk.list(7, f.projectId)
    const saved = await f.desk.recover(7, f.key(value), { download })
    expect(saved.phase).toBe('saved')
    expect(saved.assets).toHaveLength(3)
    expect(download.mock.calls.flat().filter((item) => typeof item === 'string')).toEqual(['https://files.example.test/one', 'https://files.example.test/two'])
    expect(f.desk.countUnsavedResults()).toBe(0)
  })

  it('fetches by the original task id after a restart, and a refused check never means "not submitted"', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (context: GenerationSendContext): Promise<GenerationReply> => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    expect((await f.desk.generate(7, value, send)).request).toMatchObject({ phase: 'pending_reconcile', recovery: 'task', taskId: 'task-1' })
    f.relogin()
    const desk = f.open()
    await expect(desk.recover(7, f.key(value), { task: async () => { throw new Error('403') } })).rejects.toThrow('403')
    expect(f.request(value)).toMatchObject({ phase: 'pending_reconcile', taskId: 'task-1' })
    const task = vi.fn(async (): Promise<Buffer[]> => [mp4])
    expect(await desk.recover(7, f.key(value), { task })).toMatchObject({ phase: 'saved' })
    expect(task).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('closes an accepted task only when the server itself says it failed, and never as free', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (context: GenerationSendContext): Promise<GenerationReply> => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    await f.desk.generate(7, value, send)
    expect(await f.desk.recover(7, f.key(value), { task: async () => { throw new GenerationTaskFailed('failed') } }))
      .toMatchObject({ phase: 'failed_unverified', recovery: null, taskId: 'task-1' })
    expect(f.request(value)).toMatchObject({ phase: 'failed_unverified', recovery: null, taskId: 'task-1', settlement: null })
    // It is over: after a restart nothing is asked again, and a new order needs no extra confirmation.
    f.relogin()
    const desk = f.open()
    const task = vi.fn(async (): Promise<Buffer[]> => [mp4])
    await expect(desk.recover(7, f.key(value), { task })).rejects.toThrow()
    expect(task).not.toHaveBeenCalled()
    await desk.generate(7, { ...value, requestId: randomUUID() }, picture)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not let a failed check of a task that had been finished take its result away', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, async (context) => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    const broken = { stream: async (): Promise<Buffer> => { throw new Error('line dropped') } }
    expect(await f.desk.recover(7, f.key(value), { task: async () => [broken] })).toMatchObject({ phase: 'save_failed_after_charge', recovery: 'task' })
    await expect(f.desk.recover(7, f.key(value), { task: async () => { throw new GenerationTaskFailed('expired') } })).rejects.toThrow('expired')
    expect(f.request(value)).toMatchObject({ phase: 'save_failed_after_charge', recovery: 'task' })
    expect(await f.desk.recover(7, f.key(value), { task: async () => [mp4] })).toMatchObject({ phase: 'saved' })
  })

  it('shows and stores nothing once another person signed in, and gives it back to the owner later', async () => {
    const f = await fixture()
    const value = f.input()
    const send = async (): Promise<GenerationReply> => {
      f.relogin()
      f.state.userId = 8
      await f.desk.list(8, f.projectId).catch(() => undefined)
      return { kind: 'content', files: [png] }
    }
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    expect(f.desk.countUnsavedResults(8)).toBe(0)
    expect(f.desk.countUnsavedResults()).toBe(1)
    expect(f.desk.isHeld(f.key(value))).toBe(true)
    await expect(f.desk.recover(8, f.key(value))).rejects.toThrow()
    f.state.userId = 7
    f.relogin()
    expect(files(path.join(f.account(), 'assets'))).toEqual([])
    expect(files(path.join(f.account(), 'stash'))).toEqual([])
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'save_failed_after_charge', recovery: 'memory' }])
    expect(await f.desk.recover(7, f.key(value))).toMatchObject({ phase: 'saved' })
    expect(f.desk.countUnsavedResults()).toBe(0)
    expect(f.desk.isHeld(f.key(value))).toBe(false)
  })

  it('still saves a result when the same person signed in again meanwhile', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (context: GenerationSendContext): Promise<GenerationReply> => {
      f.relogin()
      // The new login must neither close the request nor send it once more.
      expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'unconfirmed' }])
      await expect(f.desk.generate(7, value, send)).rejects.toBeInstanceOf(GenerationNotSubmitted)
      await context.note({ gatewayRequestId: 'gateway-1' })
      return { kind: 'content', files: [png] }
    })
    expect((await f.desk.generate(7, value, send)).request).toMatchObject({ phase: 'saved', gatewayRequestId: 'gateway-1' })
    expect(send).toHaveBeenCalledTimes(1)
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'saved' }])
    expect(f.desk.hasActiveRequests()).toBe(false)
  })

  it('keeps a result that came while signed out for the same person only', async () => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(async (): Promise<GenerationReply> => {
      f.signOut()
      return { kind: 'content', files: [png] }
    })
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    expect(files(path.join(f.account(), 'stash'))).toEqual([])
    f.relogin()
    expect((await f.desk.list(7, f.projectId)).requests).toMatchObject([{ phase: 'save_failed_after_charge', recovery: 'memory' }])
    expect(await f.desk.recover(7, f.key(value))).toMatchObject({ phase: 'saved' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['while it is stored', 'right after it is stored', 'before it is recorded'] as const)('keeps a result when the owner signs out %s', async (moment) => {
    const f = await fixture()
    const value = f.input()
    const send = vi.fn(picture)
    if (moment === 'while it is stored') {
      vi.spyOn(results, 'stashGenerationResult').mockImplementationOnce(async () => {
        f.signOut()
        throw new Error('expired')
      })
    } else if (moment === 'right after it is stored') {
      const stash = results.stashGenerationResult
      vi.spyOn(results, 'stashGenerationResult').mockImplementationOnce(async (...args) => {
        const asset = await stash(...args)
        f.signOut()
        return asset
      })
    } else {
      const write = recoveryFiles.writeRecoveryJson
      send.mockImplementationOnce(async () => {
        vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementationOnce(async (...args) => {
          f.signOut()
          return write(...args)
        })
        return picture()
      })
    }
    await expect(f.desk.generate(7, value, send)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.desk.countUnsavedResults()).toBeGreaterThan(0)
    f.relogin()
    expect(await f.desk.recover(7, f.key(value))).toMatchObject({ phase: 'saved' })
    expect(files(path.join(f.account(), 'stash'))).toEqual([])
  })

  it('keeps a task number that came while signed out', async () => {
    const f = await fixture()
    const value = f.input()
    await expect(f.desk.generate(7, value, async (context) => {
      f.signOut()
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })).rejects.toThrow()
    expect(f.desk.countUnsavedResults()).toBeGreaterThan(0)
    f.relogin()
    const task = vi.fn(async (): Promise<Buffer[]> => [mp4])
    expect(await f.desk.recover(7, f.key(value), { task })).toMatchObject({ phase: 'saved', taskId: 'task-1' })
    expect(task).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))
  })
})

describe('checking the real charge afterwards', () => {
  const checkedAt = '2026-12-26T01:00:00.000Z'

  it('tells "never charged" from "refunded", and keeps the net amount in the ledger', async () => {
    const f = await fixture()
    const failed = async (): Promise<GenerationReply> => ({ kind: 'failed', reason: '内容不符合要求' })
    const [free, refunded, kept] = [f.input(), f.input(), f.input()]
    await f.desk.generate(7, free, failed)
    await f.desk.generate(7, refunded, failed)
    await f.desk.generate(7, kept, picture)
    expect(f.request(free).phase).toBe('failed_unverified')
    await f.desk.settle(7, f.key(free), { debitQuota: 0, refundQuota: 0, checkedAt }, { source: null, micros: 0, ended: true })
    await f.desk.settle(7, f.key(refunded), { debitQuota: 9, refundQuota: 9, checkedAt }, { source: 'API', micros: 0, ended: true })
    await f.desk.settle(7, f.key(kept), { debitQuota: 9, refundQuota: 0, checkedAt }, { source: 'API', micros: 120_000, ended: true })
    expect([free, refunded, kept].map((value) => f.request(value).phase)).toEqual(['failed_confirmed_zero', 'failed_refunded_zero', 'saved'])
    expect(f.entry(kept)).toMatchObject({ phase: 'settled', settledMicros: 120_000, billingSource: 'API' })
    await expect(f.desk.settle(7, f.key(kept), { debitQuota: 5, refundQuota: 0, checkedAt }, { source: 'API', micros: 1, ended: true })).rejects.toThrow()
    expect(f.entry(kept).settledMicros).toBe(120_000)
  })

  it('still finds a stashed work whose charge was already settled', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, async (context) => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    })
    await f.desk.settle(7, f.key(value), { debitQuota: 10, refundQuota: 0, checkedAt }, { source: null, micros: 10, ended: true })
    expect(f.entry(value).phase).toBe('settled')
    const stash = results.stashGenerationResult
    vi.spyOn(results, 'stashGenerationResult').mockImplementationOnce(async (...args) => {
      await stash(...args)
      f.signOut()
      throw new Error('power cut')
    })
    await expect(f.desk.recover(7, f.key(value), { task: async () => [mp4] })).rejects.toThrow()
    f.relogin()
    // The task is no longer available, and is not needed either.
    const task = vi.fn(async (): Promise<Buffer[]> => { throw new Error('404') })
    expect(await f.open().recover(7, f.key(value), { task })).toMatchObject({ phase: 'saved' })
    expect(task).not.toHaveBeenCalled()
  })

  it('lets go of an unclear order once it is proven to have cost nothing', async () => {
    const f = await fixture()
    const broken = async (): Promise<GenerationReply> => { throw new Error('reset') }
    for (const [settlement, phase] of [
      [{ debitQuota: 0, refundQuota: 0, checkedAt }, 'failed_confirmed_zero'],
      [{ debitQuota: 9, refundQuota: 9, checkedAt }, 'failed_refunded_zero'],
      [{ debitQuota: 9, refundQuota: 0, checkedAt }, 'pending_reconcile'],
    ] as const) {
      const value = f.input()
      await expect(f.desk.generate(7, value, broken)).rejects.toThrow('reset')
      await f.desk.settle(7, f.key(value), settlement, { source: null, micros: 0, ended: true })
      expect(f.request(value).phase).toBe(phase)
      const again = f.desk.generate(7, f.input({ operationId: value.operationId }), picture)
      if (phase === 'pending_reconcile') await expect(again).rejects.toThrow(/还没有核对清楚/)
      else expect(await again).toMatchObject({ sent: true })
    }
  })

  it('does not let go of an order that may still be running and shows no charge yet', async () => {
    const f = await fixture()
    const value = f.input()
    await expect(f.desk.generate(7, value, async () => { throw new Error('reset') })).rejects.toThrow('reset')
    await expect(f.desk.settle(7, f.key(value), { debitQuota: 0, refundQuota: 0, checkedAt }, { source: null, micros: 0, ended: false })).rejects.toThrow()
    expect(f.request(value)).toMatchObject({ phase: 'pending_reconcile', settlement: null })
    await expect(f.desk.generate(7, f.input({ operationId: value.operationId }), picture)).rejects.toThrow(/还没有核对清楚/)
  })

  it('stays unverified while nothing is proven', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, async () => ({ kind: 'failed', reason: '失败' }))
    expect(await f.desk.noteRecheck(7, f.key(value), checkedAt)).toMatchObject({ phase: 'failed_unverified', recheckCount: 1, nextCheckAt: checkedAt })
  })
})

describe('automatic work', () => {
  const automatic = (f: Awaited<ReturnType<typeof fixture>>, runId: string, extra: Partial<GenerationInput> = {}) =>
    f.input({ trigger: 'automation', runId, ...extra })

  it('queues the thirteenth generation of a minute, counts a batch by its size, and keeps the order', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const queued = vi.fn()
    await f.desk.generate(7, automatic(f, runId, { unitCount: 8 }), picture, { onQueued: queued })
    f.state.time += 1000
    await f.desk.generate(7, automatic(f, runId, { unitCount: 4, trigger: 'mcp' }), picture, { onQueued: queued })
    expect(queued).not.toHaveBeenCalled()
    const order: number[] = []
    const next = (index: number) => f.desk.generate(7, automatic(f, runId), async () => { order.push(index); return picture() }, { onQueued: queued })
    await Promise.all([next(1), next(2), next(3)])
    expect(order).toEqual([1, 2, 3])
    expect(f.waits[0]).toBe(59_000)
    expect(queued.mock.calls[0]).toEqual([true])
    expect(queued).toHaveBeenLastCalledWith(false)
  })

  it('does not reset the minute after a restart or another login, and never queues the customer', async () => {
    const f = await fixture()
    const runId = randomUUID()
    await f.desk.generate(7, automatic(f, runId, { unitCount: 8 }), picture)
    await f.desk.generate(7, automatic(f, runId, { unitCount: 4 }), picture)
    f.relogin()
    // The counter itself starts empty after a restart.
    const limiter = f.createLimiter()
    const desk = f.open(limiter)
    // More than a whole minute allows. Two batches say it, fourteen single orders take a slow disk half a minute.
    for (let index = 0; index < 2; index++) await desk.generate(7, f.input({ unitCount: 8 }), picture)
    expect(limiter.acquire.mock.calls.map(([{ units }]) => units)).toEqual([12])
    expect(f.wait).not.toHaveBeenCalled()
    await desk.generate(7, automatic(f, runId), picture)
    expect(limiter.acquire.mock.calls.map(([{ units }]) => units)).toEqual([12, 1])
    expect(f.waits).toEqual([60_000])
  })

  it('counts the last minute of every account after a restart, once each', async () => {
    const f = await fixture()
    const runId = randomUUID()
    await f.desk.generate(7, automatic(f, runId, { unitCount: 8 }), picture)
    await f.desk.generate(7, automatic(f, runId, { unitCount: 4 }), picture)
    // Another person, who made nothing, is the first to sign in after the restart.
    const signIn = async (userId: number) => {
      f.relogin()
      f.state.userId = userId
      await f.inbox.takeOver(userId)
    }
    await signIn(8)
    await f.inbox.chooseFirstRoot(8, path.join(f.base, '另一个人'))
    const limiter = f.createLimiter()
    const desk = f.open(limiter)
    await desk.list(8, f.projectId)
    await signIn(7)
    await desk.list(7, f.projectId)
    expect(limiter.acquire.mock.calls.map(([{ units }]) => units)).toEqual([12])
    await signIn(8)
    await desk.list(8, f.projectId)
    await signIn(7)
    await desk.generate(7, automatic(f, runId), picture)
    expect(limiter.acquire.mock.calls.map(([{ units }]) => units)).toEqual([12, 1])
    expect(f.waits).toEqual([60_000])
  })

  it('takes no turn for the customer, for finished work or for a run that has stopped', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const value = automatic(f, runId)
    await f.desk.generate(7, f.input(), picture)
    expect(f.limiter.acquire).not.toHaveBeenCalled()
    await f.desk.generate(7, value, picture)
    expect(f.limiter.acquire).toHaveBeenCalledTimes(1)
    await f.desk.generate(7, { ...value, requestId: randomUUID() }, picture)
    await f.desk.stopRun(7, runId)
    await expect(f.desk.generate(7, automatic(f, runId), picture)).rejects.toMatchObject({ kind: 'stopped' })
    expect(f.limiter.acquire).toHaveBeenCalledTimes(1)
  })

  it('stops after three failures in a row and stays stopped after a restart until the customer continues', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const fail = vi.fn(async (): Promise<GenerationReply> => ({ kind: 'failed', reason: '内容不符合要求' }))
    const finished = automatic(f, runId)
    await f.desk.generate(7, automatic(f, runId), fail)
    await f.desk.generate(7, finished, picture)
    for (let index = 0; index < 3; index++) await f.desk.generate(7, automatic(f, runId), fail)
    f.relogin()
    const desk = f.open()
    const blocked = desk.generate(7, automatic(f, runId), fail)
    await expect(blocked).rejects.toMatchObject({ kind: 'failures', reason: '内容不符合要求', message: '连着 3 次没做成，先停下了' })
    await expect(blocked).rejects.toBeInstanceOf(GenerationPaused)
    expect(fail).toHaveBeenCalledTimes(4)
    await desk.continueRun(7, runId)
    // What this run already finished is handed back, not made again.
    const send = vi.fn(picture)
    expect(await desk.generate(7, { ...finished, requestId: randomUUID() }, send)).toMatchObject({ sent: false, request: { phase: 'saved' } })
    expect(send).not.toHaveBeenCalled()
    expect(await desk.generate(7, automatic(f, runId), send)).toMatchObject({ sent: true })
  })

  it('ends a row of failures with a task that is fetched later, and counts one work only once', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const fail = async (): Promise<GenerationReply> => ({ kind: 'failed', reason: '内容不符合要求' })
    const task = async (context: GenerationSendContext): Promise<GenerationReply> => {
      await context.note({ taskId: 'task-1' })
      return { kind: 'task' }
    }
    const failures = async () => (await f.desk.inspectRun(7, runId))?.consecutiveFailures
    const [first, second] = [automatic(f, runId), automatic(f, runId)]
    for (const send of [fail, fail]) await f.desk.generate(7, automatic(f, runId), send)
    await f.desk.generate(7, first, task)
    expect(await failures()).toBe(2)
    await f.desk.recover(7, f.key(first), { task: async () => [mp4] })
    expect(await failures()).toBe(0)
    await f.desk.generate(7, automatic(f, runId), fail)
    // Asked for once more: this success was already counted.
    await f.desk.recover(7, f.key(first), { task: async () => [mp4] })
    expect(await failures()).toBe(1)
    // The answer broke off after its number had come. That was counted, storing it later is not counted again.
    await expect(f.desk.generate(7, second, async (context) => {
      await task(context)
      throw new Error('reset')
    })).rejects.toThrow('reset')
    expect(await failures()).toBe(2)
    vi.spyOn(results, 'stashGenerationResult').mockRejectedValueOnce(new Error('disk'))
    await f.desk.recover(7, f.key(second), { task: async () => [mp4] })
    expect(await failures()).toBe(2)
    expect(await f.desk.recover(7, f.key(second))).toMatchObject({ phase: 'saved' })
    expect(await failures()).toBe(2)
  })

  it('stops after an hour, keeps what is done, and other runs go on', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const { request } = await f.desk.generate(7, automatic(f, runId), picture)
    f.state.time += 60 * 60_000
    await expect(f.desk.generate(7, automatic(f, runId), picture)).rejects.toMatchObject({ kind: 'duration', message: '已经跑了 1 小时，先停下了' })
    f.relogin()
    const desk = f.open()
    await expect(desk.generate(7, automatic(f, runId), picture)).rejects.toMatchObject({ kind: 'duration' })
    expect(fs.existsSync(path.join(f.account(), request.assets[0].relativePath))).toBe(true)
    await desk.generate(7, automatic(f, randomUUID()), picture)
    await desk.continueRun(7, runId)
    await desk.generate(7, automatic(f, runId), picture)
  })

  it('cancels everything in line the moment the customer stops it', async () => {
    const f = await fixture()
    const runId = randomUUID()
    const { run: waitInLine, called } = watched((_milliseconds: number, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    f.wait.mockImplementation(waitInLine)
    const finished = automatic(f, runId, { unitCount: 8 })
    await f.desk.generate(7, finished, picture)
    const send = vi.fn(picture)
    const queued = [8, 8].map((unitCount) => automatic(f, runId, { unitCount }))
    const waiting = queued.map((value) => f.desk.generate(7, value, send))
    const settled = Promise.allSettled(waiting)
    await Promise.race([called, settled])
    expect(f.wait).toHaveBeenCalled()
    await f.desk.stopRun(7, runId)
    expect((await settled).map((item) => item.status)).toEqual(['rejected', 'rejected'])
    await expect(f.desk.generate(7, automatic(f, runId), send)).rejects.toMatchObject({ kind: 'stopped' })
    expect(send).not.toHaveBeenCalled()
    const saved = f.request(finished)
    expect(saved.phase).toBe('saved')
    expect(await f.desk.list(7, f.projectId)).toEqual({ requests: [saved], damaged: 0 })
    expect(f.entry(finished)).toMatchObject({ runId, unitCount: 8 })
    for (const value of queued) {
      const key = f.key(value)
      expect(fs.existsSync(f.requestFile(key))).toBe(false)
      expect(fs.existsSync(f.entryFile(key))).toBe(false)
    }
    await f.desk.generate(7, automatic(f, randomUUID()), send)
  })

  it('remembers a stop that came before the first request', async () => {
    const f = await fixture()
    const runId = randomUUID()
    await f.desk.stopRun(7, runId)
    f.relogin()
    await expect(f.open().generate(7, automatic(f, runId), picture)).rejects.toMatchObject({ kind: 'stopped' })
  })

  it('rejects an automatic order without its run or above the batch limit, whatever it claims', async () => {
    const f = await fixture()
    const send = vi.fn(picture)
    await expect(f.desk.generate(7, f.input({ trigger: 'mcp' }), send)).rejects.toThrow()
    await expect(f.desk.generate(7, automatic(f, randomUUID(), { unitCount: 9 }), send)).rejects.toThrow(/最多/)
    await expect(f.desk.generate(7, f.input({ unitCount: 0 }), send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('generation records with random inputs', () => {
  it('never accept an extra field, another owner or a foreign path', async () => {
    const f = await fixture()
    const value = f.input()
    await f.desk.generate(7, value, picture)
    const good = f.request(value)
    const owner = { siteId: 'solov' as const, userId: '7' }
    const parse = (record: unknown) => parseGenerationRequest(Buffer.from(JSON.stringify(record)), owner, f.key(value))
    expect(parse(good)).toEqual(good)
    expect(() => parse({ ...good, siteId: 'solov-api' })).toThrow()
    fc.assert(fc.property(fc.integer({ min: 1 }).filter((id) => String(id) !== owner.userId), (id) => {
      expect(() => parse({ ...good, userId: String(id) })).toThrow()
    }))
    fc.assert(fc.property(fc.string({ minLength: 1 }).filter((name) => !(name in good)), fc.jsonValue(), (name, extra) => {
      expect(() => parse(Object.fromEntries([...Object.entries(good), [name, extra]]))).toThrow()
    }))
    fc.assert(fc.property(fc.string().filter((text) => text !== good.assets[0].relativePath), (relativePath) => {
      expect(() => parse({ ...good, assets: [{ ...good.assets[0], relativePath }] })).toThrow()
    }))
    fc.assert(fc.property(fc.webUrl(), (taskId) => { expect(() => parse({ ...good, taskId })).toThrow() }))
  })
})
