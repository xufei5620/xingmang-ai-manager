// @vitest-environment happy-dom
import { cleanup, renderHook, act } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError } }))
const uploadMocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  upload: vi.fn(),
  abort: vi.fn()
}))
const conversionMocks = vi.hoisted(() => ({
  readRuntimeFileBytes: vi.fn(),
  saveConvertedImage: vi.fn(),
  discardConvertedImages: vi.fn()
}))
vi.mock('../uploads/native-chat-session-attachment-upload', () => ({
  prepareNativeChatSessionAttachmentUpload: uploadMocks.prepare,
  uploadNativeChatSessionAttachmentPaths: uploadMocks.upload,
  abortNativeChatSessionAttachmentUpload: uploadMocks.abort
}))
vi.mock('@/runtime/files/reads/runtime-paged-file-read', () => ({
  readRuntimeFileBytes: conversionMocks.readRuntimeFileBytes
}))
vi.mock('@/lib/files/drop/browser-attachment-files', () => ({
  readBrowserAttachmentFile: () => undefined,
  releaseBrowserAttachmentFiles: () => {}
}))
const storeState: { current: Record<string, unknown> } = vi.hoisted(() => ({
  current: { tabsByWorktree: {}, unifiedTabsByWorktree: {} }
}))
vi.mock('@/store/index', () => ({
  useAppStore: { getState: () => storeState.current }
}))

import { i18n } from '@/i18n/i18n'
import enLocale from '@/i18n/locales/en.json'
import zhLocale from '@/i18n/locales/zh.json'
import { clearDraftMemoryForTests, closeNativeChatEditDraft } from '../../drafts/native-chat-composer-draft-memory'
import { clearIntakeRefusals, getIntakeRefusals } from '../uploads/native-chat-upload-refusal-copy'
import { openNativeChatEditDraft } from '../../drafts/native-chat-composer-draft-store'
import {
  hasNativeChatStagedFiles,
  releaseNativeChatStagedFiles
} from '../../drafts/native-chat-draft-attachment-staging'
import { replaceRuntimeEnvironmentRevisions } from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import { AGENT_SESSION_ATTACHMENT_UPLOAD_FILE_CONCURRENCY } from '../../../../../../shared/agent-session/agent-session-attachment-upload-pipeline'
import { mapWithConcurrencyUntilFailure } from '../../../../../../shared/concurrency/map-with-concurrency'
import {
  handleAgentImageConvertMessage,
  type AgentImageConvertResponse
} from './conversion/agent-image-convert.worker'
import type { NativeChatComposerInput } from '../../composer/editor/native-chat-composer-input'
import { useNativeChatExternalAttachments } from './use-native-chat-external-attachments'
import { useNativeChatResolvedPathAttachments } from './use-native-chat-resolved-path-attachments'
import type { NativeChatPendingAttachmentChips } from './native-chat-session-attachment-drop'

function heicBox(type: string, payload: number[]): number[] {
  const len = 8 + payload.length
  return [
    (len >>> 24) & 0xff,
    (len >>> 16) & 0xff,
    (len >>> 8) & 0xff,
    len & 0xff,
    ...Array.from(type, (ch) => ch.charCodeAt(0)),
    ...payload
  ]
}

function buildTinyHeicBytes(brand: 'heic' | 'mif1'): ArrayBuffer {
  const ascii = (s: string) => Array.from(s, (ch) => ch.charCodeAt(0))
  const ftyp = heicBox('ftyp', [...ascii(brand), 0, 0, 0, 0, ...ascii(brand)])
  const ispe = heicBox('ispe', [0, 0, 0, 0, 0, 0, 0, 16, 0, 0, 0, 16])
  const meta = heicBox('meta', [0, 0, 0, 0, ...heicBox('iprp', heicBox('ipco', ispe))])
  return new Uint8Array([...ftyp, ...meta]).buffer
}

function stubCanvasAndWorker(rejectHeif: boolean): void {
  class MockCanvas {
    readonly width: number
    readonly height: number
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
    }
    getContext() {
      return { fillStyle: '#000', imageSmoothingQuality: 'low', setTransform: () => {}, fillRect: () => {}, drawImage: () => {} }
    }
    async convertToBlob() {
      return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' })
    }
  }
  vi.stubGlobal('OffscreenCanvas', MockCanvas)
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => {
      if (rejectHeif) {
        throw new DOMException('Unsupported HEIF decoder', 'EncodingError')
      }
      return { width: 16, height: 16, close: vi.fn() }
    })
  )
  class InlineWorker {
    onmessage: ((event: MessageEvent<AgentImageConvertResponse>) => void) | null = null
    postMessage(bytes: ArrayBuffer): void {
      void handleAgentImageConvertMessage({
        data: bytes,
        postMessage: (data) => queueMicrotask(() => this.onmessage?.({ data } as MessageEvent<AgentImageConvertResponse>))
      })
    }
    terminate(): void {}
  }
  vi.stubGlobal('Worker', InlineWorker)
}

const chips = {
  begin: vi.fn(() => 'chip-1'),
  resolve: vi.fn(() => true),
  drop: vi.fn(() => true),
  attachReferences: vi.fn(() => true)
} satisfies NativeChatPendingAttachmentChips

afterEach(async () => {
  cleanup()
  clearDraftMemoryForTests()
  replaceRuntimeEnvironmentRevisions([])
  storeState.current = { tabsByWorktree: {}, unifiedTabsByWorktree: {} }
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await i18n.changeLanguage('en')
})

describe('useNativeChatExternalAttachments', () => {
  it('reports a drop whose composer closed while its files were prepared', async () => {
    const attachResolvedPaths = vi.fn()
    const { result, unmount } = renderHook(() =>
      useNativeChatExternalAttachments({
        terminalTabId: 'pending-worktree-creation:creation-1:tab',
        draftScopeKey: 'pending-worktree-creation:creation-1',
        structuredWorktreeId: 'repo-1::/source',
        structuredSession: {
          sessionId: 'pending-worktree-creation:creation-1',
          attachmentStagingScope: 'pending-worktree-creation:creation-1',
          runtimeEnvironmentId: null
        },
        disabled: false,
        attachResolvedPaths,
        pendingChips: chips,
        setNotice: vi.fn()
      })
    )
    // Captured at drop time; the pane then goes away (its worktree finished) before preparation returns.
    const deliver = result.current.captureExternalDrop()
    unmount()

    await deliver(['/Users/me/Desktop/shot.png'])

    expect(toastError).toHaveBeenCalledWith("Couldn't attach shot.png.")
    expect(attachResolvedPaths).not.toHaveBeenCalled()
    expect(chips.begin).not.toHaveBeenCalled()
  })

  it('takes images into a local chat whose new worktree is not listed yet', () => {
    const ownerFor = (executionHostId: string) => {
      // Only the chat's tab is known: the worktree list has not caught up with the new worktree.
      storeState.current = {
        tabsByWorktree: {},
        unifiedTabsByWorktree: {
          'repo-1::/new': [
            {
              id: 'tab-1',
              contentType: 'agent-session',
              entityId: 'session-1',
              worktreeId: 'repo-1::/new',
              executionHostId
            }
          ]
        }
      }
      const { result } = renderHook(() =>
        useNativeChatExternalAttachments({
          terminalTabId: 'tab-1',
          draftScopeKey: 'agent-session:session-1',
          structuredWorktreeId: 'repo-1::/new',
          structuredSession: { sessionId: 'session-1', runtimeEnvironmentId: null },
          disabled: false,
          attachResolvedPaths: vi.fn(),
          pendingChips: chips,
          setNotice: vi.fn()
        })
      )
      return result.current.resolveAttachmentOwner()
    }

    expect(ownerFor('local')).toEqual({ kind: 'local', structuredSessionId: 'session-1' })
    // A chat on another host still waits: its agent could not read a file saved here.
    expect(ownerFor('ssh:box')).toEqual({ kind: 'not-ready' })
  })

  it('stages images locally and eagerly uploads non-image docs for remote bot item comments', async () => {
    const scope = 'bot-item-comment:runtime:env-1:agent:item-1'
    let chipSeq = 0
    const localChips: NativeChatPendingAttachmentChips = {
      begin: vi.fn(() => `chip-${++chipSeq}`),
      resolve: vi.fn(() => true),
      drop: vi.fn(() => true),
      attachReferences: vi.fn(() => true)
    }
    uploadMocks.prepare.mockResolvedValue({
      ok: true,
      target: {
        environmentId: 'env-1',
        sessionId: 'bot-item:1',
        expectedEnvironmentPairingRevision: 1,
        expectedEnvironmentRuntimeId: 'rt-1'
      }
    })
    uploadMocks.upload.mockImplementation(async (paths: string[]) => ({
      uploaded: paths.map((p) => ({ sourcePath: p, path: p.replace('/tmp/', '/remote/') })),
      skipped: [],
      failed: []
    }))
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', { fs: { stat: vi.fn().mockResolvedValue({ isDirectory: false }) } })
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])
    try {
      const { result } = renderHook(() =>
        useNativeChatExternalAttachments({
          terminalTabId: 'tab-bot-1',
          draftScopeKey: scope,
          structuredWorktreeId: 'repo-1::/wt',
          structuredSession: { sessionId: 'bot-item:1', runtimeEnvironmentId: 'env-1' },
          disabled: false,
          attachResolvedPaths: (_paths, _conn, options) => options?.operation?.apply?.(vi.fn()),
          pendingChips: localChips,
          setNotice: vi.fn()
        })
      )
      await result.current.captureExternalDrop()(['/tmp/shot.png', '/tmp/spec.md'])
      expect(hasNativeChatStagedFiles(scope)).toBe(true)
      expect(localChips.resolve).toHaveBeenCalledWith(
        'chip-1',
        '/tmp/shot.png',
        undefined,
        expect.any(Object)
      )
      expect(localChips.attachReferences).toHaveBeenCalledWith(
        [{ id: 'chip-2', path: '/remote/spec.md' }],
        expect.objectContaining({ canClearNotice: expect.any(Function) })
      )
      expect(
        (localChips.attachReferences.mock.calls[0]?.[1] as { preserveNotice?: unknown } | undefined)
          ?.preserveNotice
      ).toBeUndefined()
      await vi.waitFor(() => expect(uploadMocks.prepare).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(uploadMocks.upload).toHaveBeenCalledTimes(2))
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      replaceRuntimeEnvironmentRevisions([])
      releaseNativeChatStagedFiles(scope)
      Reflect.set(window, 'api', prevApi)
      uploadMocks.prepare.mockReset()
      uploadMocks.upload.mockReset()
    }
  })

  it('2562-5 cancels upload, drops chips, and discards temp JPEG when edit draft closes mid-save (vs non-abandoned control)', async () => {
    stubCanvasAndWorker(false)
    conversionMocks.readRuntimeFileBytes.mockResolvedValue({
      kind: 'ok',
      bytes: new Uint8Array(buildTinyHeicBytes('heic'))
    })
    conversionMocks.discardConvertedImages.mockResolvedValue(undefined)
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', {
      fs: {
        saveConvertedImage: conversionMocks.saveConvertedImage,
        discardConvertedImages: conversionMocks.discardConvertedImages
      }
    })
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])

    const runHookDrop = async (abandonDuringSave: boolean) => {
      const scope = `queued-edit:test-${abandonDuringSave ? 'abandoned' : 'active'}`
      openNativeChatEditDraft(scope, { text: '', images: [] })
      let chipSeq = 0
      const dropped: string[] = []
      const resolved: [string, string][] = []
      const notices: (string | null)[] = []
      const localChips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(() => `chip-${++chipSeq}`),
        resolve: vi.fn((id, p) => {
          resolved.push([id, p])
          return true
        }),
        drop: vi.fn((id) => {
          dropped.push(id)
          return true
        }),
        attachReferences: vi.fn(() => true)
      }
      let releaseSave: ((p: string) => void) | undefined
      conversionMocks.saveConvertedImage.mockImplementationOnce(
        () => new Promise<string>((r) => {
          if (abandonDuringSave) {
            releaseSave = r
          } else {
            r('/tmp/converted/photo.jpg')
          }
        })
      )
      uploadMocks.prepare.mockResolvedValue({
        ok: true,
        target: {
          environmentId: 'env-1',
          sessionId: 'sess-1',
          expectedEnvironmentPairingRevision: 1,
          expectedEnvironmentRuntimeId: 'rt-1'
        }
      })
      uploadMocks.upload.mockImplementation(async (paths: string[]) => ({
        uploaded: paths.map((p) => ({ sourcePath: p, path: p.replace('/tmp/', '/remote/') })),
        skipped: [],
        failed: []
      }))

      const { result } = renderHook(() =>
        useNativeChatExternalAttachments({
          terminalTabId: 'tab-1',
          draftScopeKey: scope,
          structuredWorktreeId: 'repo-1::/wt',
          structuredSession: { sessionId: 'sess-1', runtimeEnvironmentId: 'env-1' },
          disabled: false,
          attachResolvedPaths: vi.fn(),
          pendingChips: localChips,
          setNotice: (next) => notices.push(next)
        })
      )
      const promise = result.current.captureExternalDrop()(['/tmp/ordinary.png', '/tmp/photo.heic'])
      if (abandonDuringSave) {
        await vi.waitFor(() => expect(releaseSave).toBeTypeOf('function'))
        closeNativeChatEditDraft(scope)
        releaseSave!('/tmp/converted/photo.jpg')
      }
      await promise
      if (!abandonDuringSave) {
        closeNativeChatEditDraft(scope)
      }
      return { dropped, resolved, notices }
    }

    try {
      const aborted = await runHookDrop(true)
      expect(uploadMocks.prepare).toHaveBeenCalledTimes(0)
      expect(uploadMocks.upload).toHaveBeenCalledTimes(0)
      expect(conversionMocks.discardConvertedImages).toHaveBeenCalledTimes(1)
      expect(conversionMocks.discardConvertedImages).toHaveBeenCalledWith(['/tmp/converted/photo.jpg'])
      expect(aborted.dropped).toEqual(['chip-1', 'chip-2'])
      expect(aborted.resolved).toHaveLength(0)
      expect(aborted.notices).toHaveLength(0)

      conversionMocks.saveConvertedImage.mockReset()
      conversionMocks.discardConvertedImages.mockClear().mockResolvedValue(undefined)
      uploadMocks.prepare.mockReset()
      uploadMocks.upload.mockReset()
      const control = await runHookDrop(false)
      expect(uploadMocks.prepare).toHaveBeenCalledTimes(1)
      expect(uploadMocks.upload).toHaveBeenCalledTimes(1)
      expect(uploadMocks.upload).toHaveBeenCalledWith(
        ['/tmp/ordinary.png', '/tmp/converted/photo.jpg'],
        expect.any(Object),
        expect.any(String)
      )
      expect(conversionMocks.discardConvertedImages).toHaveBeenCalledTimes(1)
      expect(control.dropped).toHaveLength(0)
      expect(control.resolved).toEqual([
        ['chip-1', '/remote/ordinary.png'],
        ['chip-2', '/remote/converted/photo.jpg']
      ])
    } finally {
      Reflect.set(window, 'api', prevApi)
    }
  })

  it.each(['en', 'zh'] as const)(
    '2562-4 reports both HEIC conversion and PNG upload errors through captureExternalDrop in %s',
    async (locale) => {
      i18n.addResourceBundle('en', 'translation', enLocale, true, true)
      i18n.addResourceBundle('zh', 'translation', zhLocale, true, true)
      await i18n.changeLanguage(locale)
      stubCanvasAndWorker(true)
      conversionMocks.readRuntimeFileBytes.mockResolvedValue({
        kind: 'ok',
        bytes: new Uint8Array(buildTinyHeicBytes('mif1'))
      })
      conversionMocks.discardConvertedImages.mockResolvedValue(undefined)
      const prevApi: unknown = Reflect.get(window, 'api')
      Reflect.set(window, 'api', {
        fs: {
          saveConvertedImage: conversionMocks.saveConvertedImage,
          discardConvertedImages: conversionMocks.discardConvertedImages
        }
      })
      replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])
      const scope = 'tab-1:leaf-1'
      let chipSeq = 0
      const notices: (string | null)[] = []
      const localChips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(() => `chip-${++chipSeq}`),
        resolve: vi.fn(() => true),
        drop: vi.fn(() => true),
        attachReferences: vi.fn(() => true)
      }
      uploadMocks.prepare.mockResolvedValue({
        ok: true,
        target: {
          environmentId: 'env-1',
          sessionId: 'sess-1',
          expectedEnvironmentPairingRevision: 1,
          expectedEnvironmentRuntimeId: 'rt-1'
        }
      })
      uploadMocks.upload.mockResolvedValue({
        uploaded: [],
        skipped: [],
        failed: [{ sourcePath: '/tmp/bad.png', reason: 'Upload rejected' }]
      })
      try {
        const { result } = renderHook(() =>
          useNativeChatExternalAttachments({
            terminalTabId: 'tab-1',
            draftScopeKey: scope,
            structuredWorktreeId: 'repo-1::/wt',
            structuredSession: { sessionId: 'sess-1', runtimeEnvironmentId: 'env-1' },
            disabled: false,
            attachResolvedPaths: vi.fn(),
            pendingChips: localChips,
            setNotice: (next) => notices.push(next)
          })
        )
        await result.current.captureExternalDrop()(['/tmp/bad.png', '/tmp/unsupported.heif'])
        expect(uploadMocks.upload).toHaveBeenCalledTimes(1)
        expect(uploadMocks.upload).toHaveBeenCalledWith(['/tmp/bad.png'], expect.any(Object), expect.any(String))
        const last = notices.at(-1) ?? ''
        expect(last).toContain('bad.png')
        expect(last).toContain('Upload rejected')
        expect(last).toContain('unsupported.heif')
        expect(last).toContain(locale === 'zh' ? 'PNG 或 JPEG' : 'PNG or JPEG')
      } finally {
        Reflect.set(window, 'api', prevApi)
      }
    }
  )

  it('2562-5 aborts queued 4th+ file upload when edit draft closes with window open while sparing sibling draft', async () => {
    stubCanvasAndWorker(false)
    conversionMocks.readRuntimeFileBytes.mockResolvedValue({ kind: 'ok', bytes: new Uint8Array(buildTinyHeicBytes('heic')) })
    conversionMocks.discardConvertedImages.mockResolvedValue(undefined)
    conversionMocks.saveConvertedImage.mockResolvedValue('/tmp/converted/good.HEIC.jpg')
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', { fs: { saveConvertedImage: conversionMocks.saveConvertedImage, discardConvertedImages: conversionMocks.discardConvertedImages } })
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])

    const controllers = new Map<string, AbortController>()
    const gates = new Map<string, () => void>()
    const startedByReq = new Map<string, string[]>()
    uploadMocks.prepare.mockResolvedValue({
      ok: true,
      target: { environmentId: 'env-1', sessionId: 'sess-1', expectedEnvironmentPairingRevision: 1, expectedEnvironmentRuntimeId: 'rt-1' }
    })
    uploadMocks.abort.mockImplementation((id: string) => controllers.get(id)?.abort())
    uploadMocks.upload.mockImplementation(async (paths: string[], _target: unknown, requestId?: string) => {
      const id = requestId ?? 'missing'
      const ctrl = new AbortController()
      controllers.set(id, ctrl)
      const started: string[] = []
      startedByReq.set(id, started)
      const uploaded: { sourcePath: string; path: string; sourceIndex: number }[] = []
      await mapWithConcurrencyUntilFailure(paths, AGENT_SESSION_ATTACHMENT_UPLOAD_FILE_CONCURRENCY, async (sourcePath, sourceIndex) => {
        ctrl.signal.throwIfAborted()
        started.push(sourcePath)
        await new Promise<void>((resolve) => { gates.set(`${id}:${sourcePath}`, resolve) })
        uploaded.push({ sourcePath, path: sourcePath.replace('/tmp/', '/remote/'), sourceIndex })
      })
      return { uploaded, skipped: [], failed: [] }
    })

    const runScenario = async (pathsA: string[], siblingB: boolean) => {
      controllers.clear()
      gates.clear()
      startedByReq.clear()
      uploadMocks.abort.mockClear()
      conversionMocks.discardConvertedImages.mockClear()
      const scopeA = 'queued-edit:open-win-a'
      const scopeB = 'queued-edit:open-win-b'
      openNativeChatEditDraft(scopeA, { text: '', images: [] })
      if (siblingB) {
        openNativeChatEditDraft(scopeB, { text: '', images: [] })
      }
      const makeTracker = (sessId: string, scope: string) => {
        let seq = 0
        const dropped: string[] = []
        const resolved: string[] = []
        const notices: (string | null)[] = []
        const localChips: NativeChatPendingAttachmentChips = {
          begin: vi.fn(() => `c-${++seq}`),
          resolve: vi.fn((_id, p) => {
            resolved.push(p)
            return true
          }),
          drop: vi.fn((id) => {
            dropped.push(id)
            return true
          }),
          attachReferences: vi.fn(() => true)
        }
        const hook = renderHook(() => useNativeChatExternalAttachments({
          terminalTabId: `tab-${scope}`, draftScopeKey: scope, structuredWorktreeId: 'repo-1::/wt',
          structuredSession: { sessionId: sessId, runtimeEnvironmentId: 'env-1' }, disabled: false,
          attachResolvedPaths: vi.fn(), pendingChips: localChips, setNotice: (n) => notices.push(n)
        }))
        return { dropped, resolved, notices, hook }
      }
      const a = makeTracker('sess-a', scopeA)
      const b = siblingB ? makeTracker('sess-b', scopeB) : null
      const pA = a.hook.result.current.captureExternalDrop()(pathsA)
      const bPaths = ['/tmp/b1.png', '/tmp/b2.png', '/tmp/b3.png', '/tmp/b4.png']
      const pB = b ? b.hook.result.current.captureExternalDrop()(bPaths) : Promise.resolve()

      await vi.waitFor(() => {
        expect(uploadMocks.upload).toHaveBeenCalledTimes(siblingB ? 2 : 1)
        for (const p of pathsA.slice(0, 3)) {
          expect(gates.has(`${uploadMocks.upload.mock.calls[0]?.[2]}:${p}`)).toBe(true)
        }
        if (b) {
          for (const p of bPaths.slice(0, 3)) {
            expect(gates.has(`${uploadMocks.upload.mock.calls[1]?.[2]}:${p}`)).toBe(true)
          }
        }
      })
      const reqA = uploadMocks.upload.mock.calls[0]?.[2] as string
      const reqB = b ? (uploadMocks.upload.mock.calls[1]?.[2] as string) : ''

      closeNativeChatEditDraft(scopeA)
      await vi.waitFor(() => expect(uploadMocks.abort).toHaveBeenCalledWith(reqA))
      for (const p of pathsA.slice(0, 3)) {
        gates.get(`${reqA}:${p}`)?.()
      }
      if (b) {
        for (const p of bPaths.slice(0, 3)) {
          gates.get(`${reqB}:${p}`)?.()
        }
        await vi.waitFor(() => expect(gates.has(`${reqB}:/tmp/b4.png`)).toBe(true))
        gates.get(`${reqB}:/tmp/b4.png`)?.()
      }
      await Promise.all([pA, pB])
      return { reqA, reqB, startedA: startedByReq.get(reqA) ?? [], startedB: b ? startedByReq.get(reqB) ?? [] : [], a, b }
    }

    try {
      const heicRun = await runScenario(['/tmp/1.png', '/tmp/2.png', '/tmp/3.png', '/tmp/good.heic'], false)
      expect(heicRun.startedA).toEqual(['/tmp/1.png', '/tmp/2.png', '/tmp/3.png'])
      expect(heicRun.a.dropped).toEqual(['c-1', 'c-2', 'c-3', 'c-4'])
      expect(heicRun.a.resolved).toHaveLength(0)
      expect(heicRun.a.notices).toHaveLength(0)
      expect(conversionMocks.discardConvertedImages).toHaveBeenCalledTimes(1)
      expect(conversionMocks.discardConvertedImages).toHaveBeenCalledWith(['/tmp/converted/good.HEIC.jpg'])

      uploadMocks.upload.mockClear()
      const dualRun = await runScenario(['/tmp/p1.png', '/tmp/p2.png', '/tmp/p3.png', '/tmp/p4.png'], true)
      expect(dualRun.startedA).toEqual(['/tmp/p1.png', '/tmp/p2.png', '/tmp/p3.png'])
      expect(dualRun.a.dropped).toEqual(['c-1', 'c-2', 'c-3', 'c-4'])
      expect(uploadMocks.abort).toHaveBeenCalledTimes(1)
      expect(uploadMocks.abort).not.toHaveBeenCalledWith(dualRun.reqB)
      expect(dualRun.startedB).toEqual(['/tmp/b1.png', '/tmp/b2.png', '/tmp/b3.png', '/tmp/b4.png'])
      expect(dualRun.b?.resolved).toEqual(['/remote/b1.png', '/remote/b2.png', '/remote/b3.png', '/remote/b4.png'])
      closeNativeChatEditDraft('queued-edit:open-win-b')
    } finally {
      Reflect.set(window, 'api', prevApi)
    }
  })

  it('2562-4 preserves HEIC + upload errors across Bot comment orderings, IME flush, and clears on pure success', async () => {
    stubCanvasAndWorker(true)
    conversionMocks.readRuntimeFileBytes.mockResolvedValue({ kind: 'ok', bytes: new Uint8Array(buildTinyHeicBytes('mif1')) })
    conversionMocks.discardConvertedImages.mockResolvedValue(undefined)
    const statResolvers = new Map<string, () => void>()
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', {
      fs: {
        stat: vi.fn(({ filePath }: { filePath: string }) => new Promise((r) => { statResolvers.set(filePath, () => r({ isDirectory: false })) })),
        saveConvertedImage: conversionMocks.saveConvertedImage,
        discardConvertedImages: conversionMocks.discardConvertedImages
      }
    })
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])
    uploadMocks.prepare.mockResolvedValue({
      ok: true,
      target: { environmentId: 'env-1', sessionId: 'bot-item:1', expectedEnvironmentPairingRevision: 1, expectedEnvironmentRuntimeId: 'rt-1' }
    })

    const runBotBatch = async (scope: string, mode: 'pdf-first' | 'png-first' | 'ime') => {
      statResolvers.clear()
      let uploadResolve: (() => void) | undefined
      uploadMocks.upload.mockImplementationOnce(async (paths: string[]) => {
        await new Promise<void>((r) => { uploadResolve = r })
        return { uploaded: paths.filter((p) => p.endsWith('clean.txt')).map((p) => ({ sourcePath: p, path: p })), skipped: [], failed: paths.filter((p) => p.endsWith('.pdf')).map((sourcePath) => ({ sourcePath, reason: 'Upload rejected' })) }
      })
      const notices: (string | null)[] = [], attached: string[] = [], dropped: string[] = []
      const pendingSet = new Set<string>()
      let chipSeq = 0, composing = mode === 'ime'
      const localChips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(() => {
          const id = `chip-${++chipSeq}`
          pendingSet.add(id)
          return id
        }),
        resolve: vi.fn((id, p, _c, opts) => {
          pendingSet.delete(id)
          opts?.insertReferences?.([p])
          attached.push(p)
          return true
        }),
        drop: vi.fn((id) => {
          if (!pendingSet.delete(id)) {
            return false
          }
          dropped.push(id)
          return true
        }),
        attachReferences: vi.fn((refs, opts) => {
          refs.forEach(({ id }) => pendingSet.delete(id))
          opts?.insertReferences?.([])
          return true
        })
      }
      const { result, unmount } = renderHook(() => {
        const mountedRef = useRef(true)
        const textareaRef = useRef<NativeChatComposerInput | null>(null)
        const resolved = useNativeChatResolvedPathAttachments({
          appendImageAttachments: (imgs) => attached.push(...imgs.map((i) => i.path)),
          attachmentTargetBlocked: () => false, caret: 0, disabled: false,
          isComposing: () => composing, mountedRef, noteAttachmentTargetBlocked: vi.fn(),
          setCaret: vi.fn(), setDraft: vi.fn(), setNotice: (n) => notices.push(n), textareaRef
        })
        const ext = useNativeChatExternalAttachments({
          terminalTabId: 'tab-bot', draftScopeKey: scope, structuredWorktreeId: 'repo-1::/wt',
          structuredSession: { sessionId: 'bot-item:1', runtimeEnvironmentId: 'env-1' },
          disabled: false, attachResolvedPaths: resolved.attachResolvedPaths, pendingChips: localChips,
          setNotice: (n) => notices.push(n)
        })
        return { ...resolved, ...ext }
      })

      const dropPromise = result.current.captureExternalDrop()(['/tmp/bad.heic', '/tmp/ok.png', '/tmp/bad.pdf'])
      await vi.waitFor(() => expect(statResolvers.has('/tmp/ok.png') && uploadResolve !== undefined).toBe(true))
      if (mode === 'pdf-first') {
        uploadResolve!(); await new Promise((r) => setTimeout(r, 0))
        statResolvers.get('/tmp/ok.png')!()
      } else if (mode === 'png-first') {
        statResolvers.get('/tmp/ok.png')!(); await new Promise((r) => setTimeout(r, 0))
        uploadResolve!()
      } else {
        statResolvers.get('/tmp/ok.png')!()
        uploadResolve!()
        await dropPromise
        expect(attached).toEqual([])
        composing = false
        act(() => result.current.flushPendingAttachments())
      }
      await dropPromise

      // Clean batch afterwards must clear notice again.
      const noticesBeforeClean = notices.length
      const cleanPromise = result.current.captureExternalDrop()(['/tmp/clean.png'])
      await vi.waitFor(() => expect(statResolvers.has('/tmp/clean.png')).toBe(true))
      statResolvers.get('/tmp/clean.png')!()
      await cleanPromise
      unmount()
      releaseNativeChatStagedFiles(scope)
      return { notices: notices.slice(0, noticesBeforeClean), afterClean: notices.at(-1), attached, dropped }
    }

    try {
      for (const [scope, mode] of [
        ['bot-item-comment:runtime:env-1:agent:i-1', 'pdf-first'],
        ['bot-item-comment:runtime:env-1:agent:i-2', 'png-first'],
        ['bot-group:g-1', 'ime']
      ] as const) {
        const res = await runBotBatch(scope, mode)
        expect(res.notices.at(-1)).toContain('bad.pdf')
        expect(res.notices.at(-1)).toContain('Upload rejected')
        expect(res.notices.at(-1)).toContain('bad.heic')
        if (mode === 'pdf-first') {
          const pdfIdx = res.notices.findIndex((n) => n?.includes('bad.pdf'))
          expect(pdfIdx).toBeGreaterThanOrEqual(0)
          expect(res.notices.slice(pdfIdx)).not.toContain(null)
        }
        expect(res.attached).toEqual(['/tmp/ok.png', '/tmp/clean.png'])
        expect(res.dropped).toEqual(['chip-1', 'chip-3'])
        expect(res.afterClean).toBeNull()
      }
    } finally {
      Reflect.set(window, 'api', prevApi)
    }
  })

  it('2562-4 preserves newer batch errors when older slow stat batches settle, and clears stale notices when draft refusals route inline', async () => {
    stubCanvasAndWorker(true)
    conversionMocks.readRuntimeFileBytes.mockResolvedValue({ kind: 'ok', bytes: new Uint8Array(buildTinyHeicBytes('mif1')) })
    conversionMocks.discardConvertedImages.mockResolvedValue(undefined)
    const statResolvers = new Map<string, () => void>()
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', {
      fs: {
        stat: vi.fn(({ filePath }: { filePath: string }) => {
          if (filePath.endsWith('missing.png')) {
            return Promise.reject(new Error('ENOENT: no such file or directory'))
          }
          if (filePath.includes('slow')) {
            return new Promise((r) => { statResolvers.set(filePath, () => r({ isDirectory: false })) })
          }
          return Promise.resolve({ isDirectory: false })
        }),
        saveConvertedImage: conversionMocks.saveConvertedImage,
        discardConvertedImages: conversionMocks.discardConvertedImages
      }
    })
    const scope = 'cross-batch:local-draft-1'
    openNativeChatEditDraft(scope, { text: '', images: [] })
    storeState.current = {
      tabsByWorktree: {},
      unifiedTabsByWorktree: {
        'repo-1::/wt': [{ id: 'tab-x', contentType: 'agent-session', entityId: 'sess-x', worktreeId: 'repo-1::/wt', executionHostId: 'local' }]
      }
    }
    const runHook = (draftScopeKey?: string) => {
      const notices: (string | null)[] = [], attached: string[] = []
      const pendingSet = new Set<string>()
      let chipSeq = 0
      const localChips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(() => { const id = `c-${++chipSeq}`; pendingSet.add(id); return id }),
        resolve: vi.fn((id, p, _c, opts) => { pendingSet.delete(id); opts?.insertReferences?.([p]); attached.push(p); return true }),
        drop: vi.fn((id) => pendingSet.delete(id)),
        attachReferences: vi.fn((refs, opts) => { refs.forEach(({ id }) => pendingSet.delete(id)); opts?.insertReferences?.([]); return true })
      }
      const rendered = renderHook(() => {
        const mountedRef = useRef(true)
        const textareaRef = useRef<NativeChatComposerInput | null>(null)
        const resolved = useNativeChatResolvedPathAttachments({
          appendImageAttachments: (imgs) => attached.push(...imgs.map((i) => i.path)),
          attachmentTargetBlocked: () => false, caret: 0, disabled: false, isComposing: () => false,
          mountedRef, noteAttachmentTargetBlocked: vi.fn(), setCaret: vi.fn(), setDraft: vi.fn(),
          setNotice: (n) => notices.push(n), textareaRef
        })
        return useNativeChatExternalAttachments({
          terminalTabId: 'tab-x', draftScopeKey, structuredWorktreeId: 'repo-1::/wt',
          structuredSession: { sessionId: 'sess-x', runtimeEnvironmentId: null, ...(draftScopeKey ? { attachmentStagingScope: draftScopeKey } : {}) },
          disabled: false, attachResolvedPaths: resolved.attachResolvedPaths, pendingChips: localChips,
          setNotice: (n) => notices.push(n)
        })
      })
      return { ...rendered, notices, attached }
    }
    try {
      const h1 = runHook()
      const slowDrop = h1.result.current.captureExternalDrop()(['/tmp/slow.png'])
      await vi.waitFor(() => expect(statResolvers.has('/tmp/slow.png')).toBe(true))
      await h1.result.current.captureExternalDrop()(['/tmp/new.heic'])
      statResolvers.get('/tmp/slow.png')!()
      await slowDrop
      expect(h1.attached).toEqual(['/tmp/slow.png'])
      expect(h1.notices.at(-1)).toContain('new.heic')

      const oldDrop = h1.result.current.captureExternalDrop()(['/tmp/old.heic', '/tmp/slow2.png'])
      await vi.waitFor(() => expect(statResolvers.has('/tmp/slow2.png')).toBe(true))
      await h1.result.current.captureExternalDrop()(['/tmp/new2.heic'])
      statResolvers.get('/tmp/slow2.png')!()
      await oldDrop
      expect(h1.attached).toContain('/tmp/slow2.png')
      expect(h1.notices.at(-1)).toContain('new2.heic')
      expect(h1.notices.at(-1)).not.toContain('old.heic')
      await h1.result.current.captureExternalDrop()(['/tmp/clean.png'])
      expect(h1.notices.at(-1)).toBeNull()
      h1.unmount()

      const h2 = runHook(scope)
      await h2.result.current.captureExternalDrop()(['/tmp/old3.heic'])
      expect(h2.notices.at(-1)).toContain('old3.heic')
      await h2.result.current.captureExternalDrop()(['/tmp/missing.png', '/tmp/good.png'])
      expect(h2.attached).toContain('/tmp/good.png')
      expect(getIntakeRefusals(scope)).toEqual([expect.objectContaining({ kind: 'missing', name: 'missing.png' })])
      expect(h2.notices.at(-1)).toBeNull()
      h2.unmount()
    } finally {
      closeNativeChatEditDraft(scope)
      clearIntakeRefusals(scope)
      releaseNativeChatStagedFiles(scope)
      Reflect.set(window, 'api', prevApi)
    }
  })
})
