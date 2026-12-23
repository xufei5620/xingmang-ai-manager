// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const uploadMocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  upload: vi.fn(),
  abort: vi.fn()
}))
vi.mock('../uploads/native-chat-session-attachment-upload', () => ({
  prepareNativeChatSessionAttachmentUpload: uploadMocks.prepare,
  uploadNativeChatSessionAttachmentPaths: uploadMocks.upload,
  abortNativeChatSessionAttachmentUpload: uploadMocks.abort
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

import { NATIVE_FILE_DROP_MAX_PATHS } from '../../../../../../shared/file-import/native-file-drop'
import { replaceRuntimeEnvironmentRevisions } from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import type { NativeChatComposerInput } from '../../composer/editor/native-chat-composer-input'
import { closeNativeChatEditDraft } from '../../drafts/native-chat-composer-draft-memory'
import { openNativeChatEditDraft } from '../../drafts/native-chat-composer-draft-store'
import { releaseNativeChatStagedFiles } from '../../drafts/native-chat-draft-attachment-staging'
import { stripPreserveNotice } from '../uploads/native-chat-resolved-path-ownership'
import { clearIntakeRefusals } from '../uploads/native-chat-upload-refusal-copy'
import type { NativeChatPendingAttachmentChips } from './native-chat-session-attachment-drop'
import { useNativeChatExternalAttachments } from './use-native-chat-external-attachments'
import { useNativeChatResolvedPathAttachments } from './use-native-chat-resolved-path-attachments'

describe('useNativeChatExternalAttachments (IME composition notice preservation)', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('2562-4 preserves fail/limit notices when non-image references flush after IME composition settles and clears on pure success', async () => {
    const scope = 'edit-session:ime-2562-4'
    const prevApi: unknown = Reflect.get(window, 'api')
    Reflect.set(window, 'api', { fs: { stat: vi.fn(async () => ({ isDirectory: false })) } })
    openNativeChatEditDraft(scope, { text: '', images: [] })
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 1 }])
    uploadMocks.prepare.mockResolvedValue({
      ok: true,
      target: {
        environmentId: 'env-1',
        sessionId: 'bot-item:1',
        expectedEnvironmentPairingRevision: 1,
        expectedEnvironmentRuntimeId: 'rt-1'
      }
    })
    let slowUploadResolve: (() => void) | undefined
    uploadMocks.upload.mockImplementation(async (paths: string[]) => {
      if (paths.some((p) => p.includes('ok-slow'))) {
        await new Promise<void>((resolve) => {
          slowUploadResolve = resolve
        })
      }
      return {
        uploaded: paths.filter((p) => p.endsWith('.txt')).map((p) => ({ sourcePath: p, path: p })),
        skipped: [],
        failed: paths
          .filter((p) => p.endsWith('.pdf'))
          .map((sourcePath) => ({ sourcePath, reason: 'Upload rejected' }))
      }
    })

    let canClear = true
    const keepCanClear = stripPreserveNotice({
      focus: false,
      preserveNotice: () => true,
      canClearNotice: () => canClear
    })
    expect(keepCanClear?.preserveNotice).toBeUndefined()
    expect(keepCanClear?.canClearNotice?.()).toBe(true)
    canClear = false
    expect(keepCanClear?.canClearNotice?.()).toBe(false)

    const notices: (string | null)[] = []
    let draft = ''
    let composing = true
    let chipSeq = 0
    const pendingSet = new Set<string>()
    const { result, unmount } = renderHook(() => {
      const mountedRef = useRef(true)
      const textareaRef = useRef<NativeChatComposerInput | null>(null)
      const resolved = useNativeChatResolvedPathAttachments({
        appendImageAttachments: () => {},
        attachmentTargetBlocked: () => false,
        caret: 0,
        disabled: false,
        isComposing: () => composing,
        mountedRef,
        noteAttachmentTargetBlocked: vi.fn(),
        setCaret: vi.fn(),
        setDraft: (updater) => {
          draft = updater(draft)
        },
        setNotice: (n) => notices.push(n),
        textareaRef
      })
      const chips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(() => {
          const id = `ime-chip-${++chipSeq}`
          pendingSet.add(id)
          return id
        }),
        resolve: vi.fn((id, p, c, opts) => {
          pendingSet.delete(id)
          resolved.attachResolvedPaths([p], c, { ...opts, focus: false })
          return true
        }),
        drop: vi.fn((id) => pendingSet.delete(id)),
        attachReferences: vi.fn((refs, opts) => {
          refs.forEach(({ id }) => pendingSet.delete(id))
          resolved.attachResolvedPaths(
            refs.map((r) => r.path),
            undefined,
            { ...opts, focus: false }
          )
          return true
        })
      }
      const ext = useNativeChatExternalAttachments({
        terminalTabId: 'tab-bot',
        draftScopeKey: scope,
        structuredWorktreeId: 'repo-1::/wt',
        structuredSession: { sessionId: 'bot-item:1', runtimeEnvironmentId: 'env-1' },
        disabled: false,
        attachResolvedPaths: resolved.attachResolvedPaths,
        pendingChips: chips,
        setNotice: (n) => notices.push(n)
      })
      return { ...resolved, ...ext }
    })

    const countOf = (needle: string): number => (draft.match(new RegExp(needle, 'g')) ?? []).length

    try {
      // 1) Clean non-image batch queued during IME -> failing upload during IME -> IME flush preserves fail notice.
      await result.current.captureExternalDrop()(['/tmp/ok-first.txt'])
      await result.current.captureExternalDrop()(['/tmp/bad-after.pdf'])
      expect(pendingSet.size).toBe(0)
      expect(notices.at(-1)).toContain('bad-after.pdf')
      composing = false
      act(() => result.current.flushPendingAttachments())
      expect(countOf('ok-first\\.txt')).toBe(1)
      expect(pendingSet.size).toBe(0)
      expect(notices.at(-1)).toContain('bad-after.pdf')

      // 2) Slow clean batch started BEFORE failing upload finishes AFTER failure -> IME flush still preserves fail notice.
      composing = true
      const slowDrop = result.current.captureExternalDrop()(['/tmp/ok-slow.txt'])
      await vi.waitFor(() => expect(slowUploadResolve).toBeTypeOf('function'))
      await result.current.captureExternalDrop()(['/tmp/bad-before-slow.pdf'])
      slowUploadResolve!()
      await slowDrop
      expect(pendingSet.size).toBe(0)
      composing = false
      act(() => result.current.flushPendingAttachments())
      expect(countOf('ok-slow\\.txt')).toBe(1)
      expect(pendingSet.size).toBe(0)
      expect(notices.at(-1)).toContain('bad-before-slow.pdf')

      // 3) Clean non-image batch during IME -> >256-path refusal during IME -> IME flush preserves limit notice.
      composing = true
      await result.current.captureExternalDrop()(['/tmp/ok-third.txt'])
      const tooMany = Array.from(
        { length: NATIVE_FILE_DROP_MAX_PATHS + 1 },
        (_, i) => `/tmp/over-${i}.txt`
      )
      await result.current.captureExternalDrop()(tooMany)
      const limitNotice = notices.at(-1)
      expect(limitNotice).not.toBeNull()
      expect(pendingSet.size).toBe(0)
      composing = false
      act(() => result.current.flushPendingAttachments())
      expect(countOf('ok-third\\.txt')).toBe(1)
      expect(pendingSet.size).toBe(0)
      expect(notices.at(-1)).toBe(limitNotice)

      // 4) Pure clean non-image batch during IME with no subsequent error clears stale notice on flush.
      composing = true
      await result.current.captureExternalDrop()(['/tmp/ok-pure.txt'])
      expect(pendingSet.size).toBe(0)
      composing = false
      act(() => result.current.flushPendingAttachments())
      expect(countOf('ok-pure\\.txt')).toBe(1)
      expect(pendingSet.size).toBe(0)
      expect(notices.at(-1)).toBeNull()
      unmount()
    } finally {
      closeNativeChatEditDraft(scope)
      clearIntakeRefusals(scope)
      releaseNativeChatStagedFiles(scope)
      Reflect.set(window, 'api', prevApi)
    }
  })
})
