import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_SESSION_ATTACHMENT_MAX_BYTES } from '../../../shared/agent-session/agent-session-attachments'
import { createSenderScopedRequestCancellations } from '../renderer-requests/sender-scoped-request-cancellation'
import { setMainUiLanguage, translateMain } from '../../i18n/main-i18n'
import { AgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { receiveAttachmentUploadStream } from '../../native-chat/agent-session-attachments/agent-session-attachment-upload-stream-receiver'
import { advanceRuntimeEnvironmentTransportGeneration } from '../runtime-environments/connections/runtime-environment-transport-generation'
import {
  uploadBufferToAgentSessionAttachments,
  uploadExternalPathsToAgentSessionAttachments
} from './agent-session-attachment-upload'

const transport = vi.hoisted(() => ({ call: vi.fn(), subscribe: vi.fn() }))
vi.mock('../runtime-environments/requests/runtime-environment-transport-routing', () => ({
  callRuntimeEnvironment: transport.call,
  subscribeRuntimeEnvironment: transport.subscribe
}))
vi.mock('../../../shared/remote-runtime/host-store/runtime-environment-store', () => ({
  resolveEnvironment: async () => ({ runtimeId: 'host-process', pairingRevision: 1 })
}))

const roots: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.resetAllMocks()
  await setMainUiLanguage('en')
  for (const path of roots.splice(0)) {
    await rm(path, { recursive: true, force: true })
  }
})

async function connectStore({ dropEnd = false } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'orca-attachment-stream-'))
  roots.push(path)
  const root = join(path, 'attachments')
  const store = new AgentSessionAttachmentStore(root, { hasSession: () => true })
  const callerKey = 'desktop'
  const meta = { runtimeId: 'host-process' }
  const target = {
    userDataPath: path,
    sessionId: 'chat',
    environmentId: 'server',
    expectedEnvironmentRuntimeId: meta.runtimeId,
    expectedEnvironmentPairingRevision: 1,
    streamedUpload: true
  }
  transport.call.mockImplementation(async (_path, _id, method, params) => {
    let result: unknown
    switch (method) {
      case 'agentSessionAttachment.uploadStart':
        result = await store.startUpload({ ...params, callerKey })
        break
      case 'agentSessionAttachment.uploadCommit':
        result = await store.commitUpload({ ...params, callerKey })
        break
      case 'agentSessionAttachment.uploadAbort':
        result = await store.abortUpload({ ...params, callerKey })
        break
      default:
        throw new Error(`Unexpected RPC: ${method}`)
    }
    return { ok: true, result, _meta: meta }
  })
  const hostEnded = Promise.withResolvers<void>()
  let sent = 0
  let written = 0
  let maxUnacked = 0
  transport.subscribe.mockImplementation(
    async (_path, _id, _method, { uploadId }, _ms, callbacks) => {
      const controller = new AbortController()
      let receive: ((bytes: Uint8Array) => void) | undefined
      void receiveAttachmentUploadStream(
        store,
        { callerKey, uploadId },
        {
          signal: controller.signal,
          registerBinaryMessageHandler(handler) {
            receive = handler
            return () => {
              receive = undefined
            }
          },
          emit(event) {
            if (event.type === 'progress') {
              written = event.written
            }
            if (event.type === 'end') {
              hostEnded.resolve()
              if (dropEnd) {
                return
              }
            }
            callbacks.onEvent({
              type: 'response',
              response: { ok: true, result: event, _meta: meta }
            })
          }
        }
      ).catch((error: Error) => callbacks.onEvent({ type: 'error', message: error.message }))
      return {
        requestId: 'upload-stream',
        sendBinary(bytes: Uint8Array) {
          sent += bytes.byteLength
          maxUnacked = Math.max(maxUnacked, sent - written)
          receive?.(Uint8Array.from(bytes))
          return true
        },
        close: () => controller.abort()
      }
    }
  )
  return { path, root, target, hostEnded: hostEnded.promise, maxUnacked: () => maxUnacked }
}

it('commits exact binary file bytes with at most 2 MiB awaiting a disk acknowledgement', async () => {
  const { path, target, maxUnacked } = await connectStore()
  const source = join(path, 'fixture.mov')
  const bytes = randomBytes(2_200_123)
  await writeFile(source, bytes)
  const result = await uploadExternalPathsToAgentSessionAttachments(target, [source])
  expect(result.failed).toEqual([])
  const stored = await readFile(result.uploaded[0]!.path)
  // Buffer#equals is one memcmp; toEqual walks the 2 MiB byte by byte and can block for 30 s on a loaded runner.
  expect(stored.byteLength).toBe(bytes.byteLength)
  expect(stored.equals(bytes)).toBe(true)
  expect(maxUnacked()).toBeLessThanOrEqual(2_097_152)
})

it('discards a buffer upload when all bytes arrive but the final event is lost', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { root, target, hostEnded } = await connectStore({ dropEnd: true })
  const result = uploadBufferToAgentSessionAttachments(target, 'paste.png', randomBytes(262_157))
  const timedOut = expect(result).rejects.toThrow('The host stopped receiving the attachment.')
  await hostEnded
  await vi.advanceTimersByTimeAsync(60_000)
  await timedOut
  expect(await readdir(root)).toEqual([])
})

it('localizes streamed attachment upload and over-limit errors via main UI language', async () => {
  const { path, target } = await connectStore()
  const localizedTarget = { ...target, translate: translateMain }
  const runStreamFailure = async (
    uploadTarget: Parameters<typeof uploadBufferToAgentSessionAttachments>[0],
    trigger: (callbacks: { onEvent: (event: unknown) => void; onClose: () => void }) => void
  ): Promise<string> => {
    transport.subscribe.mockImplementationOnce(async (_p, _id, _m, _params, _ms, callbacks) => {
      queueMicrotask(() => trigger(callbacks))
      return { requestId: 'upload-stream', sendBinary: () => true, close: () => {} }
    })
    return uploadBufferToAgentSessionAttachments(uploadTarget, 'paste.png', Buffer.from('ok')).then(
      () => {
        throw new Error('expected upload failure')
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
  }

  await setMainUiLanguage('ja')
  expect(
    await runStreamFailure(localizedTarget, () =>
      advanceRuntimeEnvironmentTransportGeneration(target.environmentId)
    )
  ).toBe('添付ファイルのアップロード中にホストへの接続が変更されました。')
  expect(await runStreamFailure(localizedTarget, (cb) => cb.onClose())).toBe(
    '添付ファイルのアップロード中にホストへの接続が閉じられました。'
  )
  expect(
    await runStreamFailure(localizedTarget, (cb) =>
      cb.onEvent({
        type: 'response',
        response: { ok: true, result: { type: 'start' }, _meta: { runtimeId: 'restarted' } }
      })
    )
  ).toBe('添付ファイルのアップロード中にホストが再起動しました。')
  expect(
    await runStreamFailure(localizedTarget, (cb) =>
      cb.onEvent({
        type: 'response',
        response: { ok: true, result: { type: 'bogus' }, _meta: { runtimeId: 'host-process' } }
      })
    )
  ).toBe('ホストから添付ファイルのアップロードに対する予期しない応答が返されました。')

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const subscribed = Promise.withResolvers<void>()
  transport.subscribe.mockImplementationOnce(async () => {
    subscribed.resolve()
    return {
      requestId: 'upload-stream',
      sendBinary: () => true,
      close: () => {}
    }
  })
  const stalled = uploadBufferToAgentSessionAttachments(
    localizedTarget,
    'paste.png',
    Buffer.from('ok')
  )
  const stalledMessage = expect(stalled).rejects.toThrow(
    'ホストが添付ファイルの受信を停止しました。'
  )
  await subscribed.promise
  await vi.advanceTimersByTimeAsync(60_000)
  await stalledMessage
  vi.useRealTimers()

  const oversized = join(path, 'large.bin')
  await writeFile(oversized, '')
  await truncate(oversized, AGENT_SESSION_ATTACHMENT_MAX_BYTES + 1)
  const overLimitJa = await uploadExternalPathsToAgentSessionAttachments(localizedTarget, [
    oversized
  ])
  expect(overLimitJa.failed[0]?.reason).toBe(
    '「large.bin」は 50.1 MB で、チャット添付の上限（50 MB）を超えています'
  )

  // Callers without an injected translator (headless runtime) fall back to English.
  expect(await runStreamFailure(target, (cb) => cb.onClose())).toBe(
    'The connection to the host closed during the attachment upload.'
  )
  const overLimitDefault = await uploadExternalPathsToAgentSessionAttachments(target, [oversized])
  expect(overLimitDefault.failed[0]?.reason).toBe(
    "'large.bin' is 50.1 MB, over the 50 MB chat attachment limit"
  )

  await setMainUiLanguage('en')
  expect(await runStreamFailure(localizedTarget, (cb) => cb.onClose())).toBe(
    'The connection to the host closed during the attachment upload.'
  )
  const overLimitEn = await uploadExternalPathsToAgentSessionAttachments(localizedTarget, [
    oversized
  ])
  expect(overLimitEn.failed[0]?.reason).toBe(
    "'large.bin' is 50.1 MB, over the 50 MB chat attachment limit"
  )
})

it('2562-5 cancels queued 4th+ file in real concurrency-3 upload on sender request abort while keeping sibling request intact', async () => {
  const { path, target } = await connectStore()
  const batchA = await Promise.all([1, 2, 3, 4].map(async (i) => { const f = join(path, `a-${i}.png`); await writeFile(f, `a-${i}`); return f }))
  const batchB = await Promise.all([1, 2, 3, 4].map(async (i) => { const f = join(path, `b-${i}.png`); await writeFile(f, `b-${i}`); return f }))
  const startedA: string[] = []
  const startedB: string[] = []
  const gates = new Map<string, () => void>()
  const baseCall = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (uPath, id, method, params, timeoutMs, rev, extra, opts) => {
    if (method === 'agentSessionAttachment.uploadStart') {
      const name = String((params as { name?: string }).name ?? '')
      if (name.startsWith('a-')) {
        startedA.push(name)
      } else if (name.startsWith('b-')) {
        startedB.push(name)
      }
      if (/^[ab]-[123]\.png$/.test(name)) {
        await new Promise<void>((resolve) => gates.set(name, resolve))
      }
    }
    return baseCall(uPath, id, method, params, timeoutMs, rev, extra, opts)
  })
  const sender = Object.assign(new EventEmitter(), { id: 77, isDestroyed: () => false })
  const event = { sender } as unknown as IpcMainInvokeEvent
  const cancellations = createSenderScopedRequestCancellations()
  const ctrlA = cancellations.begin(event, 'req-a')!
  const ctrlB = cancellations.begin(event, 'req-b')!
  const pA = uploadExternalPathsToAgentSessionAttachments({ ...target, signal: ctrlA.signal }, batchA)
    .finally(() => cancellations.finish(event, 'req-a', ctrlA))
  const pB = uploadExternalPathsToAgentSessionAttachments({ ...target, signal: ctrlB.signal }, batchB)
    .finally(() => cancellations.finish(event, 'req-b', ctrlB))

  await vi.waitFor(() => {
    expect(startedA).toHaveLength(3)
    expect(startedB).toHaveLength(3)
  })
  cancellations.cancel(event, 'req-a')
  for (const name of ['a-1.png', 'a-2.png', 'a-3.png', 'b-1.png', 'b-2.png', 'b-3.png']) {
    gates.get(name)?.()
  }

  await expect(pA).rejects.toThrow()
  const resB = await pB
  expect(startedA.some((n) => n.startsWith('a-4'))).toBe(false)
  expect(startedA).toHaveLength(3)
  expect(startedB).toHaveLength(4)
  expect(resB.uploaded).toHaveLength(4)
  expect(resB.failed).toEqual([])
})
