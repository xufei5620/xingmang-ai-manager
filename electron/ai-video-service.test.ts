import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { AiVideoAssetStore } from './ai-video-asset-store'
import { awakeVideoPollSpan, createAiVideoService, delayVideoPoll, isAllowedVideoDownloadAddress, videoUploadAllowanceMs, type AiVideoAfterStopOutcome, type AiVideoGenerationInput } from './ai-video-service'
import { aiVideoDiskFullMessage, aiVideoUnconfirmedSubmissionMessage } from './ai-video-submission'
import { networkFailureMessages } from './network-failure'
import { createRelayLineFetch } from './relay-line-fetch'
import { isAiVideoUnconfirmedSubmission } from './ai-video-submission'
import { AI_VIDEO_TASK_VERSION, AiVideoTaskStore, MAXIMUM_VIDEO_TASKS, type FinishedAiVideoAsset, type FinishedAiVideoTask, type StoredAiVideoTask } from './ai-video-task-store'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function mp4Response(): Response {
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)])
  return new Response(bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) } })
}

// Tests never resolve real hostnames; signed CDN hosts resolve to a public
// documentation-free address unless a test says otherwise.
async function publicDnsLookup(): Promise<readonly string[]> {
  return ['93.184.216.34']
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

function stalledBodyResponse(contentType: string, onCancel?: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([0, 0, 0, 24])) },
    cancel() { onCancel?.() },
  }), { headers: { 'Content-Type': contentType } })
}

function setup(
  fetchImpl: typeof fetch,
  options: {
    pending?: StoredAiVideoTask[]
    tasks?: AiVideoTaskStore
    afterTakeover?: true
    dnsLookup?: (hostname: string) => Promise<readonly string[]>
    requestTimeoutMs?: number
    maximumPollOutageMs?: number
    onRequestStarted?: () => (() => void) | undefined
    captureVideoRoute?: (userId?: number) => () => void
    finishDispatchedAfterStop?: boolean
    onFinishedAfterStop?: (outcome: AiVideoAfterStopOutcome) => void
  } = {},
) {
  const credentials = {
    resolveCredential: vi.fn(async (group: string) => ({
      userId: 7, group, models: [
        'grok-imagine-video', 'minimax-h3-mini', 'minimax-h3-fast', 'minimax-h3-base',
      ], keyCreated: false,
      apiKey: 'sk-secret-never-return', keyId: 1, keyName: 'video',
    })),
  }
  const reservations = new Set<string>()
  // Requests sent without a task id coming back, as the real store keeps them.
  const unconfirmed = new Set<string>()
  let reservationSequence = 0
  const upsert = vi.fn(async (_task: StoredAiVideoTask) => undefined)
  const remove = vi.fn(async (_userId: number, _taskId: string) => undefined)
  const tasks = {
    list: vi.fn(async () => options.pending ?? []),
    upsert,
    reserve: vi.fn(async () => {
      if ((options.pending?.length ?? 0) + reservations.size >= MAXIMUM_VIDEO_TASKS) {
        throw new Error(`AI 视频待恢复任务已达 ${MAXIMUM_VIDEO_TASKS} 条上限，请先等待或清理已有任务`)
      }
      const reservationId = `reservation-${++reservationSequence}`
      reservations.add(reservationId)
      return reservationId
    }),
    commitReservation: vi.fn(async (reservationId: string, task: StoredAiVideoTask) => {
      if (!reservations.has(reservationId)) throw new Error('AI 视频任务预留已失效')
      await upsert(task)
      unconfirmed.delete(task.requestId)
      reservations.delete(reservationId)
    }),
    releaseReservation: vi.fn(async (_userId: number, reservationId: string) => {
      reservations.delete(reservationId)
    }),
    remove,
    // The real store drops the task and records the clip in one write; tests
    // that only care about the task being gone keep asserting on remove.
    finish: vi.fn(async (task: Pick<StoredAiVideoTask, 'userId' | 'taskId'>, _asset: FinishedAiVideoAsset) => remove(task.userId, task.taskId)),
    findFinished: vi.fn(async (_userId: number, _requestId: string): Promise<FinishedAiVideoTask | null> => null),
    markUnconfirmed: vi.fn(async (_userId: number, requestId: string) => {
      const earlier = unconfirmed.has(requestId)
      unconfirmed.add(requestId)
      return earlier
    }),
    clearUnconfirmed: vi.fn(async (_userId: number, requestId: string) => { unconfirmed.delete(requestId) }),
    findUnconfirmed: vi.fn(async (_userId: number, requestId: string) => (
      unconfirmed.has(requestId) ? { requestId, submittedAt: '2026-10-28T00:00:00.000Z' } : null
    )),
  }
  const assets = {
    prepareProject: vi.fn(async (_userId: number, _projectId?: string) => undefined),
    assertWritable: vi.fn(async (_userId: number, _projectId?: string) => undefined),
    storeMp4: vi.fn(async (_userId: number, _bytes: Buffer, metadata: { taskId: string }) => ({
      assetId: 'a'.repeat(43), localUrl: `xingmang-asset://video/${'a'.repeat(43)}`,
      mimeType: 'video/mp4' as const, fileName: 'video.mp4', taskId: metadata.taskId,
    })),
    readImageDataUri: vi.fn(async () => 'data:image/png;base64,aGVsbG8='),
    readOwned: vi.fn(async (_userId: number, _assetId: string, kind: 'image' | 'video' | 'audio') => ({
      asset: {
        mimeType: kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/mpeg',
        fileName: kind === 'image' ? 'reference.png' : kind === 'video' ? 'reference.mp4' : 'reference.mp3',
      },
      bytes: Buffer.from(`${kind}-reference`),
    })),
  }
  return {
    credentials, tasks, assets,
    service: createAiVideoService({
      baseUrl: 'https://xm.solov.cc', credentials, tasks: options.tasks ?? tasks, assets, fetchImpl,
      pollIntervalMs: 1, maximumPollIntervalMs: 2, maximumWaitMs: 2_000,
      dnsLookup: options.dnsLookup ?? publicDnsLookup,
      captureVideoRoute: options.captureVideoRoute,
      afterTakeover: options.afterTakeover,
      ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      ...(options.maximumPollOutageMs ? { maximumPollOutageMs: options.maximumPollOutageMs } : {}),
      ...(options.onRequestStarted ? { onRequestStarted: options.onRequestStarted } : {}),
      ...(options.finishDispatchedAfterStop ? { finishDispatchedAfterStop: true } : {}),
      ...(options.onFinishedAfterStop ? { onFinishedAfterStop: options.onFinishedAfterStop } : {}),
    }),
  }
}

function videoRoute() {
  let revision = 0
  return {
    change() { revision++ },
    captureVideoRoute() {
      const queued = revision
      return () => {
        if (queued !== revision) throw new Error('视频会话已变化')
      }
    },
  }
}

describe('createAiVideoService', () => {
  it('removes each poll abort listener after a normal delay', async () => {
    vi.useFakeTimers()
    const signal = new AbortController().signal
    const add = vi.spyOn(signal, 'addEventListener')
    const remove = vi.spyOn(signal, 'removeEventListener')
    const waiting = delayVideoPoll(10, signal)
    await vi.advanceTimersByTimeAsync(10)
    await waiting
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    vi.useRealTimers()
  })
  it('counts only awake time between polls toward the wait limit', () => {
    expect(awakeVideoPollSpan(1_000, 1_500, 1_000)).toBe(500)
    expect(awakeVideoPollSpan(1_000, 4_000, 1_000)).toBe(3_000)
    // A gap the poll schedule cannot explain is a closed lid: it counts as one ordinary round, not forty minutes.
    expect(awakeVideoPollSpan(1_000, 1_000 + 40 * 60_000, 1_000)).toBe(1_000)
    // A clock that jumped back says nothing about how long we waited.
    expect(awakeVideoPollSpan(5_000, 1_000, 1_000)).toBe(0)
  })

  it('keeps waiting for a paid clip after the computer slept past the wait limit', async () => {
    vi.useFakeTimers()
    try {
      let polls = 0
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_sleep', status: 'queued' })
        if (String(input).endsWith('/content')) return mp4Response()
        polls += 1
        // The lid closes for forty minutes between the second and third poll; timers do not run meanwhile.
        if (polls === 2) vi.setSystemTime(Date.now() + 40 * 60_000)
        return jsonResponse({ id: 'video_sleep', status: polls < 4 ? 'processing' : 'completed' })
      }) as unknown as typeof fetch
      const { service, tasks } = setup(fetchImpl, { requestTimeoutMs: 100 })
      const pending = service.generate(41, {
        requestId: 'lid-closed', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(100)
      expect(await pending).toMatchObject({ taskId: 'video_sleep', mimeType: 'video/mp4' })
      expect(polls).toBe(4)
      expect(tasks.remove).toHaveBeenCalledWith(7, 'video_sleep')
    } finally {
      vi.useRealTimers()
    }
  })

  it('checks once more when the wait limit is reached, and stops with the do-not-pay-again message only if it is still not done', async () => {
    vi.useFakeTimers()
    try {
      const startedAt = Date.now()
      let finishAfterLimit = true
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_limit', status: 'queued' })
        if (String(input).endsWith('/content')) return mp4Response()
        return jsonResponse({ id: 'video_limit', status: finishAfterLimit && Date.now() - startedAt > 2_000 ? 'completed' : 'processing' })
      }) as unknown as typeof fetch
      const { service, tasks } = setup(fetchImpl, { requestTimeoutMs: 100 })
      // Done right as the limit passes: the last look finds it and the clip comes back.
      const done = service.generate(41, {
        requestId: 'limit-done', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await done).toMatchObject({ taskId: 'video_limit' })

      finishAfterLimit = false
      const stuck = service.generate(41, {
        requestId: 'limit-stuck', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await stuck).toMatchObject({ message: '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 video_limit）。' })
      await service.whenIdle()
      expect(tasks.remove).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('submits once, persists id before polling, then downloads an owned MP4', async () => {
    const order: string[] = []
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') { order.push('post'); return jsonResponse({ id: 'video_123', status: 'queued' }) }
      if (url.endsWith('/content')) { order.push('content'); return mp4Response() }
      order.push('poll')
      return jsonResponse({ id: 'video_123', status: 'completed', progress: 100 })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)
    vi.mocked(tasks.upsert).mockImplementation(async () => { order.push('persist') })
    const stages: string[] = []

    await expect(service.generate(41, {
      requestId: 'request-1', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: (stage) => { stages.push(stage) } })).resolves.toMatchObject({ taskId: 'video_123', mimeType: 'video/mp4' })
    expect(order).toEqual(['post', 'persist', 'poll', 'content'])
    expect(tasks.releaseReservation).not.toHaveBeenCalled()
    expect(tasks.remove).toHaveBeenCalledWith(7, 'video_123')
    expect(assets.storeMp4).toHaveBeenCalledWith(7, expect.any(Buffer), { taskId: 'video_123', prompt: '海浪' })
    expect(stages).toEqual(['processing', 'downloading', 'saving'])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('reports the request id of the submission, which is the request the relay charges for', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_123', status: 'queued' }, 200, { 'x-oneapi-request-id': 'req-submit' })
      if (url.endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_123', status: 'completed', progress: 100 }, 200, { 'x-oneapi-request-id': 'req-poll' })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    const reports: unknown[] = []
    await service.generate(41, {
      requestId: 'billed-video', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, {
      onStage: () => undefined,
      onRelayDispatch: (sent) => { reports.push(['dispatch', sent]) },
      onRelayAnswer: (id) => { reports.push(['answer', id]) },
    })
    expect(reports).toEqual([['dispatch', true], ['answer', 'req-submit']])
  })

  it('prefers the completed TOS URL and never sends the API key to it', async () => {
    const signedUrl = 'https://storage.example.com/videos/video_signed.mp4?X-Amz-Signature=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_signed', status: 'queued' })
      if (url === signedUrl) return mp4Response()
      return jsonResponse({ id: 'video_signed', status: 'completed', url: signedUrl, content_type: 'video/mp4' })
    }) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'signed-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_signed' })
    const signedCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input) === signedUrl)
    expect(signedCall?.[1]?.headers).not.toHaveProperty('Authorization')
    expect(signedCall?.[1]?.redirect).toBe('error')
    expect(assets.storeMp4).toHaveBeenCalled()
  })

  it('falls back to the authenticated content endpoint for an expired or unsafe URL', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_fallback', status: 'queued' })
      if (url.endsWith('/content')) return mp4Response()
      return jsonResponse({
        id: 'video_fallback', status: 'completed',
        url: 'http://127.0.0.1/private.mp4', url_expires_at: '2000-01-01T00:00:00Z',
      })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'unsafe-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_fallback' })
    const contentCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input).endsWith('/content'))
    expect(contentCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-never-return' })
    expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input).includes('127.0.0.1'))).toBe(false)
  })

  it.each([
    ['refuses it (403, an expired signature)', () => jsonResponse({ error: { message: 'Request has expired' } }, 403)],
    ['cannot be reached', () => { throw new TypeError('fetch failed') }],
    ['hands back something that is not the clip', () => new Response('<html>blocked</html>', { headers: { 'Content-Type': 'text/html' } })],
  ])('fetches a paid clip through the relay when its signed URL %s (C4-29)', async (_label, signedAnswer) => {
    const signedUrl = 'https://storage.example.com/videos/video_retry.mp4?X-Amz-Signature=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_retry', status: 'queued' })
      if (url === signedUrl) return signedAnswer()
      if (url.endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_retry', status: 'completed', url: signedUrl, content_type: 'video/mp4' })
    }) as unknown as typeof fetch
    const { service, assets, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'signed-retry', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_retry' })
    const calls = vi.mocked(fetchImpl).mock.calls
    const signedCall = calls.find(([input]) => String(input) === signedUrl)
    const contentCall = calls.find(([input]) => String(input).endsWith('/content'))
    expect(signedCall?.[1]?.headers).not.toHaveProperty('Authorization')
    expect(contentCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-never-return' })
    expect(calls.findIndex(([input]) => String(input) === signedUrl)).toBeLessThan(calls.findIndex(([input]) => String(input).endsWith('/content')))
    expect(assets.storeMp4).toHaveBeenCalledOnce()
    expect(tasks.finish).toHaveBeenCalledOnce()
  })

  it('reports the relay\'s reason and keeps the task when neither the signed URL nor the relay delivers', async () => {
    const signedUrl = 'https://storage.example.com/videos/video_both.mp4?X-Amz-Signature=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_both', status: 'queued' })
      if (url === signedUrl) return jsonResponse({}, 403)
      if (url.endsWith('/content')) return jsonResponse({ error: { message: 'upstream unavailable' } }, 503)
      return jsonResponse({ id: 'video_both', status: 'completed', url: signedUrl })
    }) as unknown as typeof fetch
    const { service, assets, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'signed-both', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('视频服务暂时不可用')
    expect(assets.storeMp4).not.toHaveBeenCalled()
    // The paid task stays on record, so the next launch tries again instead of anyone paying twice.
    expect(tasks.finish).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  it('does not go on to the relay once the person stops the wait during the signed download', async () => {
    const signedUrl = 'https://storage.example.com/videos/video_stop.mp4?X-Amz-Signature=test'
    let signedStarted!: () => void
    const started = new Promise<void>((resolve) => { signedStarted = resolve })
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_stop', status: 'queued' })
      if (url === signedUrl) {
        signedStarted()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
      if (url.endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_stop', status: 'completed', url: signedUrl })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)

    const generation = service.generate(41, {
      requestId: 'signed-stop', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    await started
    service.cancel(41, 'signed-stop')
    await expect(generation).rejects.toThrow('已停止等待')
    expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input).endsWith('/content'))).toBe(false)
  })

  it('follows a bounded HTTPS content redirect without forwarding the API key', async () => {
    const contentUrl = 'https://xm.solov.cc/v1/videos/video_redirect/content'
    const storageUrl = 'https://storage.example.com/videos/video_redirect.mp4?sig=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_redirect', status: 'queued' })
      if (url === contentUrl) return new Response(null, { status: 302, headers: { Location: storageUrl } })
      if (url === storageUrl) return mp4Response()
      return jsonResponse({ id: 'video_redirect', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'redirect-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_redirect' })
    const contentCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input) === contentUrl)
    const storageCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input) === storageUrl)
    expect(contentCall?.[1]?.redirect).toBe('manual')
    expect(contentCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-never-return' })
    expect(storageCall?.[1]?.headers).not.toHaveProperty('Authorization')
    expect(assets.storeMp4).toHaveBeenCalled()
  })

  describe('streamed video downloads', () => {
    const request = { requestId: 'video-stream', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' as const }
    const signedUrl = 'https://storage.example.com/videos/stream.mp4?sig=test'
    const roots: string[] = []
    afterEach(() => {
      for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
    })

    function streamingSetup(
      response: (signed: boolean) => Response,
      descriptor: Record<string, unknown> = {},
      beforeWrite?: () => Promise<void>,
      captureVideoRoute?: () => () => void,
    ) {
      const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-streamed-download-'))
      roots.push(outputRoot)
      const store = new AiVideoAssetStore({ outputRoot })
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_stream', status: 'queued' })
        const url = String(input)
        if (url === signedUrl || url.endsWith('/content')) return response(url === signedUrl)
        return jsonResponse({ id: 'video_stream', status: 'completed', ...descriptor })
      }) as unknown as typeof fetch
      const fixture = setup(fetchImpl, { captureVideoRoute })
      const writes: number[] = []
      const beginMp4 = vi.fn(async (userId: number, metadata: { taskId: string }) => {
        const session = await store.beginComposedWrite(userId)
        return {
          ...session,
          async writeChunk(position: number, chunk: Uint8Array) {
            writes.push(chunk.byteLength)
            await beforeWrite?.()
            return session.writeChunk(position, chunk)
          },
          async finish() { return { ...await session.finish(), taskId: metadata.taskId } },
        }
      })
      Object.assign(fixture.assets, { beginMp4 })
      const files = () => fs.readdirSync(outputRoot, { recursive: true, encoding: 'utf8' }).filter((file) => /\.(tmp|mp4)$/.test(file))
      return { ...fixture, store, fetchImpl, writes, beginMp4, files }
    }

    it('aborts the temporary file before a second chunk or a publish after takeover', async () => {
      const route = videoRoute()
      const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4 * 1024 * 1024)])
      const fixture = streamingSetup(() => new Response(bytes), {}, async () => route.change(), route.captureVideoRoute)
      await expect(fixture.service.generate(41, request)).rejects.toThrow('视频会话已变化')
      await fixture.service.whenIdle()
      expect(fixture.writes).toEqual([4 * 1024 * 1024])
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
    })

    it('restarts a bad signed transfer with a fresh file, hashes each chunk and splits large chunks', async () => {
      const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4 * 1024 * 1024 + 128)])
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const fixture = streamingSetup((signed) => {
        const body = Buffer.from(bytes)
        if (signed) body[body.length - 1] = 1
        return new Response(body, { headers: { 'Content-Type': 'video/mp4' } })
      }, { url: signedUrl, content_type: 'video/mp4', size_bytes: bytes.length, sha256 })
      const result = await fixture.service.generate(41, request)
      expect(fixture.beginMp4).toHaveBeenCalledTimes(2)
      expect(fixture.beginMp4).toHaveBeenCalledWith(7, { taskId: 'video_stream', prompt: request.prompt })
      expect(fixture.assets.storeMp4).not.toHaveBeenCalled()
      expect(fixture.writes).toEqual([4 * 1024 * 1024, 140, 4 * 1024 * 1024, 140])
      expect((await fixture.store.readOwned(7, result.assetId)).bytes.equals(bytes)).toBe(true)
      expect(fixture.files()).toHaveLength(1)
      expect(fixture.tasks.finish).toHaveBeenCalledOnce()
      const calls = vi.mocked(fixture.fetchImpl).mock.calls
      expect(calls.find(([input]) => String(input) === signedUrl)?.[1]?.headers).not.toHaveProperty('Authorization')
      expect(calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    })

    it.each([
      ['missing body', () => new Response(null), {}, '视频文件没有内容'],
      ['empty body', () => new Response(new Uint8Array(0)), {}, '视频文件为空'],
      ['oversized body', () => new Response(Buffer.from('abc'), { headers: { 'Content-Length': String(512 * 1024 * 1024 + 1) } }), {}, '视频文件超过安全上限'],
      ['invalid MP4', () => new Response(Buffer.from('not mp4')), {}, '视频内容无效'],
      ['wrong size', mp4Response, { size_bytes: 1 }, '视频文件大小校验失败'],
      ['wrong hash', mp4Response, { sha256: 'f'.repeat(64) }, '视频文件完整性校验失败'],
      ['wrong type', mp4Response, { content_type: 'application/octet-stream' }, '视频下载响应类型与任务不匹配'],
    ] as const)('keeps the task and removes any partial file on %s', async (_label, response, descriptor, message) => {
      const fixture = streamingSetup(response, descriptor)
      await expect(fixture.service.generate(41, request)).rejects.toThrow(message)
      await fixture.service.whenIdle()
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
      expect(fixture.tasks.remove).not.toHaveBeenCalled()
    })

    it('does not redownload from the relay on a local write failure and preserves D38', async () => {
      const fixture = streamingSetup(mp4Response, { url: signedUrl }, async () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      })
      await expect(fixture.service.generate(41, request)).rejects.toThrow(aiVideoDiskFullMessage)
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
      expect(vi.mocked(fixture.fetchImpl).mock.calls.some(([input]) => String(input).endsWith('/content'))).toBe(false)
    })

    it('does not count disk backpressure against network inactivity', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const fixture = streamingSetup(mp4Response, {}, async () => { await vi.advanceTimersByTimeAsync(61_000) })
        await expect(fixture.service.generate(41, request)).resolves.toMatchObject({ taskId: 'video_stream' })
        expect(fixture.files()).toHaveLength(1)
        expect(fixture.tasks.finish).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
      } finally { vi.useRealTimers() }
    })

    it('removes the temporary file if the transport fails after a partial write', async () => {
      let first = true
      const fixture = streamingSetup(() => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!first) throw new Error('connection closed')
          first = false
          controller.enqueue(Buffer.alloc(24))
        },
      }, { highWaterMark: 0 })))
      await expect(fixture.service.generate(41, request)).rejects.toThrow('connection closed')
      expect(fixture.writes).toEqual([24])
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
    })

    it('waits for the last in-flight write before cleaning up a canceled transfer', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const fixture = streamingSetup(mp4Response, {}, () => gate)
      const generating = fixture.service.generate(41, request)
      await vi.waitFor(() => expect(fixture.writes.length).toBe(1))
      fixture.service.cancelAll()
      try {
        await expect(generating).rejects.toThrow()
        const idle = fixture.service.whenIdle().then(() => 'idle')
        expect(await Promise.race([idle, new Promise<string>((resolve) => setImmediate(() => resolve('writing')))])).toBe('writing')
      } finally {
        release()
        await fixture.service.whenIdle()
      }
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
    })

    it('cleans up a stalled response on cancellation before the service reports idle', async () => {
      const cancel = vi.fn()
      const fixture = streamingSetup(() => stalledBodyResponse('video/mp4', cancel))
      const generating = fixture.service.generate(41, request)
      try {
        await vi.waitFor(() => expect(fixture.writes).toEqual([4]))
      } finally {
        fixture.service.cancelAll()
        await expect(generating).rejects.toThrow()
        await fixture.service.whenIdle()
      }
      expect(cancel).toHaveBeenCalledOnce()
      expect(fixture.files()).toEqual([])
      expect(fixture.tasks.finish).not.toHaveBeenCalled()
    })
  })

  it('checks the completed download size and sha256 metadata', async () => {
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)])
    const digest = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
    const signedUrl = 'https://storage.example.com/videos/video-integrity.mp4?sig=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_integrity', status: 'queued' })
      if (url === signedUrl) return new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } })
      return jsonResponse({ id: 'video_integrity', status: 'completed', url: signedUrl, size_bytes: bytes.length, sha256: digest })
    }) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    await expect(service.generate(41, {
      requestId: 'integrity-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_integrity' })
    expect(assets.storeMp4).toHaveBeenCalledWith(7, bytes, expect.any(Object))
  })

  it('persists canvas correlation alongside a newly submitted task', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_correlated', status: 'queued' })
      return String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_correlated', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    await service.generate(41, {
      requestId: 'request-correlation', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      projectId: '11111111-1111-4111-8111-111111111111', runId: 'run-123', nodeId: 'video-node',
      attemptId: 'attempt-123', graphRevision: 'a'.repeat(64),
    })
    expect(tasks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'video_correlated', projectId: '11111111-1111-4111-8111-111111111111', runId: 'run-123',
      nodeId: 'video-node', attemptId: 'attempt-123', graphRevision: 'a'.repeat(64),
    }))
  })

  it('uses an owned local image as a bounded data URI for image-to-video', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'video_image', status: 'queued' })
        : String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_image', status: 'completed' })
    )) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    await service.generate(41, {
      requestId: 'request-image', group: '生图分组', model: 'grok-imagine-video', prompt: '镜头推进',
      seconds: '4', imageAssetId: 'b'.repeat(43), width: 720, height: 1280, expectedUserId: 7,
    })
    expect(assets.readImageDataUri).toHaveBeenCalledWith(7, 'b'.repeat(43))
    const [postUrl, postInit] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(postUrl)).toBe('https://xm.solov.cc/v1/videos')
    expect(postInit?.method).toBe('POST')
    const body = JSON.parse(String(postInit?.body))
    expect(body).toMatchObject({
      image: 'data:image/png;base64,aGVsbG8=',
      width: 720,
      height: 1280,
    })
  })

  it('submits MiniMax text-to-video as JSON with an idempotency key', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'task_minimax_text', status: 'queued' })
        : String(input).endsWith('/content')
          ? mp4Response()
          : jsonResponse({ id: 'task_minimax_text', status: 'completed', progress: 100 })
    )) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await service.generate(41, {
      requestId: 'minimax-text', group: '生图分组', model: 'minimax-h3-base', prompt: '纸船穿过溪流',
      seconds: '6', mode: 't2va', resolution: '720p', aspectRatio: '9:16', promptOptimization: true,
    })

    expect(assets.readOwned).not.toHaveBeenCalled()
    const [postUrl, postInit] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(postUrl)).toBe('https://xm.solov.cc/v1/videos')
    expect(postInit?.headers).toMatchObject({
      'Content-Type': 'application/json',
      'Idempotency-Key': 'minimax-text',
    })
    expect(JSON.parse(String(postInit?.body))).toEqual({
      model: 'minimax-h3-base', mode: 't2va', resolution: '720p', prompt: '纸船穿过溪流',
      seconds: '6', aspect_ratio: '9:16', prompt_optimization: true,
    })
  })

  it('submits owned MiniMax media as multipart without overriding its boundary', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'task_minimax_media', status: 'queued' })
        : String(input).endsWith('/content')
          ? mp4Response()
          : jsonResponse({ id: 'task_minimax_media', status: 'completed' })
    )) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const images = ['a'.repeat(43), 'b'.repeat(43)]
    // MiniMax H3 no longer accepts reference videos; image/audio multipart remains supported.
    const videos: string[] = []
    const audios = ['m'.repeat(43)]

    await service.generate(41, {
      requestId: 'minimax-media', group: '生图分组', model: 'minimax-h3-fast', prompt: '保留人物、动作和声音',
      seconds: '10', mode: 'ref2va', resolution: '480p', aspectRatio: '4:5', promptOptimization: false,
      imageAssetIds: images, videoAssetIds: videos, audioAssetIds: audios, projectId,
    })

    expect(assets.readOwned.mock.calls).toEqual([
      [7, images[0], 'image', projectId],
      [7, images[1], 'image', projectId],
      [7, audios[0], 'audio', projectId],
    ])
    const postInit = vi.mocked(fetchImpl).mock.calls[0][1]
    expect(postInit?.body).toBeInstanceOf(FormData)
    expect(postInit?.headers).not.toHaveProperty('Content-Type')
    const form = postInit?.body as FormData
    expect(form.get('mode')).toBe('ref2va')
    expect(form.get('resolution')).toBe('480p')
    expect(form.get('seconds')).toBe('10')
    expect(form.get('prompt_optimization')).toBe('false')
    expect(form.getAll('images')).toHaveLength(2)
    expect(form.getAll('videos')).toHaveLength(0)
    expect(form.getAll('audios')).toHaveLength(1)
    expect(form.getAll('images').every((entry) => entry instanceof File && entry.type === 'image/png')).toBe(true)
  })

  // 0.2.27 复查 C4-18：参考素材要先传上去，那段时间不算进等回话的 60 秒。
  it('allows the time to send a body at 1 Mbps, and nothing extra for a text-only one', () => {
    expect(videoUploadAllowanceMs(0)).toBe(0)
    expect(videoUploadAllowanceMs(300)).toBe(3)
    expect(videoUploadAllowanceMs(128 * 1024)).toBe(1_000)
    // 50 MB of reference media on a 5 Mbps line takes about 80 s; the allowance covers lines five times slower.
    expect(videoUploadAllowanceMs(50 * 1024 * 1024)).toBe(400_000)
    expect(videoUploadAllowanceMs(Number.NaN)).toBe(0)
  })

  it('waits out the upload of reference media before the request timeout applies', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') {
        // Sending 256 KiB takes 150 ms here: well past the 40 ms request timeout, well within its allowance.
        await Promise.race([delay(150), untilAborted(init.signal)])
        return jsonResponse({ id: 'task_slow_upload', status: 'queued' })
      }
      return String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'task_slow_upload', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, assets, tasks } = setup(fetchImpl, { requestTimeoutMs: 40 })
    vi.mocked(assets.readOwned).mockResolvedValue({
      asset: { mimeType: 'audio/mpeg', fileName: 'reference.mp3' }, bytes: Buffer.alloc(256 * 1024, 1),
    })

    await expect(service.generate(41, {
      requestId: 'minimax-slow-upload', group: '生图分组', model: 'minimax-h3-fast', prompt: '跟着音乐跳舞',
      seconds: '6', mode: 'ref2va', resolution: '720p', audioAssetIds: ['m'.repeat(43)],
    })).resolves.toMatchObject({ taskId: 'task_slow_upload' })
    expect(tasks.commitReservation).toHaveBeenCalledOnce()
    // The polls after it get the plain timeout again.
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('still gives up, with the may-be-paid warning, once a submission outlasts its allowance', async () => {
    const cases: Array<{ label: string; input: Partial<AiVideoGenerationInput>; atLeastMs: number; underMs: number }> = [
      // Text only: the plain 40 ms.
      { label: 'text', input: { model: 'minimax-h3-base', mode: 't2va' }, atLeastMs: 30, underMs: 1_000 },
      // 32 KiB of reference media: 250 ms more.
      { label: 'media', input: { model: 'minimax-h3-fast', mode: 'ref2va', audioAssetIds: ['m'.repeat(43)] }, atLeastMs: 250, underMs: 2_000 },
    ]
    for (const { label, input, atLeastMs, underMs } of cases) {
      const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => untilAborted(init?.signal)) as unknown as typeof fetch
      const { service, assets, tasks } = setup(fetchImpl, { requestTimeoutMs: 40 })
      vi.mocked(assets.readOwned).mockResolvedValue({
        asset: { mimeType: 'audio/mpeg', fileName: 'reference.mp3' }, bytes: Buffer.alloc(32 * 1024, 1),
      })
      const startedAt = Date.now()
      await expect(service.generate(41, {
        requestId: `stalled-${label}`, group: '生图分组', model: 'minimax-h3-base', prompt: '跟着音乐跳舞', seconds: '6', resolution: '720p', ...input,
      })).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
      const elapsed = Date.now() - startedAt
      expect(elapsed).toBeGreaterThanOrEqual(atLeastMs)
      expect(elapsed).toBeLessThan(underMs)
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(tasks.commitReservation).not.toHaveBeenCalled()
    }
  })

  it('rejects MiniMax per-file and aggregate media limits before paid dispatch', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const oversizedImage = Buffer.allocUnsafe(20 * 1024 * 1024 + 1)
    const { service, assets, tasks } = setup(fetchImpl)
    assets.readOwned.mockResolvedValueOnce({
      asset: { mimeType: 'image/png', fileName: 'oversized.png' }, bytes: oversizedImage,
    })
    await expect(service.generate(41, {
      requestId: 'minimax-image-too-large', group: '生图分组', model: 'minimax-h3-mini', prompt: '参考图',
      seconds: '5', mode: 'i2va', imageAssetIds: ['i'.repeat(43)],
    })).rejects.toThrow('单个参考图片超过接口大小限制')

    const sharedAudio = Buffer.allocUnsafe(40 * 1024 * 1024)
    assets.readOwned.mockImplementation(async (_userId, _assetId, kind) => ({
      asset: {
        mimeType: kind === 'image' ? 'image/png' : 'audio/mpeg',
        fileName: kind === 'image' ? 'reference.png' : 'reference.mp3',
      },
      bytes: kind === 'image' ? Buffer.from([1]) : sharedAudio,
    }))
    await expect(service.generate(41, {
      requestId: 'minimax-total-too-large', group: '生图分组', model: 'minimax-h3-base', prompt: '多素材',
      seconds: '5', mode: 'ref2va', imageAssetIds: ['i'.repeat(43)],
      audioAssetIds: ['a'.repeat(43), 'b'.repeat(43), 'c'.repeat(43)],
    })).rejects.toThrow('合计超过 120 MiB')

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.reserve).not.toHaveBeenCalled()
  })

  it('projects MiniMax determinate, indeterminate, and delayed progress', async () => {
    let poll = 0
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'task_minimax_progress', status: 'queued' })
      if (String(input).endsWith('/content')) return mp4Response()
      poll += 1
      if (poll === 1) return jsonResponse({
        id: 'task_minimax_progress', status: 'in_progress', progress: 42,
        progress_detail: { mode: 'determinate', health: 'normal' },
      })
      if (poll === 2) return jsonResponse({
        id: 'task_minimax_progress', status: 'in_progress', progress: 42,
        progress_detail: { mode: 'indeterminate', health: 'delayed' },
      })
      return jsonResponse({
        id: 'task_minimax_progress', status: 'completed', progress: 100,
        progress_detail: { mode: 'determinate', health: 'normal' },
      })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    const updates: Array<{ value?: number; mode?: string; health?: string }> = []

    await service.generate(41, {
      requestId: 'minimax-progress', group: '生图分组', model: 'minimax-h3-mini', prompt: '海浪',
      seconds: '5', mode: 't2va',
    }, { onStage: vi.fn(), onProgress: (update) => { updates.push(update) } })

    expect(updates).toEqual([
      { value: 42, mode: 'determinate', health: 'normal' },
      { value: 42, mode: 'indeterminate', health: 'delayed' },
      { value: 100, mode: 'determinate', health: 'normal' },
    ])
  })

  it('removes a MiniMax recovery task when the server reports cancelled', async () => {
    const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'task_minimax_cancelled', status: 'queued' })
        : jsonResponse({ id: 'task_minimax_cancelled', status: 'cancelled' })
    )) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'minimax-cancelled', group: '生图分组', model: 'minimax-h3-base', prompt: '海浪',
      seconds: '5', mode: 't2va',
    })).rejects.toThrow('视频任务已取消')
    expect(tasks.remove).toHaveBeenCalledWith(7, 'task_minimax_cancelled')
  })

  it('stops only the local wait for a MiniMax video because the relay has no cancel endpoint', async () => {
    const fetchImpl = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/v1/videos')) {
        return Promise.resolve(jsonResponse({ id: 'task_minimax_local_stop', status: 'queued' }))
      }
      if (url.endsWith('/cancel')) {
        return Promise.resolve(jsonResponse({ error: { message: 'Invalid URL (POST /v1/videos/task_minimax_local_stop/cancel)' } }, 404))
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    const pending = service.generate(41, {
      requestId: 'minimax-local-stop', group: '生图分组', model: 'minimax-h3-fast', prompt: '海浪',
      seconds: '5', mode: 't2va',
    })
    await vi.waitFor(() => expect(tasks.upsert).toHaveBeenCalled())

    expect(service.cancel(41, 'minimax-local-stop')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
    await service.whenIdle()
    expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input).endsWith('/cancel'))).toBe(false)
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  it.each([
    [413, {}, '超过接口大小限制'],
    [422, { error: { message: 'ref2va requires media' } }, 'ref2va requires media'],
    [429, {}, '等待 12 秒'],
  ])('maps MiniMax HTTP %i without replaying the paid request', async (status, payload, message) => {
    const fetchImpl = vi.fn(async () => jsonResponse(payload, status, status === 429 ? { 'Retry-After': '12' } : {})) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: `minimax-http-${status}`, group: '生图分组', model: 'minimax-h3-mini', prompt: '海浪',
      seconds: '5', mode: 't2va',
    })).rejects.toThrow(message)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(tasks.upsert).not.toHaveBeenCalled()
    expect(tasks.releaseReservation).toHaveBeenCalledOnce()
  })

  it('never automatically replays an ambiguous paid POST', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    await expect(service.generate(41, {
      requestId: 'request-ambiguous', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('结果不明确')
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(tasks.upsert).not.toHaveBeenCalled()
    expect(tasks.releaseReservation).toHaveBeenCalledOnce()
  })

  it.each([
    { error: { message: 'Invalid URL (POST /v1/video_generation)' } },
    { message: JSON.stringify({ error: { message: 'Invalid URL (POST [本地路径]' } }) },
  ])('reports a MiniMax channel protocol mismatch without exposing the raw error payload', async (payload) => {
    const fetchImpl = vi.fn(async () => jsonResponse(payload, 404)) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'minimax-channel-mismatch', group: '视频分组', model: 'minimax-h3-mini', prompt: '海浪',
      seconds: '5', mode: 't2va',
    })).rejects.toThrow('请管理员改为 Sora/OpenAI Video 透传后重试；本次未创建任务')
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(tasks.upsert).not.toHaveBeenCalled()
    expect(tasks.releaseReservation).toHaveBeenCalledOnce()
  })

  it.each([
    ['HTTP 503', () => jsonResponse({ error: { message: 'upstream unavailable' } }, 503)],
    ['invalid success JSON', () => new Response('{bad', { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['success without a task id', () => jsonResponse({ status: 'queued' })],
  ])('treats %s after paid dispatch as ambiguous', async (_label, responseFactory) => {
    const fetchImpl = vi.fn(async () => responseFactory()) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: `ambiguous-${_label}`, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('结果不明确')
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(tasks.upsert).not.toHaveBeenCalled()
  })

  // #1489 N2：提交没收到答复的那一单，重开的视频剪辑页问起来要听到「结果不明」，不能是「没发过」。
  it('remembers a paid POST that lost its reply, across a restart, until a resubmission gets a task id', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-unconfirmed-'))
    try {
      const tasks = new AiVideoTaskStore({ rootDirectory: root })
      const dropped = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
      const first = setup(dropped, { tasks })
      const input = {
        requestId: 'shot-unclear', group: '生图分组', model: 'minimax-h3-base', prompt: '海浪', seconds: '6', mode: 't2va' as const,
      }
      await expect(first.service.generate(41, input)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)

      const reopened = new AiVideoTaskStore({ rootDirectory: root })
      const quiet = vi.fn() as unknown as typeof fetch
      const next = setup(quiet, { tasks: reopened })
      await expect(next.service.resumeRequest(52, 7, 'shot-unclear')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
      await expect(next.service.resumeRequest(52, 7, 'never-sent')).resolves.toBeNull()
      expect(quiet).not.toHaveBeenCalled()
      expect(next.credentials.resolveCredential).not.toHaveBeenCalled()

      // The page resubmits under the same id, so MiniMax can tell it is the same clip.
      const accepted = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
        init?.method === 'POST'
          ? jsonResponse({ id: 'task_unclear', status: 'queued' })
          : String(input).endsWith('/content')
            ? mp4Response()
            : jsonResponse({ id: 'task_unclear', status: 'completed' })
      )) as unknown as typeof fetch
      const retry = setup(accepted, { tasks: reopened })
      await expect(retry.service.generate(52, input)).resolves.toMatchObject({ taskId: 'task_unclear' })
      for (const [, init] of [...vi.mocked(dropped).mock.calls, ...vi.mocked(accepted).mock.calls.filter(([, init]) => init?.method === 'POST')]) {
        expect((init as RequestInit | undefined)?.headers).toMatchObject({ 'Idempotency-Key': 'shot-unclear' })
      }
      await expect(reopened.findUnconfirmed(7, 'shot-unclear')).resolves.toBeNull()
      await expect(retry.service.resumeRequest(53, 7, 'shot-unclear')).resolves.toMatchObject({ assetId: 'a'.repeat(43) })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  // 深查 W-1：两条线路都没走通、这一单根本没出这台电脑时，以前也说「结果不明确」，还留下那条记录，
  // 这一镜一直挂着「结果不明」、重开以后还这么说。
  // Electron's net.fetch rejects with a bare Error carrying only the net:: text (no code, no cause).
  it.each([
    ['the name does not resolve', 'net::ERR_NAME_NOT_RESOLVED', networkFailureMessages.dns],
    ['a company proxy refuses the tunnel', 'net::ERR_TUNNEL_CONNECTION_FAILED', networkFailureMessages.proxy],
  ])('names the network cause and forgets the request when %s before the POST left', async (label, failure, expected) => {
    const fetchImpl = vi.fn(async () => { throw new Error(failure) }) as unknown as typeof fetch
    const settled = vi.fn()
    const { service, tasks } = setup(fetchImpl, { onRequestStarted: () => settled })
    const requestId = `unsent-${label}`.replace(/\s+/g, '-')
    const result = service.generate(41, { requestId, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' })
    await expect(result).rejects.toThrow(expected)
    await expect(result).rejects.not.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(tasks.markUnconfirmed).toHaveBeenCalledWith(7, requestId)
    expect(tasks.clearUnconfirmed).toHaveBeenCalledWith(7, requestId)
    await expect(service.resumeRequest(41, 7, requestId)).resolves.toBeNull()
    // Nothing reached the server, so there is no usage to refresh.
    expect(settled).not.toHaveBeenCalled()
  })

  it.each([false, true])('clears a new video hold on proxy authentication before reading a broken 407 body (strict=%s)', async (strict) => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('net::ERR_TUNNEL_CONNECTION_FAILED')) } })
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 407 }))
    const { service, tasks } = setup(send, strict ? { afterTakeover: true } : {})
    const input = { requestId: 'proxy-video', expectedUserId: 7, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    const dispatched: boolean[] = []
    const result = service.generate(41, input, { onStage: () => undefined, onRelayDispatch: (sent) => { dispatched.push(sent) } })
    await expect(result).rejects.toThrow(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    await expect(result).rejects.not.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(dispatched).toEqual([true, false])
    expect(tasks.clearUnconfirmed).toHaveBeenCalledWith(7, input.requestId)
    await expect(service.resumeRequest(41, 7, input.requestId)).resolves.toBeNull()
    expect(send).toHaveBeenCalledOnce()
  })

  it.each([
    ['a login page', () => new Response('<!DOCTYPE html><title>private</title>')],
    ['a forbidden page', () => new Response('private', { status: 403, headers: { 'content-type': 'text/html' } })],
    ['a redirect', () => new Response(null, { status: 302 })],
    ['a redirect blocked by Electron', () => { throw new Error('Attempted to redirect, but redirect policy was \'error\'') }],
    ['a proxy error without a response', () => { throw new Error('net::ERR_PROXY_AUTH_REQUESTED') }],
  ] as const)('keeps the video hold and charge warning when network authentication returns %s', async (_label, answer) => {
    const send = vi.fn<typeof fetch>(async () => answer())
    const { service, tasks } = setup(send)
    const input = { requestId: 'intercepted-video', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    const result = service.generate(41, input)
    await expect(result).rejects.toThrow(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    await expect(result).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    const error = await result.catch((failure: Error) => failure)
    expect(error instanceof Error && isAiVideoUnconfirmedSubmission(error.message)).toBe(true)
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(service.resumeRequest(41, 7, input.requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][1]?.redirect).toBe('error')
  })

  it('keeps an earlier video hold if a later attempt receives 407', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<html>maintenance</html>', { status: 503, headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(null, { status: 407 }))
    const { service, tasks } = setup(send)
    const input = { requestId: 'earlier-video', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    await expect(service.generate(41, input)).rejects.toThrow(/^视频提交结果不明确/)
    await expect(service.generate(41, input)).rejects.toThrow('网络设置')
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(service.resumeRequest(41, 7, input.requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('reports offline and clears only the unsent video hold when starting without a network', async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'))
    const routed = createRelayLineFetch({
      route: () => ({ line: 'primary', automatic: false }), reportFailure: vi.fn(), subscribe: vi.fn(),
    }, send, { isOnline: () => false })
    const { service, tasks } = setup(routed)
    const input = { requestId: 'offline-video', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    await expect(service.generate(41, input)).rejects.toThrow(networkFailureMessages.offline)
    expect(send).not.toHaveBeenCalled()
    expect(tasks.clearUnconfirmed).toHaveBeenCalledWith(7, input.requestId)
    await expect(service.resumeRequest(41, 7, input.requestId)).resolves.toBeNull()
  })

  it('keeps an earlier unclear attempt on record when its resubmission never leaves', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    const input = { requestId: 'shot-unclear-then-offline', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    await expect(service.generate(41, input)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)

    vi.mocked(fetchImpl).mockImplementationOnce(async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED') })
    await expect(service.generate(41, input)).rejects.toThrow(networkFailureMessages.dns)
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(service.resumeRequest(41, 7, input.requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
  })

  it.each([
    ['the connection is reset after it was made', 'net::ERR_CONNECTION_RESET'],
    ['the TLS handshake is cut mid-way', 'net::ERR_SSL_PROTOCOL_ERROR'],
    ['the request times out', 'net::ERR_TIMED_OUT'],
    ['the network disconnects while waiting for a reply', 'net::ERR_INTERNET_DISCONNECTED'],
  ])('still reports an unclear submission when %s, because the POST may have been charged', async (label, failure) => {
    const fetchImpl = vi.fn(async () => { throw new Error(failure) }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    const requestId = `maybe-sent-${label}`.replace(/\s+/g, '-')
    await expect(service.generate(41, { requestId, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }))
      .rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(tasks.markUnconfirmed).toHaveBeenCalledWith(7, requestId)
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(service.resumeRequest(41, 7, requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('writes the unclear-request record to disk before the paid POST leaves', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-unconfirmed-'))
    try {
      const tasks = new AiVideoTaskStore({ rootDirectory: root })
      let seenOnDisk: unknown
      // 直接等假 fetch 读完盘本身，不用 vi.waitFor 的 1 秒轮询：发请求前要先把这条记录原子写进盘，
      // Windows CI 上一次就要几百毫秒（同一个文件 #1536 的 vitest-2 撞过 1 秒）。
      let sent!: () => void
      const posted = new Promise<void>((resolve) => { sent = resolve })
      const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
        // A fresh store reads only the file, as the next launch would after the app was killed here.
        seenOnDisk = await new AiVideoTaskStore({ rootDirectory: root }).findUnconfirmed(7, 'shot-killed')
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
          sent()
        })
      }) as unknown as typeof fetch
      const { service } = setup(fetchImpl, { tasks })
      const pending = service.generate(41, {
        requestId: 'shot-killed', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      })
      await posted
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(seenOnDisk).toMatchObject({ requestId: 'shot-killed' })
      // 「停止」 mid-submit leaves the same answer behind.
      expect(service.cancel(41, 'shot-killed', 7)).toEqual({ canceled: true, mayStillComplete: true })
      await expect(pending).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
      await expect(service.resumeRequest(41, 7, 'shot-killed')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([400, 402, 403, 429].flatMap((status) => [
    { status, body: null, length: undefined },
    { status, body: '', length: '' },
    { status, body: '', length: '0' },
    { status, body: '{}', length: '2' },
  ]))('keeps post-takeover HTTP $status unconfirmed with body $body and Content-Length $length', async ({ status, body, length }) => {
    const headers = length === undefined ? undefined : { 'Content-Length': length }
    const fetchImpl = vi.fn(async () => new Response(body, { status, headers }))
    const { service, tasks } = setup(fetchImpl, { afterTakeover: true })
    const requestId = 'shot-empty-response'
    await expect(service.generate(41, {
      requestId, expectedUserId: 7, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(tasks.findUnconfirmed(7, requestId)).resolves.toMatchObject({ requestId })
    await expect(service.resumeRequest(52, 7, requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('allows a confirmed post-takeover refusal to be retried but keeps an empty retry response unconfirmed across restart', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xingmang-video-refusal-'))
    try {
      const tasks = new AiVideoTaskStore({ rootDirectory: root, strict: true })
      const fetchImpl = vi.fn(async () => new Response(null, { status: 429 }))
        .mockResolvedValueOnce(jsonResponse({ error: 'rejected' }, 429))
      const { service } = setup(fetchImpl, { tasks, afterTakeover: true })
      const requestId = 'shot-refused-then-unclear'
      const input = { requestId, expectedUserId: 7, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }

      await expect(service.generate(41, input)).rejects.toThrow('视频并发已满或资源正在冷却')
      expect(fetchImpl).toHaveBeenCalledOnce()
      await expect(tasks.isNotSubmitted(7, requestId)).resolves.toBe(true)
      await expect(service.resumeRequest(41, 7, requestId)).resolves.toBeNull()
      await expect(service.generate(41, input)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)

      const reopened = new AiVideoTaskStore({ rootDirectory: root, strict: true })
      await expect(reopened.isNotSubmitted(7, requestId)).resolves.toBe(false)
      await expect(reopened.findUnconfirmed(7, requestId)).resolves.toMatchObject({ requestId })
      const next = setup(fetchImpl, { tasks: reopened, afterTakeover: true })
      await expect(next.service.resumeRequest(52, 7, requestId)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([null, '{}'])('preserves classic refusal handling for HTTP 400 with body %j', async (body) => {
    const { service } = setup(async () => new Response(body, { status: 400 }))
    const requestId = 'classic-refusal'
    await expect(service.generate(41, {
      requestId, group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('视频请求失败，服务返回 400')
    await expect(service.resumeRequest(41, 7, requestId)).resolves.toBeNull()
  })

  it('forgets the request when the server turns it down or the stop comes before it is sent', async () => {
    const refused = vi.fn(async () => jsonResponse({ error: { message: 'prompt rejected by moderation' } }, 400)) as unknown as typeof fetch
    const turnedDown = setup(refused)
    await expect(turnedDown.service.generate(41, {
      requestId: 'shot-refused', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow()
    expect(turnedDown.tasks.markUnconfirmed).toHaveBeenCalledWith(7, 'shot-refused')
    await expect(turnedDown.service.resumeRequest(41, 7, 'shot-refused')).resolves.toBeNull()

    const neverSent = vi.fn() as unknown as typeof fetch
    const stopped = setup(neverSent)
    vi.mocked(stopped.tasks.markUnconfirmed).mockImplementationOnce(async () => {
      expect(stopped.service.cancel(41, 'shot-stopped-early')).toEqual({ canceled: true, mayStillComplete: false })
      return false
    })
    await expect(stopped.service.generate(41, {
      requestId: 'shot-stopped-early', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('已取消视频请求')
    expect(neverSent).not.toHaveBeenCalled()
    expect(stopped.tasks.clearUnconfirmed).toHaveBeenCalledWith(7, 'shot-stopped-early')
    await expect(stopped.service.resumeRequest(41, 7, 'shot-stopped-early')).resolves.toBeNull()
  })

  it('keeps an earlier unclear attempt on record when its resubmission is stopped early or turned down', async () => {
    const dropped = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
    const { service, tasks } = setup(dropped)
    const input = { requestId: 'shot-retried', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    await expect(service.generate(41, input)).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)

    vi.mocked(tasks.markUnconfirmed).mockImplementationOnce(async () => {
      expect(service.cancel(41, 'shot-retried')).toEqual({ canceled: true, mayStillComplete: false })
      return true
    })
    await expect(service.generate(41, input)).rejects.toThrow('已取消视频请求')
    expect(dropped).toHaveBeenCalledOnce()
    await expect(service.resumeRequest(41, 7, 'shot-retried')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)

    vi.mocked(dropped).mockImplementationOnce(async () => jsonResponse({ error: { message: 'prompt rejected by moderation' } }, 400))
    await expect(service.generate(41, input)).rejects.toThrow()
    expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
    await expect(service.resumeRequest(41, 7, 'shot-retried')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
  })

  it('still sends the paid request when the unclear-request record cannot be written', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'task_unrecorded', status: 'queued' })
        : String(input).endsWith('/content')
          ? mp4Response()
          : jsonResponse({ id: 'task_unrecorded', status: 'completed' })
    )) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.markUnconfirmed).mockRejectedValueOnce(new Error('AI 视频任务记录超过安全上限'))
    const onSubmissionUnrecorded = vi.fn()
    await expect(service.generate(41, {
      requestId: 'shot-unrecorded', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded })).resolves.toMatchObject({ taskId: 'task_unrecorded' })
    expect(onSubmissionUnrecorded).toHaveBeenCalledOnce()
    // The task id came back, so there was nothing unclear to write down again.
    expect(tasks.markUnconfirmed).toHaveBeenCalledOnce()
  })

  // 总单 #42（11-18 复核 N2）：交出去前那条「结果不明」写不进去时，重开以后不能当这一单没发过。
  it('asks the page to keep the record before the POST leaves when the store cannot, and writes it once the outcome is unclear', async () => {
    const order: string[] = []
    const fetchImpl = vi.fn(async () => {
      order.push('post')
      return jsonResponse({ error: { message: 'upstream exploded' } }, 502)
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.markUnconfirmed).mockRejectedValueOnce(new Error('EPERM: operation not permitted, rename'))
    const onSubmissionUnrecorded = vi.fn(() => { order.push('unrecorded') })
    await expect(service.generate(41, {
      requestId: 'shot-locked', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded })).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(order).toEqual(['unrecorded', 'post'])
    // The file was only locked for a moment: the second try lands, and the next launch can answer for itself.
    expect(tasks.markUnconfirmed).toHaveBeenCalledTimes(2)
    await expect(service.resumeRequest(41, 7, 'shot-locked')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
  })

  it('leaves the answer to the page when the record still cannot be written after an unclear outcome', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.markUnconfirmed).mockRejectedValue(new Error('ENOSPC: no space left on device'))
    const onSubmissionUnrecorded = vi.fn()
    await expect(service.generate(41, {
      requestId: 'shot-disk-full', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded })).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(onSubmissionUnrecorded).toHaveBeenCalledOnce()
    expect(tasks.markUnconfirmed).toHaveBeenCalledTimes(2)
    // Nothing on this side to go on: the page holds the only copy, which is why it was told before the POST.
    await expect(service.resumeRequest(41, 7, 'shot-disk-full')).resolves.toBeNull()
  })

  it('says nothing to the page when the record is written, or when the request is stopped before it leaves', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'upstream exploded' } }, 502)) as unknown as typeof fetch
    const written = setup(fetchImpl)
    const told = vi.fn()
    await expect(written.service.generate(41, {
      requestId: 'shot-written', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded: told })).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    expect(told).not.toHaveBeenCalled()
    expect(written.tasks.markUnconfirmed).toHaveBeenCalledOnce()

    const neverSent = vi.fn() as unknown as typeof fetch
    const stopped = setup(neverSent)
    vi.mocked(stopped.tasks.markUnconfirmed).mockImplementationOnce(async () => {
      expect(stopped.service.cancel(41, 'shot-stopped-unrecorded')).toEqual({ canceled: true, mayStillComplete: false })
      throw new Error('ENOSPC: no space left on device')
    })
    await expect(stopped.service.generate(41, {
      requestId: 'shot-stopped-unrecorded', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded: told })).rejects.toThrow('已取消视频请求')
    expect(neverSent).not.toHaveBeenCalled()
    expect(told).not.toHaveBeenCalled()
  })

  it('still sends the paid request when the page cannot be told the record is missing', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'task_untold', status: 'queued' })
        : String(input).endsWith('/content')
          ? mp4Response()
          : jsonResponse({ id: 'task_untold', status: 'completed' })
    )) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.markUnconfirmed).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'))
    await expect(service.generate(41, {
      requestId: 'shot-untold', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: vi.fn(), onSubmissionUnrecorded: () => { throw new Error('window gone') } })).resolves.toMatchObject({ taskId: 'task_untold' })
  })

  it('rejects a video model missing from the selected group before paid dispatch', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'must-not-run' })) as unknown as typeof fetch
    const { service, credentials, tasks } = setup(fetchImpl)
    credentials.resolveCredential.mockResolvedValue({
      userId: 7, group: '生图分组', models: ['gpt-image-2'], keyCreated: false,
      apiKey: 'sk-secret-never-return', keyId: 1, keyName: 'video',
    })

    await expect(service.generate(41, {
      requestId: 'video-unavailable', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('当前分组「生图分组」不提供模型')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.upsert).not.toHaveBeenCalled()
  })

  it('asks for a balance refresh once each paid wait ends, but not for a request that never reached the server', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_earlier', group: '生图分组', model: 'grok-imagine-video',
      requestId: 'earlier-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    let pollsHang = false
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_paid', status: 'queued' })
      if (url.endsWith('/content')) return mp4Response()
      if (pollsHang) return new Promise<Response>(() => undefined)
      return jsonResponse({ id: url.includes('video_earlier') ? 'video_earlier' : 'video_paid', status: 'completed' })
    }) as unknown as typeof fetch
    const finished = vi.fn()
    const started = vi.fn(() => finished)
    const { service, credentials } = setup(fetchImpl, { pending: [stored], onRequestStarted: started })
    const request = { group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }

    await expect(service.generate(41, { ...request, requestId: 'paid' })).resolves.toMatchObject({ taskId: 'video_paid' })
    expect(finished).toHaveBeenCalledOnce()

    credentials.resolveCredential.mockResolvedValueOnce({
      userId: 7, group: '生图分组', models: ['gpt-image-2'], keyCreated: false,
      apiKey: 'sk-secret-never-return', keyId: 1, keyName: 'video',
    })
    await expect(service.generate(41, { ...request, requestId: 'never-sent' })).rejects.toThrow('不提供模型')
    expect(finished).toHaveBeenCalledOnce()

    // The page picking an earlier paid request back up ends a paid wait too.
    await expect(service.resumeRequest(41, 7, 'earlier-request')).resolves.toMatchObject({ taskId: 'video_earlier' })
    expect(finished).toHaveBeenCalledTimes(2)

    // 「停止」 ends the wait on a request the server already took, and the money is already gone.
    pollsHang = true
    const stopped = service.generate(41, { ...request, requestId: 'stopped' })
    await vi.waitFor(() => expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2))
    expect(service.cancel(41, 'stopped')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(stopped).rejects.toThrow('服务端可能仍在生成视频')
    expect(finished).toHaveBeenCalledTimes(3)
    expect(started).toHaveBeenCalledTimes(4)
  })

  it('stops before paid dispatch when the save location cannot be written', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'must-not-run' })) as unknown as typeof fetch
    const { service, assets, tasks } = setup(fetchImpl)
    assets.assertWritable.mockRejectedValueOnce(new Error('保存位置无法写入，本次未扣费。请新建一个项目、换个文件夹再试。'))

    await expect(service.generate(41, {
      requestId: 'video-unwritable', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      projectId: '11111111-1111-4111-8111-111111111111',
    })).rejects.toThrow('保存位置无法写入，本次未扣费')
    expect(assets.assertWritable).toHaveBeenCalledWith(7, '11111111-1111-4111-8111-111111111111')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.upsert).not.toHaveBeenCalled()
  })

  it('says a paid clip that a full disk could not hold is charged and comes back on the next launch (D38)', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_full', status: 'queued' })
      if (String(input).endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_full', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)
    const diskFull = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    assets.storeMp4.mockRejectedValueOnce(new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服', { cause: diskFull }))

    const error = await service.generate(41, {
      requestId: 'video-disk-full', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }).then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe(aiVideoDiskFullMessage)
    expect((error as Error).message).toBe('视频已生成并已扣费，但本机磁盘剩余空间不足，无法保存。请勿重新生成，释放部分空间后重新打开星芒，将自动取回。')
    // The task stays on record, so the next launch fetches the clip again instead of anyone paying twice.
    expect(tasks.finish).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
    const [stored] = vi.mocked(tasks.upsert).mock.calls.map(([task]) => task)
    expect(stored).toMatchObject({ taskId: 'video_full', requestId: 'video-disk-full' })

    const relaunched = setup(fetchImpl, { pending: [stored] })
    await expect(relaunched.service.resumeUser(7)).resolves.toEqual([expect.objectContaining({ taskId: 'video_full' })])
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('keeps the store wording when a paid clip fails to save for a reason other than a full disk', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_locked', status: 'queued' })
      if (String(input).endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_locked', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const denied = Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' })
    assets.storeMp4.mockRejectedValueOnce(new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服', { cause: denied }))

    await expect(service.generate(41, {
      requestId: 'video-locked', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow(/^作品未能存入保存位置，请稍后重试；如持续失败，请联系客服$/)
  })

  it('reserves recovery capacity before dispatching a paid video request', async () => {
    const pending = Array.from({ length: 200 }, (_, index): StoredAiVideoTask => ({
      version: AI_VIDEO_TASK_VERSION,
      userId: 7,
      taskId: `video_pending_${index}`,
      group: 'grok',
      model: 'grok-imagine-video',
      requestId: `pending-${index}`,
      createdAt: '2026-08-14T00:00:00.000Z',
    }))
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending })

    await expect(service.generate(41, {
      requestId: 'capacity-full', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('200 条上限')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.upsert).not.toHaveBeenCalled()
  })

  it('lets the canvas stop a request that is still preparing before the account is known', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl)
    let releaseCredential: () => void = () => undefined
    const credentialGate = new Promise<void>((resolve) => { releaseCredential = resolve })
    const resolveCredential = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementationOnce(async (group: string) => {
      await credentialGate
      return resolveCredential(group)
    })
    const pending = service.generate(41, {
      requestId: 'canvas-preparing', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5', expectedUserId: 7,
    })
    await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledOnce())

    expect(service.cancel(41, 'canvas-preparing', 8)).toEqual({ canceled: false, mayStillComplete: false })
    expect(service.cancel(41, 'canvas-preparing', 7)).toEqual({ canceled: true, mayStillComplete: false })
    releaseCredential()

    await expect(pending).rejects.toThrow('已取消视频请求')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'reject'])('cancels video only for the submitting account before credentials %s', async (outcome) => {
    const fetchImpl = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_other', status: 'queued' })
      if (String(url).endsWith('/content')) return mp4Response()
      return jsonResponse({ id: 'video_other', status: 'completed' })
    })
    const { service, credentials, tasks, assets } = setup(fetchImpl, { finishDispatchedAfterStop: true })
    let releaseCredential!: () => void
    const gate = new Promise<void>((resolve) => { releaseCredential = resolve })
    const resolveCredential = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementationOnce(async (group) => {
      await gate
      if (outcome === 'reject') throw new Error('凭据准备失败')
      return { ...await resolveCredential(group), userId: 8 }
    })
    const input = { group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    const pending = service.generate(41, {
      ...input, requestId: 'preparing', expectedUserId: 8, projectId: 'project-8', imageAssetId: 'a'.repeat(43),
    })
    const other = service.generate(41, { ...input, requestId: 'other', expectedUserId: 7 })
    expect(credentials.resolveCredential).toHaveBeenCalledTimes(2)

    expect(service.cancelUser(9)).toBe(0)
    const canceled = service.cancelUser(8)
    releaseCredential()
    const outcomes = await Promise.allSettled([pending, other])
    expect(canceled).toBe(1)
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: new Error('已取消视频请求') },
      { status: 'fulfilled', value: { taskId: 'video_other' } },
    ])
    await service.whenIdle()
    expect(assets.prepareProject).toHaveBeenCalledExactlyOnceWith(7, undefined)
    expect(assets.assertWritable).toHaveBeenCalledExactlyOnceWith(7, undefined)
    expect(assets.readImageDataUri).not.toHaveBeenCalled()
    expect(tasks.reserve).toHaveBeenCalledTimes(1)
    expect(tasks.markUnconfirmed).toHaveBeenCalledWith(7, 'other')
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('requires a known owner for account-scoped stops but still lets the sender stop an unbound video', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'must-not-run' }))
    const { service } = setup(fetchImpl)
    const pending = service.generate(41, {
      requestId: 'unbound', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    expect(service.cancelUser(7)).toBe(0)
    const scoped = service.cancel(41, 'unbound', 7)
    const bySender = service.cancel(41, 'unbound')
    await expect(pending).rejects.toThrow('已取消视频请求')
    expect(scoped).toEqual({ canceled: false, mayStillComplete: false })
    expect(bySender).toEqual({ canceled: true, mayStillComplete: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('releases a reservation when cancellation wins before paid dispatch', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.reserve).mockImplementation(async () => {
      expect(service.cancel(41, 'cancel-before-post')).toEqual({ canceled: true, mayStillComplete: false })
      return 'reservation-before-post'
    })

    await expect(service.generate(41, {
      requestId: 'cancel-before-post', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('已取消视频请求')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.releaseReservation).toHaveBeenCalledWith(7, 'reservation-before-post')
  })

  it('allows only one paid POST when two reversed credential resolutions compete for the final slot', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-reservation-'))
    try {
      const pending = Array.from({ length: 199 }, (_, index): StoredAiVideoTask => ({
        version: AI_VIDEO_TASK_VERSION,
        userId: 7,
        taskId: `video_pending_${index}`,
        group: 'grok',
        model: 'grok-imagine-video',
        requestId: `pending-${index}`,
        createdAt: '2026-08-14T00:00:00.000Z',
      }))
      const directory = path.join(root, 'user-7')
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, 'video-tasks.json'), `${JSON.stringify({ version: 1, userId: 7, tasks: pending })}\n`, 'utf8')
      const tasks = new AiVideoTaskStore({ rootDirectory: root })
      const credential = {
        userId: 7, group: 'grok', models: ['grok-imagine-video'], keyCreated: false,
        apiKey: 'sk-secret-never-return', keyId: 1, keyName: 'video',
      }
      let resolveFirstCredential!: (value: typeof credential) => void
      let credentialCall = 0
      const credentials = {
        resolveCredential: vi.fn(async () => {
          credentialCall += 1
          if (credentialCall === 1) {
            return new Promise<typeof credential>((resolve) => { resolveFirstCredential = resolve })
          }
          return credential
        }),
      }
      // 直接等第二单的付费请求发出去本身，不用 vi.waitFor 的 1 秒轮询：发之前要先把这 199 条的记录
      // 原子写一次盘，Windows CI 上一次就要几百毫秒（同一个文件 #1536 的 vitest-2 撞过 1 秒）。
      let resolvePost!: (response: Response) => void
      let posted!: () => void
      const postSent = new Promise<void>((resolve) => { posted = resolve })
      const fetchImpl = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Promise<Response>((resolve) => {
            resolvePost = resolve
            posted()
          })
        }
        return Promise.resolve(String(input).endsWith('/content')
          ? mp4Response()
          : jsonResponse({ id: 'video_reserved', status: 'completed' }))
      }) as unknown as typeof fetch
      const assets = {
        storeMp4: vi.fn(async (_userId: number, _bytes: Buffer, metadata: { taskId: string }) => ({
          assetId: 'a'.repeat(43), localUrl: `xingmang-asset://video/${'a'.repeat(43)}`,
          mimeType: 'video/mp4' as const, fileName: 'video.mp4', taskId: metadata.taskId,
        })),
        readImageDataUri: vi.fn(async () => 'data:image/png;base64,aGVsbG8='),
      }
      const service = createAiVideoService({
        baseUrl: 'https://xm.solov.cc', credentials, tasks, assets, fetchImpl,
        pollIntervalMs: 1, maximumPollIntervalMs: 2, maximumWaitMs: 2_000, dnsLookup: publicDnsLookup,
      })

      const first = service.generate(41, {
        requestId: 'slow-credential', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      })
      const firstRejected = expect(first).rejects.toThrow('200 条上限')
      await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledOnce())
      const second = service.generate(42, {
        requestId: 'fast-credential', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      })
      await postSent
      expect(fetchImpl).toHaveBeenCalledOnce()

      resolveFirstCredential(credential)
      await firstRejected
      expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)

      resolvePost(jsonResponse({ id: 'video_reserved', status: 'queued' }))
      await expect(second).resolves.toMatchObject({ taskId: 'video_reserved' })
      expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  // 0.2.27 复查 C4-26：服务端收下了、本机任务记录写不进去，片段照样去取；只有等不下去时才要靠那条记录。
  it('goes on to fetch a paid clip when its task record cannot be written after the server took it', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_known', status: 'queued' })
      return String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_known', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)
    vi.mocked(tasks.upsert).mockRejectedValue(new Error('disk full'))

    await expect(service.generate(41, {
      requestId: 'request-persist-fail', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_known' })
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(assets.storeMp4).toHaveBeenCalledOnce()
    expect(tasks.finish).toHaveBeenCalledOnce()
    // Nothing waited on the record, so it was not written again; the slot it held is given back.
    expect(tasks.commitReservation).toHaveBeenCalledOnce()
    expect(tasks.releaseReservation).toHaveBeenCalledOnce()
  })

  it('says the record is lost only once it stops waiting and the record still cannot be written', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'video_known', status: 'queued' })) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.upsert).mockRejectedValue(new Error('disk full'))

    const error = await service.generate(41, {
      requestId: 'request-persist-lost', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }).then(() => null, (reason: unknown) => reason)

    // 「下次启动时将继续查询」兑现不了：照实说记录丢了、别再提交。
    expect((error as Error).message).toBe('视频任务已创建但本地恢复记录保存失败（任务 video_known），请勿重复提交')
    expect(isAiVideoUnconfirmedSubmission((error as Error).message)).toBe(true)
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(tasks.commitReservation).toHaveBeenCalledTimes(2)
    expect(tasks.releaseReservation).toHaveBeenCalledOnce()
  })

  it('keeps the next-launch promise when the record goes in on the second try', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'video_known', status: 'queued' })) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.upsert).mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))

    await expect(service.generate(41, {
      requestId: 'request-persist-late', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow(/下次启动时将继续查询（任务 video_known）/)
    expect(tasks.upsert).toHaveBeenCalledTimes(2)
    expect(vi.mocked(tasks.upsert).mock.calls[1][0]).toMatchObject({ taskId: 'video_known', requestId: 'request-persist-late' })
    expect(tasks.releaseReservation).not.toHaveBeenCalled()
  })

  it('says the record is lost when the person stops the wait and it still cannot be written', async () => {
    let polled!: () => void
    const polling = new Promise<void>((resolve) => { polled = resolve })
    const fetchImpl = vi.fn((_input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(jsonResponse({ id: 'video_known', status: 'queued' }))
      polled()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    vi.mocked(tasks.upsert).mockRejectedValue(new Error('disk full'))

    const generation = service.generate(41, {
      requestId: 'request-persist-stop', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    await polling
    expect(service.cancel(41, 'request-persist-stop')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(generation).rejects.toThrow('视频任务已创建但本地恢复记录保存失败（任务 video_known），请勿重复提交')
  })

  it('hands over a clip it has saved even when the task record cannot be updated afterwards', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_saved', status: 'queued' })
      return String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_saved', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)
    vi.mocked(tasks.finish).mockRejectedValue(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))

    await expect(service.generate(41, {
      requestId: 'request-finish-fail', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_saved', assetId: 'a'.repeat(43) })
    expect(assets.storeMp4).toHaveBeenCalledOnce()
  })

  it('cancels waiting without deleting an already persisted server task', async () => {
    let resolvePoll!: (response: Response) => void
    const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_waiting', status: 'queued' })
      return new Promise<Response>((resolve) => { resolvePoll = resolve })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    const pending = service.generate(41, {
      requestId: 'request-cancel', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    await vi.waitFor(() => expect(tasks.upsert).toHaveBeenCalled())
    expect(service.cancel(41, 'request-cancel')).toEqual({ canceled: true, mayStillComplete: true })
    resolvePoll(jsonResponse({ id: 'video_waiting', status: 'queued' }))
    await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  // 画布那份（C4-09「视频停止改」）：停下的只是这个窗口的等待，已经付过钱的那一单当场接着取回、存进本项目素材库。
  function stoppableClip(taskId: string) {
    // Polls hang until the stop; every poll after it finds the clip done.
    let stopped = false
    const fetchImpl = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return Promise.resolve(jsonResponse({ id: taskId, status: 'queued' }))
      if (url.endsWith('/content')) return Promise.resolve(mp4Response())
      if (stopped) return Promise.resolve(jsonResponse({ id: taskId, status: 'completed', progress: 100 }))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { stopped = true; reject(init.signal?.reason) }, { once: true })
      })
    }) as unknown as typeof fetch
    return fetchImpl
  }

  it('goes on to fetch a paid canvas clip after 「停止」 or closing the canvas, into the paying account\'s project library', async () => {
    for (const stop of ['stop', 'close'] as const) {
      const outcomes: AiVideoAfterStopOutcome[] = []
      const { service, tasks, assets } = setup(stoppableClip(`video_after_${stop}`), { finishDispatchedAfterStop: true, onFinishedAfterStop: (outcome) => { outcomes.push(outcome) } })
      const pending = service.generate(41, {
        requestId: `after-${stop}`, group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5', projectId: 'project-1',
      })
      await vi.waitFor(() => expect(tasks.upsert).toHaveBeenCalled())
      if (stop === 'stop') expect(service.cancel(41, `after-${stop}`)).toEqual({ canceled: true, mayStillComplete: true })
      else expect(service.cancelSender(41, { finishDispatched: true })).toBe(1)
      await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
      await service.whenIdle()
      expect(assets.storeMp4).toHaveBeenCalledOnce()
      expect(assets.storeMp4).toHaveBeenCalledWith(7, expect.any(Buffer), expect.objectContaining({ taskId: `video_after_${stop}`, projectId: 'project-1' }))
      expect(tasks.remove).toHaveBeenCalledWith(7, `video_after_${stop}`)
      expect(outcomes).toEqual([{ taskId: `video_after_${stop}`, assetId: 'a'.repeat(43) }])
      expect(service.hasActiveRequests()).toBe(false)
    }
  })

  it('leaves a stopped clip for the next sign-in when the account changes, the app quits, or the service is not the canvas one', async () => {
    const cases = [
      { name: 'account', finish: true, stop: (service: ReturnType<typeof setup>['service']) => service.cancelUser(7) },
      { name: 'quit', finish: true, stop: (service: ReturnType<typeof setup>['service']) => service.cancelAll() },
      { name: 'switch', finish: true, stop: (service: ReturnType<typeof setup>['service']) => service.cancelSender(41) },
      { name: 'studio', finish: false, stop: (service: ReturnType<typeof setup>['service']) => service.cancel(41, 'left-studio').canceled ? 1 : 0 },
    ]
    for (const entry of cases) {
      const onFinishedAfterStop = vi.fn()
      const { service, tasks, assets } = setup(stoppableClip(`video_left_${entry.name}`), { finishDispatchedAfterStop: entry.finish, onFinishedAfterStop })
      const pending = service.generate(41, {
        requestId: `left-${entry.name}`, group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5', expectedUserId: 7,
      })
      await vi.waitFor(() => expect(tasks.upsert).toHaveBeenCalled())
      expect(entry.stop(service)).toBe(1)
      await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
      await service.whenIdle()
      expect(assets.storeMp4, entry.name).not.toHaveBeenCalled()
      expect(tasks.remove, entry.name).not.toHaveBeenCalled()
      expect(onFinishedAfterStop, entry.name).not.toHaveBeenCalled()
    }
  })

  it('stops the wait that goes on after 「停止」 when the account then changes, and keeps the task for the next sign-in', async () => {
    const fetchImpl = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(jsonResponse({ id: 'video_then_switch', status: 'queued' }))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }) as unknown as typeof fetch
    const outcomes: AiVideoAfterStopOutcome[] = []
    const { service, tasks, assets } = setup(fetchImpl, { finishDispatchedAfterStop: true, onFinishedAfterStop: (outcome) => { outcomes.push(outcome) } })
    const pending = service.generate(41, { requestId: 'then-switch', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' })
    await vi.waitFor(() => expect(tasks.upsert).toHaveBeenCalled())
    service.cancel(41, 'then-switch')
    await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
    // The fetch after the stop is the wait that goes on.
    await vi.waitFor(() => expect(service.hasActiveRequests()).toBe(true))
    await vi.waitFor(() => expect(vi.mocked(fetchImpl).mock.calls.length).toBeGreaterThan(2))
    expect(service.cancelUser(7)).toBe(1)
    await service.whenIdle()
    expect(outcomes).toEqual([{ taskId: 'video_then_switch', error: expect.any(String) }])
    expect(assets.storeMp4).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
    expect(service.hasActiveRequests()).toBe(false)
  })

  function recoveryTasks(count: number): StoredAiVideoTask[] {
    return Array.from({ length: count }, (_, index) => ({
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: `video_restore_${index}`, group: '生图分组', model: 'grok-imagine-video',
      requestId: `request-${index}`, createdAt: '2026-08-14T00:00:00.000Z',
    }))
  }

  describe('queue ownership changes', () => {
    const input = { requestId: 'route', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    const [task] = recoveryTasks(1)

    it.each(['login', 'request', 'manual'])('does not recapture an account after the %s listing', async (entry) => {
      const route = videoRoute()
      const fetchImpl = vi.fn(async () => jsonResponse({ id: task.taskId, status: 'failed' }))
      const { service, tasks, credentials } = setup(fetchImpl, route)
      tasks.list.mockImplementationOnce(async () => {
        route.change()
        return [task]
      })
      const result = entry === 'login' ? service.resumeUser(7) : entry === 'request'
        ? service.resumeRequest(41, 7, task.requestId) : service.resumeVideoTask(41, 7, task.taskId)
      await expect(result).rejects.toThrow('视频会话已变化')
      expect(credentials.resolveCredential).not.toHaveBeenCalled()
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('keeps a task when takeover precedes the terminal poll reply', async () => {
      const route = videoRoute()
      const { service, tasks } = setup(async () => {
        route.change()
        return jsonResponse({ id: task.taskId, status: 'cancelled' })
      }, { ...route, pending: [task] })
      await expect(service.resumeVideoTask(41, 7, task.taskId)).rejects.toThrow('视频会话已变化')
      expect(tasks.remove).not.toHaveBeenCalled()
    })

    it('does not publish a downloaded clip if the account changes at the saving stage', async () => {
      const route = videoRoute()
      const { service, assets, tasks } = setup(async (url) => String(url).endsWith('/content')
        ? mp4Response() : jsonResponse({ id: task.taskId, status: 'completed' }), { ...route, pending: [task] })
      await expect(service.resumeRequest(41, 7, task.requestId, {
        onStage(stage) { if (stage === 'saving') route.change() },
      })).rejects.toThrow('视频会话已变化')
      expect(assets.storeMp4).not.toHaveBeenCalled()
      expect(tasks.finish).not.toHaveBeenCalled()
    })

    it('does not update the old task table if takeover occurs while the writer is publishing', async () => {
      const route = videoRoute()
      const { service, assets, tasks } = setup(async (url) => String(url).endsWith('/content')
        ? mp4Response() : jsonResponse({ id: task.taskId, status: 'completed' }), { ...route, pending: [task] })
      const store = assets.storeMp4.getMockImplementation()!
      assets.storeMp4.mockImplementationOnce(async (...args) => {
        const asset = await store(...args)
        route.change()
        return asset
      })
      await expect(service.resumeUser(7)).resolves.toEqual([])
      expect(assets.storeMp4).toHaveBeenCalledOnce()
      expect(tasks.finish).not.toHaveBeenCalled()
    })

    it.each([200, 400])('leaves the pre-dispatch marker intact after an obsolete POST reply (%i)', async (status) => {
      const route = videoRoute()
      const fetchImpl = vi.fn(async () => {
        route.change()
        return jsonResponse({ id: task.taskId, status: 'failed' }, status)
      })
      const { service, tasks } = setup(fetchImpl, route)
      await expect(service.generate(41, input)).rejects.toThrow('视频会话已变化')
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(tasks.commitReservation).not.toHaveBeenCalled()
      expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
      expect(tasks.releaseReservation).toHaveBeenCalledOnce()
      expect(await tasks.findUnconfirmed(7, input.requestId)).toBeTruthy()
    })

    it('does not restart a stopped wait or retry persistence under a new session for the same user', async () => {
      const route = videoRoute()
      const fetchImpl = stoppableClip(task.taskId)
      const { service, assets, tasks } = setup(fetchImpl, { ...route, finishDispatchedAfterStop: true })
      tasks.commitReservation.mockRejectedValueOnce(new Error('占用'))
      const pending = service.generate(41, input)
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
      service.cancel(41, input.requestId)
      route.change()
      await expect(pending).rejects.toThrow()
      await service.whenIdle()
      expect(tasks.commitReservation).toHaveBeenCalledOnce()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(assets.storeMp4).not.toHaveBeenCalled()
      expect(tasks.finish).not.toHaveBeenCalled()
    })

    it.each([false, true])('stops after credentials resolve when takeover changes the route (afterTakeover=%s)', async (afterTakeover) => {
      const route = videoRoute()
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const { service, credentials, assets, tasks } = setup(fetchImpl, {
        ...route,
        ...(afterTakeover ? { afterTakeover: true } : {}),
      })
      const resolveCredential = credentials.resolveCredential.getMockImplementation()!
      credentials.resolveCredential.mockImplementationOnce(async (group) => {
        route.change()
        return resolveCredential(group)
      })
      await expect(service.generate(41, { ...input, expectedUserId: 7 })).rejects.toThrow('视频会话已变化')
      expect(assets.prepareProject).not.toHaveBeenCalled()
      expect(assets.assertWritable).not.toHaveBeenCalled()
      expect(tasks.reserve).not.toHaveBeenCalled()
      expect(tasks.clearUnconfirmed).not.toHaveBeenCalled()
      expect(fetchImpl).not.toHaveBeenCalled()
      if (afterTakeover) expect(await tasks.findUnconfirmed(7, input.requestId)).toBeTruthy()
    })

    it('clears the post-takeover preflight hold when stopped for the submitting account during credential lookup', async () => {
      const route = videoRoute()
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const { service, credentials, assets, tasks } = setup(fetchImpl, { ...route, afterTakeover: true })
      let releaseCredential!: () => void
      const gate = new Promise<void>((resolve) => { releaseCredential = resolve })
      const resolveCredential = credentials.resolveCredential.getMockImplementation()!
      credentials.resolveCredential.mockImplementationOnce(async (group) => {
        await gate
        return resolveCredential(group)
      })
      const pending = service.generate(41, { ...input, expectedUserId: 7 })
      await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledOnce())
      expect(await tasks.findUnconfirmed(7, input.requestId)).toBeTruthy()
      expect(service.cancelUser(8)).toBe(0)
      expect(service.cancelUser(7)).toBe(1)
      releaseCredential()
      await expect(pending).rejects.toThrow('已取消视频请求')
      expect(tasks.clearUnconfirmed).toHaveBeenCalledExactlyOnceWith(7, input.requestId)
      expect(await tasks.findUnconfirmed(7, input.requestId)).toBeNull()
      expect(assets.prepareProject).not.toHaveBeenCalled()
      expect(assets.assertWritable).not.toHaveBeenCalled()
      expect(tasks.reserve).not.toHaveBeenCalled()
      expect(fetchImpl).not.toHaveBeenCalled()
    })
  })

  it('limits recovery to two concurrent transfers and returns successful tasks in their original order', async () => {
    const pending = recoveryTasks(5)
    let active = 0
    let peak = 0
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      active++
      peak = Math.max(peak, active)
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        const url = String(input)
        if (url.endsWith('/content')) return mp4Response()
        const id = url.split('/').at(-1)
        return jsonResponse({ id, status: id === pending[1].taskId ? 'failed' : 'completed' })
      } finally { active-- }
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending })
    const results = await service.resumeUser(7)
    expect(results.map((asset) => asset.taskId)).toEqual(pending.filter((_, index) => index !== 1).map((task) => task.taskId))
    expect(peak).toBe(2)
    expect(tasks.finish).toHaveBeenCalledTimes(4)
    expect(service.hasActiveRequests()).toBe(false)
  })

  it('cancels queued recovery work before it can contact the relay and keeps all unfinished records', async () => {
    const pending = recoveryTasks(5)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      await gate
      return jsonResponse({ id: String(input).split('/').at(-1), status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl, { pending })
    const recovery = service.resumeUser(7)
    await vi.waitFor(() => expect(vi.mocked(fetchImpl).mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(service.cancelUser(7)).toBe(pending.length)
    release()
    await expect(recovery).resolves.toEqual([])
    await service.whenIdle()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(assets.storeMp4).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
    expect(service.hasActiveRequests()).toBe(false)
  })

  it('lets a ready clip pass two other tasks that are waiting for a later poll', async () => {
    const pending = recoveryTasks(3)
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      const url = String(input)
      if (url.endsWith('/content')) return mp4Response()
      const id = url.split('/').at(-1)
      return jsonResponse({ id, status: id === pending[2].taskId ? 'completed' : 'processing' })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const recovery = service.resumeUser(7)
    try {
      // Let all immediately available I/O finish without advancing the first two poll timers.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(tasks.finish).toHaveBeenCalledWith(pending[2], expect.anything())
    } finally {
      service.cancelAll()
      vi.useRealTimers()
      await recovery
    }
  })

  it('stops a recovery batch even when a pending credential lookup ignores cancellation', async () => {
    const { service, credentials } = setup(vi.fn(), { pending: recoveryTasks(4) })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const original = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementation(async (group) => {
      await gate
      return original(group)
    })
    const recovery = service.resumeUser(7)
    await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledTimes(2))
    service.cancelAll()
    try {
      await expect(Promise.race([recovery, new Promise<null>((resolve) => setImmediate(() => resolve(null)))])).resolves.toEqual([])
    } finally {
      release()
      await service.whenIdle()
    }
  })

  it('does not start recovery if the account changed while reading the task list', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'video_restore_0', status: 'failed' })) as unknown as typeof fetch
    const { service, credentials, tasks } = setup(fetchImpl, { pending: recoveryTasks(1) })
    const recovery = service.resumeUser(7)
    service.cancelAll()
    await expect(recovery).resolves.toEqual([])
    expect(credentials.resolveCredential).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
    expect(service.hasActiveRequests()).toBe(false)
  })

  it('recovers by polling persisted ids only and never submits again', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_resume', group: '生图分组', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
      projectId: '11111111-1111-4111-8111-111111111111',
    }
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => (
      String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_resume', status: 'completed' })
    )) as unknown as typeof fetch
    const { service, credentials, assets } = setup(fetchImpl, { pending: [stored] })
    const recovered = await service.resumeUser(7)
    expect(recovered).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(vi.mocked(fetchImpl).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    expect(credentials.resolveCredential).toHaveBeenCalledWith('生图分组')
    expect(assets.storeMp4).toHaveBeenCalledWith(7, expect.any(Buffer), {
      taskId: 'video_resume', projectId: stored.projectId,
    })
    // The task was paid for in an earlier session. Refusing to fetch it here
    // would only make the clip harder to get back, so no pre-payment probe runs.
    expect(assets.assertWritable).not.toHaveBeenCalled()
  })

  it('records the prompt with the task and writes it onto the clip a later session finishes', async () => {
    // The task record is the only thing that survives a restart, so a prompt
    // that is not on it is a prompt the resumed clip can never carry.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-prompt-'))
    try {
      const tasks = new AiVideoTaskStore({ rootDirectory: root })
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => (
        init?.method === 'POST'
          ? jsonResponse({ id: 'video_prompted', status: 'queued' })
          : jsonResponse({ id: 'video_prompted', status: 'queued' })
      )) as unknown as typeof fetch
      const { service } = setup(fetchImpl, { tasks })
      // 直接等「处理中」本身（任务一记进盘就报），不用 vi.waitFor 的 1 秒轮询：发请求前后各有一次
      // 原子写，Windows CI 上一次就要几百毫秒（同一个文件 #1536 的 vitest-2 撞过 1 秒）。
      let recorded!: () => void
      const processing = new Promise<void>((resolve) => { recorded = resolve })
      const pending = service.generate(41, {
        requestId: 'prompted', group: 'grok', model: 'grok-imagine-video', prompt: ' 海边的黄昏 ', seconds: '5',
      }, { onStage: (stage) => { if (stage === 'processing') recorded() } })
      await processing
      expect(await tasks.list(7)).toHaveLength(1)
      expect((await tasks.list(7))[0]).toMatchObject({ taskId: 'video_prompted', prompt: '海边的黄昏' })
      service.cancel(41, 'prompted')
      await expect(pending).rejects.toThrow(/视频/)

      // A fresh process reads the record back and hands the prompt to the store.
      const reopened = new AiVideoTaskStore({ rootDirectory: root })
      const download = vi.fn(async (input: URL | RequestInfo) => (
        String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_prompted', status: 'completed' })
      )) as unknown as typeof fetch
      const resumed = setup(download, { tasks: reopened })
      await resumed.service.resumeUser(7)
      expect(resumed.assets.storeMp4).toHaveBeenCalledWith(7, expect.any(Buffer), {
        taskId: 'video_prompted', prompt: '海边的黄昏',
      })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes a persisted task after the server reports terminal failure without POST', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_failed', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    const fetchImpl = vi.fn(async () => jsonResponse({
      id: stored.taskId, status: 'failed', error: { message: 'upstream rejected video' },
    })) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending: [stored] })

    await expect(service.resumeVideoTask(41, 7, stored.taskId)).rejects.toThrow('upstream rejected video')
    expect(tasks.remove).toHaveBeenCalledWith(7, stored.taskId)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(vi.mocked(fetchImpl).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('resumes exactly one persisted task for the requested account without POST', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_single', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    const unrelated: StoredAiVideoTask = { ...stored, taskId: 'video_unrelated' }
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      expect(init?.method).not.toBe('POST')
      return String(input).endsWith('/content')
        ? mp4Response()
        : jsonResponse({ id: 'video_single', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl, { pending: [unrelated, stored] })

    await expect(service.resumeVideoTask(41, 7, 'video_single')).resolves.toMatchObject({
      taskId: 'video_single', mimeType: 'video/mp4',
    })
    expect(tasks.list).toHaveBeenCalledWith(7)
    expect(tasks.remove).toHaveBeenCalledWith(7, 'video_single')
    expect(assets.storeMp4).toHaveBeenCalledWith(7, expect.any(Buffer), { taskId: 'video_single' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('owns a manual resume by its canvas sender so closing the window stops the wait', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_window_owned', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    const fetchImpl = vi.fn((_input: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl, { pending: [stored] })

    const pending = service.resumeVideoTask(41, 7, stored.taskId)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    expect(service.cancelSender(41)).toBe(1)
    await expect(pending).rejects.toThrow('已停止等待视频生成')
    expect(vi.mocked(fetchImpl).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('rejects unknown and cross-account task ids before resolving credentials or fetching', async () => {
    const otherAccountTask: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 8, taskId: 'video_foreign', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl, { pending: [otherAccountTask] })

    await expect(service.resumeVideoTask(41, 7, 'video_foreign')).rejects.toThrow('当前账号没有可恢复')
    await expect(service.resumeVideoTask(41, 7, '../video')).rejects.toThrow('任务标识格式错误')
    expect(credentials.resolveCredential).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stops a persisted task before querying when credential ownership changed', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_account_switch', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl, { pending: [stored] })
    credentials.resolveCredential.mockResolvedValue({
      userId: 8, group: 'grok', models: [], keyCreated: false,
      apiKey: 'sk-other-account', keyId: 2, keyName: 'video',
    })

    await expect(service.resumeVideoTask(41, 7, stored.taskId)).rejects.toThrow('登录账号已变化')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('counts a video as in progress from the request until it ends, so an idle update install waits for it', async () => {
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_running', status: 'queued' })
      if (String(input).endsWith('/content')) return stalledBodyResponse('video/mp4', vi.fn())
      return jsonResponse({ id: 'video_running', status: 'completed' })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    expect(service.hasActiveRequests()).toBe(false)
    const stages: string[] = []
    const settled = service.generate(41, {
      requestId: 'running', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: (stage) => { stages.push(stage) } }).catch((error: unknown) => error)
    expect(service.hasActiveRequests()).toBe(true)
    await vi.waitFor(() => expect(stages).toContain('downloading'))
    expect(service.hasActiveRequests()).toBe(true)

    service.cancelAll()
    await service.whenIdle()
    await settled
    expect(service.hasActiveRequests()).toBe(false)
  })

  it('lets 「停止」 and the account switch end a download whose body stalls after the headers', async () => {
    const bodyCanceled = vi.fn()
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_stalled', status: 'queued' })
      if (String(input).endsWith('/content')) return stalledBodyResponse('video/mp4', bodyCanceled)
      return jsonResponse({ id: 'video_stalled', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)
    const stages: string[] = []
    const pending = service.generate(41, {
      requestId: 'stalled-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }, { onStage: (stage) => { stages.push(stage) } })
    const settled = pending.catch((error: unknown) => error)
    await vi.waitFor(() => expect(stages).toContain('downloading'))
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3))

    expect(service.cancelAll()).toBe(1)
    await service.whenIdle()
    expect(await settled).toMatchObject({ message: expect.stringContaining('服务端可能仍在生成视频') })
    expect(bodyCanceled).toHaveBeenCalled()
    expect(assets.storeMp4).not.toHaveBeenCalled()
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  it('times out a download whose body stops sending, but not one that keeps moving', async () => {
    vi.useFakeTimers()
    try {
      const movingBytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)])
      let stalled = true
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_timeout', status: 'queued' })
        if (!String(input).endsWith('/content')) return jsonResponse({ id: 'video_timeout', status: 'completed' })
        if (stalled) return stalledBodyResponse('video/mp4')
        let index = 0
        // One byte per 60ms: every gap is under the 100ms request timeout,
        // while the whole transfer takes well over it.
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            return new Promise<void>((resolve) => {
              setTimeout(() => {
                if (index < movingBytes.length) controller.enqueue(movingBytes.subarray(index, index += 1))
                else controller.close()
                resolve()
              }, 60)
            })
          },
        }), { headers: { 'Content-Type': 'video/mp4' } })
      }) as unknown as typeof fetch
      const { service, assets } = setup(fetchImpl, { requestTimeoutMs: 100 })

      const stuck = service.generate(41, {
        requestId: 'timeout-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(500)
      expect(await stuck).toMatchObject({ message: '视频接口请求超时' })
      await service.whenIdle()
      expect(assets.storeMp4).not.toHaveBeenCalled()

      stalled = false
      const moving = service.generate(41, {
        requestId: 'moving-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(60 * (movingBytes.length + 5))
      expect(await moving).toMatchObject({ taskId: 'video_timeout' })
      expect(assets.storeMp4).toHaveBeenCalledWith(7, movingBytes, expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a status poll whose JSON body stalls, and gives up with the timeout only after the outage window', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_poll_stall', status: 'queued' })
        return stalledBodyResponse('application/json')
      }) as unknown as typeof fetch
      const { service, tasks } = setup(fetchImpl, { requestTimeoutMs: 100, maximumPollOutageMs: 300 })
      const pending = service.generate(41, {
        requestId: 'poll-stall', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(600)
      // 这单已经提交：不叫客户「重试」再付一次钱，原话留在 cause 上进日志（#1076 第2条）。
      const failure = await pending
      expect(failure).toMatchObject({
        message: '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 video_poll_stall）。',
        cause: { message: '视频接口请求超时' },
      })
      await service.whenIdle()
      const polls = vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method !== 'POST')
      expect(polls.length).toBeGreaterThanOrEqual(3)
      expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
      expect(tasks.remove).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps polling through a dropped connection, gateway and challenge pages, a 5xx, a 408 and a rate limit, then saves the clip once', async () => {
    // Regression for #1076: one blip used to fail the run while the server
    // kept generating the paid clip, and the suggested retry paid again.
    const answers: (() => Response)[] = [
      () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) },
      () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
      () => jsonResponse({ error: { message: 'database is locked' } }, 500),
      () => jsonResponse({ error: { message: 'rate limited' } }, 429, { 'Retry-After': '1' }),
      // A challenge page whose cf-mitigated and Server headers a proxy stripped.
      () => new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
      () => jsonResponse({ error: { message: 'request timeout' } }, 408),
      () => jsonResponse({ id: 'video_blip', status: 'in_progress' }),
      () => jsonResponse({ id: 'video_blip', status: 'completed' }),
    ]
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_blip', status: 'queued' })
      if (String(input).endsWith('/content')) return mp4Response()
      const answer = answers.shift()
      if (!answer) throw new Error('polled after completion')
      return answer()
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'poll-blip', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_blip', mimeType: 'video/mp4' })
    expect(answers).toHaveLength(0)
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(assets.storeMp4).toHaveBeenCalledOnce()
    expect(tasks.remove).toHaveBeenCalledOnce()
    expect(tasks.remove).toHaveBeenCalledWith(7, 'video_blip')
  })

  it('stops polling after failures outlast the outage window but keeps the task for the next launch', async () => {
    const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'video_outage', status: 'queued' })
        : jsonResponse({ error: { message: 'bad gateway' } }, 502)
    )) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { maximumPollOutageMs: 20 })

    const failure = await service.generate(41, {
      requestId: 'poll-outage', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    }).catch((error: unknown) => error)
    expect(failure).toMatchObject({
      message: '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 video_outage）。',
      cause: { message: '视频服务暂时不可用，请稍后重试' },
    })
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method !== 'POST').length).toBeGreaterThan(1)
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  it('stops at once on a definite answer such as an unknown task', async () => {
    const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => (
      init?.method === 'POST'
        ? jsonResponse({ id: 'video_gone', status: 'queued' })
        : jsonResponse({ error: { message: 'task_not_exist' } }, 404)
    )) as unknown as typeof fetch
    const { service } = setup(fetchImpl)

    await expect(service.generate(41, {
      requestId: 'poll-gone', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('task_not_exist')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('resumes a persisted task through a failed status query without submitting again', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_resume_blip', group: 'grok', model: 'grok-imagine-video',
      requestId: 'old-request', createdAt: '2026-08-14T00:00:00.000Z',
    }
    let polls = 0
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      expect(init?.method).not.toBe('POST')
      if (String(input).endsWith('/content')) return mp4Response()
      polls += 1
      if (polls === 1) throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } })
      return jsonResponse({ id: 'video_resume_blip', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending: [stored] })

    await expect(service.resumeVideoTask(41, 7, stored.taskId)).resolves.toMatchObject({ taskId: 'video_resume_blip' })
    expect(polls).toBe(2)
    expect(tasks.remove).toHaveBeenCalledWith(7, 'video_resume_blip')
  })

  it('lets 「停止」 end the wait while status queries keep failing', async () => {
    const fetchImpl = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'video_stop_blip', status: 'queued' })
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
    }) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl)
    const pending = service.generate(41, {
      requestId: 'poll-stop-blip', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    await vi.waitFor(() => expect(vi.mocked(fetchImpl).mock.calls.length).toBeGreaterThanOrEqual(3))

    expect(service.cancel(41, 'poll-stop-blip')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
    expect(tasks.remove).not.toHaveBeenCalled()
  })

  it('treats a stalled submit body as ambiguous instead of hanging the paid request', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => stalledBodyResponse('application/json')) as unknown as typeof fetch
      const { service, tasks } = setup(fetchImpl, { requestTimeoutMs: 100 })
      const pending = service.generate(41, {
        requestId: 'submit-stall', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(500)
      expect(await pending).toMatchObject({ message: expect.stringContaining('请勿立即重复提交') })
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(tasks.releaseReservation).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('classifies download addresses: public and Fake-IP proxy ranges pass, local and LAN ranges do not', () => {
    for (const address of ['93.184.216.34', '2606:2800:220:1::1', '198.18.0.7', '198.19.255.1']) {
      expect(isAllowedVideoDownloadAddress(address)).toBe(true)
    }
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', 'not-an-ip',
    ]) {
      expect(isAllowedVideoDownloadAddress(address)).toBe(false)
    }
  })

  it('falls back to the relay when a signed URL host resolves into the LAN or cannot be resolved', async () => {
    const signedUrl = 'https://internal.example.test/private.mp4?sig=test'
    for (const dnsLookup of [
      async () => ['192.168.1.20'],
      async () => ['93.184.216.34', '127.0.0.1'],
      async (): Promise<readonly string[]> => { throw new Error('ENOTFOUND') },
    ]) {
      const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'POST') return jsonResponse({ id: 'video_lan', status: 'queued' })
        if (url.endsWith('/content')) return mp4Response()
        return jsonResponse({ id: 'video_lan', status: 'completed', url: signedUrl })
      }) as unknown as typeof fetch
      const lookup = vi.fn(dnsLookup)
      const { service } = setup(fetchImpl, { dnsLookup: lookup })

      await expect(service.generate(41, {
        requestId: 'lan-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      })).resolves.toMatchObject({ taskId: 'video_lan' })
      expect(lookup).toHaveBeenCalledWith('internal.example.test')
      expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input) === signedUrl)).toBe(false)
      const contentCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input).endsWith('/content'))
      expect(contentCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-never-return' })
    }
  })

  it('refuses a relay redirect to a host that resolves into the LAN and never contacts it', async () => {
    const contentUrl = 'https://xm.solov.cc/v1/videos/video_lan_redirect/content'
    const storageUrl = 'https://storage.example.com/videos/video_lan_redirect.mp4?sig=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_lan_redirect', status: 'queued' })
      if (url === contentUrl) return new Response(null, { status: 302, headers: { Location: storageUrl } })
      if (url === storageUrl) return mp4Response()
      return jsonResponse({ id: 'video_lan_redirect', status: 'completed' })
    }) as unknown as typeof fetch
    const lookup = vi.fn(async () => ['10.0.0.8'])
    const { service, assets } = setup(fetchImpl, { dnsLookup: lookup })

    await expect(service.generate(41, {
      requestId: 'lan-redirect', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).rejects.toThrow('视频下载地址指向本机或内网')
    expect(lookup).toHaveBeenCalledWith('storage.example.com')
    expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input) === storageUrl)).toBe(false)
    expect(assets.storeMp4).not.toHaveBeenCalled()
  })

  it('keeps a signed CDN URL behind a Fake-IP proxy without sending the API key', async () => {
    const signedUrl = 'https://cdn.example.com/videos/video_fakeip.mp4?sig=test'
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return jsonResponse({ id: 'video_fakeip', status: 'queued' })
      if (url === signedUrl) return mp4Response()
      return jsonResponse({ id: 'video_fakeip', status: 'completed', url: signedUrl })
    }) as unknown as typeof fetch
    const { service } = setup(fetchImpl, { dnsLookup: async () => ['198.18.0.42'] })

    await expect(service.generate(41, {
      requestId: 'fakeip-download', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })).resolves.toMatchObject({ taskId: 'video_fakeip' })
    const signedCall = vi.mocked(fetchImpl).mock.calls.find(([input]) => String(input) === signedUrl)
    expect(signedCall?.[1]?.headers).not.toHaveProperty('Authorization')
    expect(vi.mocked(fetchImpl).mock.calls.some(([input]) => String(input).endsWith('/content'))).toBe(false)
  })

  // 视频剪辑页记着每一镜正在出的请求号，关掉软件再打开时拿它回来接（审查清单 JJ-1）。
  it('hands a reopened video studio the clip its request became after the next launch fetched it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-resume-'))
    try {
      const tasks = new AiVideoTaskStore({ rootDirectory: root })
      const submit = vi.fn(async () => jsonResponse({ id: 'video_closed', status: 'queued' })) as unknown as typeof fetch
      const first = setup(submit, { tasks })
      // 直接等「处理中」本身（任务一记进盘就报），不用 vi.waitFor 的 1 秒轮询：发请求前后各有一次
      // 原子写，Windows CI 上一次就要几百毫秒，#1536 的 vitest-2 在这里撞过 1 秒。
      let recorded!: () => void
      const processing = new Promise<void>((resolve) => { recorded = resolve })
      const pending = first.service.generate(41, {
        requestId: 'shot-request', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
      }, { onStage: (stage) => { if (stage === 'processing') recorded() } })
      await processing
      expect(await tasks.list(7)).toHaveLength(1)
      // Closing the window ends the wait; the paid task stays for the next launch.
      expect(first.service.cancelSender(41)).toBe(1)
      await expect(pending).rejects.toThrow('服务端可能仍在生成视频')

      const reopened = new AiVideoTaskStore({ rootDirectory: root })
      const download = vi.fn(async (input: URL | RequestInfo) => (
        String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_closed', status: 'completed' })
      )) as unknown as typeof fetch
      const next = setup(download, { tasks: reopened })
      await expect(next.service.resumeUser(7)).resolves.toHaveLength(1)
      expect(await reopened.list(7)).toEqual([])
      const fetched = vi.mocked(download).mock.calls.length

      await expect(next.service.resumeRequest(52, 7, 'shot-request')).resolves.toMatchObject({ assetId: 'a'.repeat(43), taskId: 'video_closed' })
      await expect(next.service.resumeRequest(52, 7, 'never-sent')).resolves.toBeNull()
      expect(vi.mocked(download).mock.calls).toHaveLength(fetched)
      expect(vi.mocked(download).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
      expect(next.assets.storeMp4).toHaveBeenCalledOnce()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets a reopened page join the launch resume of the same task instead of fetching and saving it twice', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_shared', group: 'grok', model: 'grok-imagine-video',
      requestId: 'shot-shared', createdAt: '2026-10-26T00:00:00.000Z',
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      if (String(input).endsWith('/content')) return mp4Response()
      await gate
      return jsonResponse({ id: 'video_shared', status: 'completed' })
    }) as unknown as typeof fetch
    const { service, tasks, assets } = setup(fetchImpl, { pending: [stored] })

    const launch = service.resumeUser(7)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    const page = service.resumeRequest(41, 7, 'shot-shared', { onStage: vi.fn() })
    release()
    await expect(page).resolves.toMatchObject({ assetId: 'a'.repeat(43), taskId: 'video_shared' })
    await expect(launch).resolves.toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(assets.storeMp4).toHaveBeenCalledOnce()
    expect(tasks.finish).toHaveBeenCalledOnce()
    expect(tasks.finish).toHaveBeenCalledWith(stored, { assetId: 'a'.repeat(43) })
  })

  it('lets a reloaded page pick up its own request while it is still being submitted', async () => {
    let resolvePost!: (response: Response) => void
    const fetchImpl = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { resolvePost = resolve })
      return Promise.resolve(String(input).endsWith('/content') ? mp4Response() : jsonResponse({ id: 'video_reload', status: 'completed' }))
    }) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const original = service.generate(41, {
      requestId: 'shot-reload', group: 'grok', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())

    const reloaded = service.resumeRequest(41, 7, ' shot-reload ')
    // Another window has no request of that id in flight, but the request has
    // already left this machine: it hears "unclear", never "not sent", so it
    // cannot be talked into paying for the same shot again.
    await expect(service.resumeRequest(42, 7, 'shot-reload')).rejects.toThrow(aiVideoUnconfirmedSubmissionMessage)
    resolvePost(jsonResponse({ id: 'video_reload', status: 'queued' }))
    await expect(reloaded).resolves.toMatchObject({ assetId: 'a'.repeat(43), taskId: 'video_reload' })
    await expect(original).resolves.toMatchObject({ taskId: 'video_reload' })
    expect(vi.mocked(fetchImpl).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(assets.storeMp4).toHaveBeenCalledOnce()
  })

  it('lets 「停止」 end a resumed wait but keeps the paid task for the next launch', async () => {
    const stored: StoredAiVideoTask = {
      version: AI_VIDEO_TASK_VERSION, userId: 7, taskId: 'video_resumed_stop', group: 'grok', model: 'grok-imagine-video',
      requestId: 'shot-stop', createdAt: '2026-10-26T00:00:00.000Z',
    }
    const fetchImpl = vi.fn((_input: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })) as unknown as typeof fetch
    const { service, tasks } = setup(fetchImpl, { pending: [stored] })

    const pending = service.resumeRequest(41, 7, 'shot-stop')
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    expect(service.cancel(41, 'shot-stop', 7)).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('服务端可能仍在生成视频')
    expect(tasks.remove).not.toHaveBeenCalled()
    expect(tasks.finish).not.toHaveBeenCalled()
    expect(vi.mocked(fetchImpl).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('answers a resume for a request that never reached the server without touching the network', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { service, tasks, credentials } = setup(fetchImpl)

    await expect(service.resumeRequest(41, 7, 'never-sent')).resolves.toBeNull()
    expect(tasks.findFinished).toHaveBeenCalledWith(7, 'never-sent')
    await expect(service.resumeRequest(0, 7, 'never-sent')).rejects.toThrow('视频窗口标识格式错误')
    await expect(service.resumeRequest(41, 0, 'never-sent')).rejects.toThrow('AI 视频账号标识格式错误')
    await expect(service.resumeRequest(41, 7, 'bad\u0000id')).rejects.toThrow('视频请求标识格式错误')
    expect(credentials.resolveCredential).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
