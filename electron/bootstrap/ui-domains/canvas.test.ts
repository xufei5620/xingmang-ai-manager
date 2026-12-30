import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasFixture, solidPng } from '../../canvas-projects/canvas-fixture.test-support'
import { dataOf, draw } from '../../canvas-projects/canvas-service.test-support'
import type { CanvasVideoSender } from '../../canvas-projects/canvas-video-sender'
import { createChatCredentialCoordinator, type ChatCredentialCoordinator, type ChatKeyStoreLike } from '../../chat-credential-coordinator'
import { createNewApiClient } from '../../new-api-client'
import { createSub2ApiRelayBackend } from '../../sub2api-relay-backend'
import * as safeLocalData from '../../safe-local-data'
import { until } from '../../until.test-support'
import { createCanvasRuntime, resolveCanvasVideoTrial } from './canvas'
import type { UiDomainEnvironment } from './types'

const electron = vi.hoisted(() => ({
  root: '', version: '1.0.0', showOpenDialog: vi.fn(), showSaveDialog: vi.fn(),
  image: { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) },
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => electron.root, getVersion: () => electron.version, isPackaged: false },
  clipboard: {}, dialog: { showOpenDialog: electron.showOpenDialog, showSaveDialog: electron.showSaveDialog },
  nativeImage: { createFromBuffer: () => electron.image },
}))

beforeEach(() => {
  electron.root = path.resolve(__dirname, '../../..')
  electron.version = '1.0.0'
  electron.showOpenDialog.mockReset()
  electron.showSaveDialog.mockReset()
})

async function fixture(canvasVideoSender: CanvasVideoSender | null = null, catalog?: { site: 'xm' | 'api'; credentials: ChatCredentialCoordinator }) {
  const stored = await canvasFixture({ siteId: catalog?.site === 'api' ? 'solov-api' : 'solov' })
  const realm = () => ({
    captureRecovery: stored.capture, generationDesk: stored.openDesk(), canvasPictureSender: { send: vi.fn(), download: vi.fn() }, canvasVideoSender,
    listImageGroups: catalog ? catalog.credentials.listGroups : vi.fn(async () => [{ name: '视频', ratio: 1 }]),
    chatCredentials: catalog?.credentials ?? { prepareGroup: vi.fn(async () => ({ models: ['minimax-h3-base', 'gpt-image-2'] })) },
    canvasProjects: { listTransferable: vi.fn(async () => []) }, canvasProjectAssets: { readImageOwned: vi.fn() },
  })
  const current = { realm: realm() }
  const currentBusiness = vi.fn(() => current.realm)
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const runtime = createCanvasRuntime({
    platform: 'win32', runtimeLog, accountSessionReady: Promise.resolve(), userDataDirectory: stored.userData, mainWindow: () => null, currentBusiness,
    captureAccount: () => ({ lease: { siteId: catalog?.site ?? 'xm', userId: stored.state.userId, sessionRevision: stored.state.revision }, isCurrent: () => true }),
  } as unknown as UiDomainEnvironment, canvasVideoSender ? { video: true } : undefined)
  return { stored, runtime, current, currentBusiness, runtimeLog, realm }
}

describe('canvas runtime', () => {
  it.each(['xm', 'api'] as const)('keeps recovery and manual model reads free of key writes all the way to %s', async (site) => {
    const requests: string[] = []
    const group = '生图分组'
    const user = { id: 7, username: 'tester', email: 'tester@example.test', status: 'active', role: 'user', balance: 10 }
    const client = site === 'xm' ? createNewApiClient({
      baseUrl: 'https://xm.test.internal',
      async fetchImpl(input, init) {
        const path = new URL(input).pathname
        requests.push(`${init?.method ?? 'GET'} ${path}`)
        if (path === '/api/user/login') return Response.json({ success: true, message: '', data: {
          access_token: 'test-access-token', access_expires_at: '2099-01-01T00:00:00Z',
          user: { id: user.id, username: user.username, role: 1, group: 'default', quota: 1000, used_quota: 0 },
        } }, { headers: { 'set-cookie': 'refresh_token=fixture; Path=/; HttpOnly' } })
        if (path === '/api/user/self/groups') return Response.json({ success: true, message: '', data: { [group]: { desc: group, ratio: 1 } } })
        if (path === '/api/user/models') return Response.json({ success: true, message: '', data: ['gpt-image-2'] })
        throw new Error('unexpected request')
      },
    }) : createSub2ApiRelayBackend({
      async fetchImpl(input, init) {
        const path = new URL(input).pathname
        requests.push(`${init.method} ${path}`)
        const reply = (data: unknown) => Response.json({ code: 0, data })
        if (path === '/api/v1/settings/public') return reply({ site_name: 'fixture', turnstile_enabled: false })
        if (path === '/api/v1/auth/login') return reply({ user, access_token: 'fixture', refresh_token: 'fixture-refresh', expires_in: 3600, token_type: 'Bearer' })
        if (path === '/api/v1/auth/me' || path === '/api/v1/user/profile') return reply(user)
        if (path === '/api/v1/groups/available') return reply([{ id: 1, name: group, status: 'active', platform: 'openai', rate_multiplier: 1 }])
        if (path === '/api/v1/keys' && init.method === 'GET') return reply({ items: [], total: 0 })
        if (path === '/api/v1/keys' || path === '/api/v1/keys/1') return reply({
          id: 1, user_id: 7, group_id: 1, name: 'xingmang-chat', key: 'sk-test-only', status: 'active', quota: 0,
          quota_used: 0, created_at: '2026-09-01T00:00:00Z', expires_at: null, last_used_at: null,
        })
        throw new Error('unexpected request')
      },
    }).client
    await client.login({ username: user.email, password: 'fixture-only' })
    requests.length = 0
    const keyStore: ChatKeyStoreLike = { read: vi.fn(async () => []), upsert: vi.fn(async () => true), remove: vi.fn(), captureRevision: () => 0 }
    const modelService = { fetchAvailableModels: vi.fn(async () => ['gpt-image-2']) }
    const credentials = createChatCredentialCoordinator({ accountService: client, keyStore, modelService })
    const { runtime, current } = await fixture(null, { site, credentials })
    try {
      const first = await runtime.service.getGenerationOptions()
      const again = await runtime.service.getGenerationOptions()
      expect(requests).toEqual(site === 'xm' ? ['GET /api/user/self/groups', 'GET /api/user/models'] : expect.arrayContaining(['GET /api/v1/groups/available']))
      expect(requests.filter((entry) => !entry.startsWith('GET ') || entry.includes('/keys'))).toEqual([])
      expect(keyStore.upsert).not.toHaveBeenCalled()
      expect(keyStore.remove).not.toHaveBeenCalled()
      expect(modelService.fetchAvailableModels).not.toHaveBeenCalled()
      if (site === 'api') {
        for (const result of [first, again]) expect(result).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE', customerMessage: expect.stringContaining('生成') } })
        const prepared = await runtime.service.getGenerationOptions({ prepareForGeneration: true })
        expect(dataOf(prepared).image[0]?.models[0]?.id).toBe('gpt-image-2')
        expect(requests.filter((entry) => entry.startsWith('POST '))).toEqual(['POST /api/v1/keys'])
        expect(keyStore.upsert).toHaveBeenCalledOnce()
      } else {
        for (const result of [first, again]) expect(dataOf(result).image[0]?.models[0]?.id).toBe('gpt-image-2')
      }
      expect(current.realm.canvasPictureSender.send).not.toHaveBeenCalled()
    } finally {
      runtime.dispose?.()
    }
  })

  it('opens video in the 0.9 test packages only, and nowhere that reaches customers', async () => {
    for (const version of ['0.9.0', '0.9.12', '0.9.3-beta.1']) expect(resolveCanvasVideoTrial(version)).toBe(true)
    for (const version of ['0.2.28', '0.90.0', '1.0.0', '1.0.9', '10.9.0', '1.0.0-0.9.1', '']) expect(resolveCanvasVideoTrial(version)).toBeUndefined()
    const shown = async (version: string) => {
      electron.version = version
      const { runtime } = await fixture()
      const { features } = dataOf(await runtime.service.getOverview())
      runtime.dispose?.()
      return features.video
    }
    expect(await shown('0.9.12')).toBe(true)
    expect(await shown('1.0.0')).toBe(false)
  })

  it('touches neither the account nor the disk until it is first used', async () => {
    const f = await fixture()
    expect(f.runtime.activeWork?.()).toEqual([
      { label: '画布生成', count: 0, mayCost: true }, { label: '画布图片处理', count: 0, mayCost: false }, { label: '等待取回的视频', count: 0, mayCost: false, keepsRunning: 0, resumesNextTime: 0 },
    ])
    // Video is not switched on: nothing that would fetch an earlier clip may even look at the account.
    await Promise.resolve()
    f.runtime.online?.()
    f.runtime.resumed?.()
    f.runtime.prepareToQuit?.()
    f.runtime.quitAborted?.()
    expect(f.currentBusiness).not.toHaveBeenCalled()
    f.runtime.dispose?.()
  })

  it.each(['online', 'resumed', 'folderReady'] as const)('saves a held picture on %s without a second order', async (event) => {
    const { runtime, current } = await fixture()
    const { send, download } = current.realm.canvasPictureSender
    send.mockResolvedValue({ reply: { kind: 'link', url: 'https://example.test/picture' } })
    download.mockResolvedValue(await solidPng(8, 8))
    const outcomes: string[] = []
    runtime.service.subscribe((change) => {
      if (change.type === 'turn-changed') outcomes.push(change.turn.outputs[0].status)
    })
    try {
      dataOf(await runtime.service.generateImages(draw()))
      await until(() => expect(outcomes.at(-1)).toBe('unsaved'))
      expect(download).not.toHaveBeenCalled()
      expect(runtime[event]).toBeTypeOf('function')
      runtime[event]?.()
      if (event === 'resumed') runtime.online?.()
      await until(() => expect(outcomes.at(-1)).toBe('done'))
      expect(download).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledOnce()
      expect(dataOf(await runtime.service.listAssets({ limit: 10 })).assets).toHaveLength(1)
    } finally {
      runtime.dispose?.()
    }
  })

  it('asks for a paid video again only once quitting is called off or the account has settled', async () => {
    const collect = vi.fn<CanvasVideoSender['collect']>((_task, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    }))
    const send = vi.fn<CanvasVideoSender['send']>(async (_request, context) => {
      await context.note({ taskId: 'task-1' })
      return { reply: { kind: 'task' } }
    })
    const { runtime } = await fixture({ send, collect })
    const waiting = () => runtime.activeWork?.().find(({ label }) => label === '等待取回的视频')
    const asked = (times: number) => until(() => expect(collect).toHaveBeenCalledTimes(times))
    const still = () => until(() => expect(waiting()).toMatchObject({ count: 0 }))
    dataOf(await runtime.service.generateVideo({ clientRequestId: randomUUID(), prompt: '跑鞋', modelId: 'minimax-h3-base', ratio: '16:9', seconds: 5 }))
    await asked(1)
    // Leaving loses nothing: the server has the order and the number is on disk.
    expect(waiting()).toEqual({ label: '等待取回的视频', count: 1, mayCost: false, keepsRunning: 1, resumesNextTime: 1 })
    runtime.online?.()
    runtime.resumed?.()

    await runtime.prepareToQuit?.()
    await still()
    runtime.online?.()
    runtime.resumed?.()
    runtime.transitionSettled?.()
    await runtime.service.listTurns({ place: 'video' })
    expect(waiting()).toMatchObject({ count: 0 })
    await runtime.quitAborted?.()
    await asked(2)

    await runtime.quiesce?.()
    await still()
    runtime.online?.()
    await runtime.service.listTurns({ place: 'video' })
    expect(collect).toHaveBeenCalledTimes(2)
    runtime.transitionSettled?.()
    await asked(3)

    runtime.dispose?.()
    await still()
    runtime.online?.()
    await runtime.service.listTurns({ place: 'video' })
    expect(collect).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenCalledTimes(1)
    expect(collect).toHaveBeenLastCalledWith({ userId: 7, group: '视频', taskId: 'task-1' }, expect.any(AbortSignal), expect.any(Function))
  })

  it('says before quitting that a clip is paid for when its number could not be kept on this computer', async () => {
    const real = safeLocalData.writeAtomicSafeUtf8File
    const full = vi.spyOn(safeLocalData, 'writeAtomicSafeUtf8File').mockImplementation(async (file, ...rest) => {
      if (file.includes('canvas-videos')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return real(file, ...rest)
    })
    const send = vi.fn<CanvasVideoSender['send']>(async (_request, context) => {
      await context.note({ taskId: 'task-1' })
      return { reply: { kind: 'task' } }
    })
    const { runtime, runtimeLog } = await fixture({ send, collect: () => Promise.reject(new Error('offline')) })
    const waiting = () => runtime.activeWork?.().find(({ label }) => label === '等待取回的视频')
    dataOf(await runtime.service.generateVideo({ clientRequestId: randomUUID(), prompt: '跑鞋', modelId: 'minimax-h3-base', ratio: '16:9', seconds: 5 }))
    // Also when nobody is fetching it at the moment.
    await until(() => expect(runtimeLog.exception).toHaveBeenCalledWith('canvas', 'canvas.video.not-fetched', expect.any(Error)))
    expect(waiting()).toEqual({ label: '等待取回的视频', count: 1, mayCost: true, keepsRunning: 0, resumesNextTime: 0 })
    full.mockRestore()
    await runtime.service.listTurns({ place: 'video' })
    await until(() => expect(waiting()).toMatchObject({ mayCost: false }))
    runtime.dispose?.()
  })

  it.each(['quiesce', 'prepareToQuit'] as const)('%s waits until a paid order has its number', async (leave) => {
    let answer!: () => void
    const answered = new Promise<void>((resolve) => { answer = resolve })
    const send = vi.fn<CanvasVideoSender['send']>(async (_request, context) => {
      await answered
      await context.note({ taskId: 'task-1' })
      return { reply: { kind: 'task' } }
    })
    const collect = vi.fn<CanvasVideoSender['collect']>()
    const { runtime, stored } = await fixture({ send, collect })
    dataOf(await runtime.service.generateVideo({ clientRequestId: randomUUID(), prompt: '跑鞋', modelId: 'minimax-h3-base', ratio: '16:9', seconds: 5 }))
    await until(() => expect(send).toHaveBeenCalledOnce())
    let left = false
    const leaving = Promise.resolve(runtime[leave]?.()).then(() => { left = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(left).toBe(false)
    answer()
    await leaving
    const desk = stored.openDesk()
    expect((await desk.list(7, await desk.standaloneProject(7))).requests).toMatchObject([{ recovery: 'task', taskId: 'task-1' }])
    expect(collect).not.toHaveBeenCalled()
    runtime.dispose?.()
  })

  it('offers the bundled template and opens it as a new board', async () => {
    const { runtime } = await fixture()
    const [template] = dataOf(await runtime.service.listTemplates())
    expect(template).toMatchObject({ origin: 'official', title: expect.stringMatching(/[\u4e00-\u9fff]/) })
    const board = dataOf(await runtime.service.useTemplate({ templateId: template.templateId }))
    expect(board.document.nodes.length).toBeGreaterThan(0)
    expect(dataOf(await runtime.service.listProjects()).map(({ projectId }) => projectId)).toEqual([board.projectId])
  })

  it('still lists the boards and the own templates when the bundled file is missing', async () => {
    const { runtime, runtimeLog } = await fixture()
    electron.root = path.join(electron.root, 'nowhere')
    expect(dataOf(await runtime.service.listTemplates())).toEqual([])
    expect(runtimeLog.exception).toHaveBeenCalledWith('canvas', 'canvas.templates.failed', expect.any(Error))
    expect(dataOf(await runtime.service.listProjects())).toEqual([])
  })

  it('keeps one folder and one desk per site and takes the ones of the current site', async () => {
    const f = await fixture()
    await f.runtime.service.listAssets({ limit: 1 })
    await f.runtime.service.listClassicProjects()
    expect(f.current.realm.canvasProjects.listTransferable).toHaveBeenCalledOnce()
    const first = f.current.realm
    f.current.realm = f.realm()
    await f.runtime.service.listClassicProjects()
    expect(first.canvasProjects.listTransferable).toHaveBeenCalledOnce()
    expect(f.current.realm.canvasProjects.listTransferable).toHaveBeenCalledOnce()
  })

  it('writes a picture only where the customer said, and nowhere when the window is closed', async () => {
    const { runtime, stored } = await fixture()
    const { assetId } = dataOf(await runtime.service.importPictureBytes({ name: '杯子.png', bytes: await solidPng(4, 4) }))
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
    expect(await runtime.service.exportPictures({ assetIds: [assetId] })).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const target = path.join(stored.userData, 'out.png')
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    expect(dataOf(await runtime.service.exportPictures({ assetIds: [assetId] }))).toEqual({ saved: 1, failed: 0 })
    expect(electron.showSaveDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: '杯子.png' }))
  })
})
