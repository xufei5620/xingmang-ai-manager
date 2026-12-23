// @vitest-environment happy-dom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError } }))
const uploadMocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  upload: vi.fn()
}))
const conversionMocks = vi.hoisted(() => ({
  readRuntimeFileBytes: vi.fn(),
  saveConvertedImage: vi.fn(),
  discardConvertedImages: vi.fn()
}))
vi.mock('../uploads/native-chat-session-attachment-upload', () => ({
  prepareNativeChatSessionAttachmentUpload: uploadMocks.prepare,
  uploadNativeChatSessionAttachmentPaths: uploadMocks.upload,
  abortNativeChatSessionAttachmentUpload: vi.fn()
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
import {
  clearDraftMemoryForTests,
  closeNativeChatEditDraft
} from '../../drafts/native-chat-composer-draft-memory'
import { openNativeChatEditDraft } from '../../drafts/native-chat-composer-draft-store'
import {
  hasNativeChatStagedFiles,
  releaseNativeChatStagedFiles
} from '../../drafts/native-chat-draft-attachment-staging'
import { replaceRuntimeEnvironmentRevisions } from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import {
  handleAgentImageConvertMessage,
  type AgentImageConvertResponse
} from './conversion/agent-image-convert.worker'
import { useNativeChatExternalAttachments } from './use-native-chat-external-attachments'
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
        undefined
      )
    } finally {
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
        expect.any(Object)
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
        expect(uploadMocks.upload).toHaveBeenCalledWith(['/tmp/bad.png'], expect.any(Object))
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
})
