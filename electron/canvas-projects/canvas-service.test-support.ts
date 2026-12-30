import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { expect, vi } from 'vitest'
import type { CanvasDomainEvent, CanvasGenerateImagesInput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import type { UiResult } from '../ui-bridge/core/common'
import { canvasFixture, solidPng } from './canvas-fixture.test-support'
import type { CanvasModelSource } from './canvas-models'
import { createCanvasPictureSender } from './canvas-picture-sender'
import type { CanvasPixels } from './canvas-pixels'
import { createCanvasVideoSender } from './canvas-video-sender'
import { createCanvasService, type CanvasAccountTicket, type CanvasClassicSource, type CanvasFileDialogs, type CanvasHost, type CanvasServiceOptions } from './canvas-service'

export function relayAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export interface Held<T> {
  readonly promise: Promise<T>
  release(value: T): void
  fail(error: Error): void
}

export function hold<T>(): Held<T> {
  let release!: (value: T) => void
  let fail!: (error: Error) => void
  const promise = new Promise<T>((resolve, reject) => { release = resolve; fail = reject })
  return { promise, release, fail }
}

export function dataOf<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

/** 整块接起来跑：真的存盘、真的 generation-desk、真的出图服务，只有网络、系统窗口和解码是假的。 */
export async function canvasServiceFixture(options: Partial<CanvasServiceOptions> & { readonly siteId?: 'solov' | 'solov-api'; readonly noVideoSender?: true } = {}) {
  const fixture = await canvasFixture({ siteId: options.siteId })
  const { state } = fixture
  const relay = vi.fn<typeof fetch>(async () => relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
  const download = vi.fn(async (_url: string): Promise<Buffer> => solidPng(9, 9))
  const modelSource: CanvasModelSource = {
    listGroups: vi.fn(async () => [{ name: '画图', ratio: 1, image: true as const }, { name: '画图便宜', ratio: 0.5, image: true as const }]),
    listModels: vi.fn(async (group: string) => group === '画图' ? ['gpt-image-2', 'gemini-3.1-flash-image', 'claude-sonnet-5'] : ['gpt-image-2']),
  }
  const dialogs = {
    pickPictures: vi.fn<CanvasFileDialogs['pickPictures']>(async () => []),
    pickSavePath: vi.fn<CanvasFileDialogs['pickSavePath']>(async () => null),
    pickSaveFolder: vi.fn<CanvasFileDialogs['pickSaveFolder']>(async () => null),
    readClipboardPicture: vi.fn<CanvasFileDialogs['readClipboardPicture']>(async () => null),
    readPicture: vi.fn<CanvasFileDialogs['readPicture']>(async (filePath) => ({ name: filePath, bytes: await solidPng(6, 4) })),
    writePicture: vi.fn<CanvasFileDialogs['writePicture']>(async () => undefined),
    addPicture: vi.fn<CanvasFileDialogs['addPicture']>(async () => undefined),
    copyVideo: vi.fn<CanvasFileDialogs['copyVideo']>(async () => undefined),
    addVideo: vi.fn<CanvasFileDialogs['addVideo']>(async () => undefined),
  }
  const classic = {
    list: vi.fn<CanvasClassicSource['list']>(async () => []),
    readPicture: vi.fn<CanvasClassicSource['readPicture']>(async () => solidPng(7, 5)),
  }
  const decoded = new Map<string, CanvasPixels>()
  const log = vi.fn()
  const shared: Pick<Parameters<typeof createCanvasPictureSender>[0], 'baseUrl' | 'fetchImpl' | 'credentials'> = {
    baseUrl: 'https://relay.test',
    fetchImpl: (...request) => {
      const answer = relay(...request)
      wake()
      return answer
    },
    credentials: {
      resolveCredential: async (group) => ({
        userId: state.userId, group, models: ['gpt-image-2', 'gemini-3.1-flash-image', 'minimax-h3-base', 'grok-imagine-video'],
        keyCreated: false, apiKey: 'sk-unit-test', keyId: 1, keyName: 'image',
      }),
    },
  }
  const sender = createCanvasPictureSender({ ...shared, download })
  /** 这台电脑上存着的密钥。取以前的视频只读它。 */
  const readKey = vi.fn(async (_userId: number, _group: string): Promise<string | undefined> => 'sk-unit-test')
  const videoSender = createCanvasVideoSender({ ...shared, readKey, timing: { pollIntervalMs: 1, maximumPollIntervalMs: 2, maximumPollOutageMs: 40 } })
  const videoCover = vi.fn<CanvasServiceOptions['videoCover']>(async () => ({ mimeType: 'image/jpeg', bytes: Buffer.from('cover') }))
  /** 跟 bootstrap/ui-domains/host.ts 的凭证一个脾气：正在换的那几秒谁都不算，同一个人重新登录以后照样算他的。 */
  const login = { switching: false }
  const watchers = new Set<() => void>()
  const wake = (): void => { for (const watcher of [...watchers]) watcher() }
  const captureAccount = (): CanvasAccountTicket | null => {
    if (login.switching) return null
    const { userId, revision } = state
    return {
      lease: { siteId: fixture.account().includes('xm-account') ? 'xm' : 'api', userId, sessionRevision: revision },
      isCurrent: () => !login.switching && state.userId === userId,
    }
  }
  function open() {
    const desk = fixture.openDesk()
    const host = createCanvasService({
      captureAccount, business: () => ({ openFolder: fixture.openFolder, desk, sender, videoSender: options.noVideoSender ? null : videoSender, models: modelSource, classic }),
      codec: {
        decode: (bytes) => decoded.get(bytes.toString('base64')) ?? null,
        shrink: () => ({ mimeType: 'image/jpeg', bytes: Buffer.from('small') }),
      },
      upscale: null, dialogs, videoCover, now: fixture.now, log, folderRetryMs: 5,
      templates: { list: async () => [], open: async () => null },
      ...options,
    })
    const events: CanvasDomainEvent[] = []
    host.service.subscribe((event) => { events.push(event); wake() })
    return { host, service: host.service, events, desk }
  }
  return {
    ...fixture, login, relay, readKey, videoSender, videoCover, download, modelSource, credentials: shared.credentials, dialogs, classic, decoded, log, open,
    /** 造一张能「解开」的图。 */
    async picture(width: number, height: number, color: readonly [number, number, number, number] = [255, 0, 0, 255]) {
      const bytes = await solidPng(width, height, color)
      const rgba = Buffer.alloc(width * height * 4)
      for (let index = 0; index < width * height; index += 1) rgba.set(color, index * 4)
      decoded.set(bytes.toString('base64'), { width, height, rgba })
      return bytes
    },
    /**
     * 等到 `check` 不再抛错。每发出一次请求、每来一条消息就看一眼，不按钟点猜：
     * 发请求之前每一步都真的写盘，慢的机器上要好几秒。
     */
    seen(check: () => void): Promise<void> {
      return new Promise((resolve) => {
        const look = (): void => {
          try { check() } catch { return }
          watchers.delete(look)
          resolve()
        }
        watchers.add(look)
        look()
      })
    },
    /** 没有在做的了。每一步都真的写盘，慢的机器上几轮下来要十几秒。 */
    async idle(host: Pick<CanvasHost, 'activeWork'>) {
      await vi.waitFor(() => {
        const { paid, local, videos } = host.activeWork()
        if (paid + local + videos) throw new Error('still working')
      }, { timeout: 25_000, interval: 10 })
    },
    /** 写盘的结果要从盘上读回来才看得见的，用这个等：没有事件叫醒 `seen`，慢的机器上也要几秒。 */
    async stored(check: () => Promise<unknown>) {
      await vi.waitFor(check, { timeout: 25_000, interval: 10 })
    },
    /** 拔掉、接回素材盘。Windows 上里面有文件正开着时不让改名，等那一次写完再挪。 */
    async moveDisk(from: string, to: string) {
      await vi.waitFor(async () => {
        await fs.promises.rm(to, { recursive: true, force: true })
        await fs.promises.rename(from, to)
      }, { timeout: 25_000, interval: 10 })
    },
  }
}

/** 一次出图请求，每次一个新编号。 */
export function draw(extra: Partial<CanvasGenerateImagesInput> = {}): CanvasGenerateImagesInput {
  return { clientRequestId: randomUUID(), prompt: '一杯咖啡', modelId: 'gpt-image-2', ratio: '1:1', count: 1, referenceAssetIds: [], ...extra }
}

export function lastTurn(events: readonly { readonly type: string }[]): CanvasTurn {
  const found = events.filter((event): event is { readonly type: 'turn-changed'; readonly turn: CanvasTurn } => event.type === 'turn-changed').at(-1)
  if (!found) throw new Error('no turn event')
  return found.turn
}

export async function boardWithRefusedPicture(siteId: 'solov' | 'solov-api', count: 1 | 2 = 1) {
  const fixture = await canvasServiceFixture({ siteId })
  const { service, host, events } = fixture.open()
  const { projectId, revision } = dataOf(await service.createProject({}))
  fixture.readSpace.mockResolvedValue({ availableBytes: 1024, totalBytes: 1024 ** 4, measuredPath: fixture.userData, deviceId: null })
  dataOf(await service.generateImages(draw({ projectId, count })))
  await fixture.idle(host)
  fixture.readSpace.mockReset()
  const [original, sibling] = lastTurn(events).outputs
  expect(original).toMatchObject({ status: 'failed', charge: 'not-charged' })
  expect(fixture.relay).not.toHaveBeenCalled()
  const retry = draw({ projectId, retryOutputId: original.outputId })
  const pendingTurns = [{ turnId: retry.clientRequestId, retryOutputId: original.outputId }]
  const document = { nodes: [], edges: [], pendingTurns }
  dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
  const file = path.join(fixture.account(), 'projects', 'v1', projectId, 'turns.json')
  return { fixture, projectId, retry, document, file, original, sibling }
}
