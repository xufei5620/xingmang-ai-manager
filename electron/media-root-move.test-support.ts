import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { createAiVideoService } from './ai-video-service'
import { AiVideoTaskStore } from './ai-video-task-store'
import * as bounded from './bounded-file'
import { createGenerationDesk } from './generation-desk'
import { createRecoveryInbox } from './recovery-inbox'
import * as recoveryFiles from './recovery-files'
import type { MediaRootMoveOptions } from './media-root-move'
import { resolveRealmDataRoots } from './realm-data-roots'


export const now = '2026-12-21T00:00:00.000Z'
export const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
export function hash(data: Buffer) {
  return createHash('sha256').update(data).digest('hex')
}
export const folders: string[] = []

export function removeMediaFolders() {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
}

export function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

export function read(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function tree(directory: string): Record<string, string> {
  if (!fs.existsSync(directory)) return {}
  return Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.lock'))
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return [path.relative(directory, file).split(path.sep).join('/'), hash(fs.readFileSync(file))]
    }))
}

export function fixture(base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-move-')), userId = 7) {
  if (!folders.includes(base)) folders.push(base)
  const userData = path.join(base, 'app')
  fs.mkdirSync(userData, { recursive: true })
  const scope = path.join('xm-account', 'user-' + userId)
  const old = resolveRealmDataRoots(userData, 'xm-account').rootDirectory
  const tasks = path.join(old, 'chat-video-tasks', 'user-' + userId, 'video-tasks.json')
  const image = path.join(old, 'ai-unsaved-images', 'user-' + userId, hash(png) + '.png')
  const inbox = path.join(userData, 'recovery-inbox', 'v1', scope)
  const registry = path.join(userData, 'media-roots', 'v1', scope)
  const [a, b, c] = ['甲', '乙', '丙'].map((name) => path.join(base, name, '星芒AI素材'))
  let revision = 1
  const identities = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => ({ authenticated: true, account: { userId } }),
  })
  const shared = {
    userData, identities, assertReady() {}, resolveLegacyVideo: async (): Promise<string> => { throw new Error('none') },
    media: { localVolumes: async () => [path.parse(base).root] },
  }
  const busy = vi.fn(() => false)
  const manager = createRecoveryInbox({
    ...shared, takeover: { hasClassicWork: busy, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
  })
  const classic = () => createRecoveryInbox(shared)
  const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/content')
    ? new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
    : Response.json({ id: String(input).split('/').at(-1), status: 'completed' }))
  function service(inboxFor = manager) {
    const forbidden = async (): Promise<never> => { throw new Error('unexpected classic operation') }
    const directory = path.join(old, 'chat-video-tasks')
    return createAiVideoService({
      baseUrl: 'https://relay.example.test', credentials: { resolveCredential: forbidden }, fetchImpl,
      readRecoveryKey: async () => 'cached', tasks: new AiVideoTaskStore({ rootDirectory: directory }),
      assets: { storeMp4: forbidden, readImageDataUri: forbidden, prepareProject: forbidden },
      recovery: { inbox: inboxFor, source: 'chat-video', afterTakeoverDirectory: directory + '-after-takeover', generationEnabled: true },
    })
  }
  const table = () => read(path.join(registry, 'roots.json'))
  const transaction = path.join(registry, 'transaction.json')
  const account = (root: string) => path.join(root, scope)
  const markerOf = (root: string) => read(path.join(root, '.xingmang-media-root.json')).rootId as string
  const move = (root: string, options?: MediaRootMoveOptions) => manager.mediaRoots.move(userId, root, options)
  const login = () => { revision += 2; return manager.takeOver(userId) }
  /** New works, saved the way the app saves them. */
  async function make(count: number) {
    const desk = createGenerationDesk({ capture: manager.capture, limiter: { acquire: async () => undefined } })
    const projectId = randomUUID()
    for (let made = 0; made < count; made++) {
      await desk.generate(userId, { projectId, operationId: randomUUID(), requestId: randomUUID(), trigger: 'manual', unitCount: 1 },
        async () => ({ kind: 'content', files: [png] }))
    }
  }
  const records = async () => [...(await manager.snapshot(manager.capture(userId)))!.index.byId.values()]
  async function deliver() {
    const waiting = (id: string) => ({ version: 2, userId, taskId: id, group: '视频', model: 'm', requestId: 'request-' + id, createdAt: now, prompt: '海' })
    save(tasks, { version: 2, userId, tasks: [waiting('one'), waiting('two')] })
    save(image, png)
    await manager.takeOver(userId)
    await manager.chooseFirstRoot(userId, a)
    await service().resumeVideoTask(1, userId, 'one')
    expect(await manager.images.flush(userId)).toBe('complete')
    save(path.join(account(a), 'projects', 'p1', 'project.json'), { name: '海浪' })
    save(path.join(account(a), 'requests', 'v1', 'p1', 'record.json'), { version: 1 })
    save(path.join(account(a), 'drafts', '.draft.json.' + randomUUID() + '.tmp'), 'half')
    save(path.join(account(a), '客户放的.txt'), Buffer.from('mine'))
  }
  return {
    base, userData, inbox, registry, a, b, c, manager, classic, service, fetchImpl, table, transaction, account, markerOf,
    make, move, login, records, deliver, busy, expire: () => { revision += 2 },
  }
}

export function rows(account: string) {
  const index = path.join(account, 'objects', 'v1')
  return fs.readdirSync(index, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[a-f0-9-]{36}\.json$/.test(entry.name))
    .map((entry) => read(path.join(entry.parentPath, entry.name)))
}

/** fs.cpSync with a Chinese path crashes Node 22 on Windows. */
export function copyTree(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)]
    if (entry.isDirectory()) copyTree(source, target)
    else fs.copyFileSync(source, target)
  }
}

/** Works only: what a customer would miss. */
export function works(account: string) {
  return Object.fromEntries(Object.entries(tree(account)).filter(([name]) =>
    /^(?:projects|recovered|requests|copies)\//.test(name)))
}

export async function stillUsesTheOldFolder(f: ReturnType<typeof fixture>, before: Record<string, string>) {
  expect(fs.existsSync(f.transaction)).toBe(false)
  expect(f.table()).toMatchObject({ generation: 1, activeRootId: f.markerOf(f.a) })
  expect(tree(f.a)).toEqual(before)
  expect(Object.keys(tree(f.b)).filter((name) => name !== '.xingmang-media-root.json')).toEqual([])
  expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
}

// Ending the login makes every later check fail, so nothing can be cleaned up,
// exactly as when the power goes at that point.
export function cutPower(f: ReturnType<typeof fixture>, step: 'copy' | 'verified' | 'aside' | 'placed' | 'switched') {
  const stop = () => { f.expire(); throw new Error('power cut') }
  if (step === 'copy') {
    const copy = bounded.copyBoundedFileExclusive
    let calls = 0
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementation(async (source, target, ...rest) => {
      if (++calls < 3) return copy(source, target, ...rest)
      fs.writeFileSync(target, 'half')
      return stop()
    })
    return
  }
  const publish = recoveryFiles.publishRecoveryDirectory
  if (step === 'switched') {
    const write = recoveryFiles.writeRecoveryJson
    vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) =>
      path.basename(file) === 'commit.json' ? stop() : write(file, ...rest))
    return
  }
  vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementation((stage, target, check) => {
    const aside = target.endsWith('.previous')
    if (step === 'verified') return stop()
    publish(stage, target, check)
    if (step === 'aside' ? aside : !aside) stop()
  })
}

export function loseCredential(account: string) {
  const moves = path.join(account, 'moves', 'v1')
  for (const id of fs.readdirSync(moves)) fs.rmSync(path.join(moves, id, 'commit.json'))
}
