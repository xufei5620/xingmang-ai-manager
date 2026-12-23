import type { AttachmentInsertion } from '../../composer/editor/native-chat-composer-input'
import { resolveContinuedRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { translate } from '@/i18n/i18n'
import type {
  NativeChatAttachmentOwner,
  NativeChatStructuredAttachmentSession
} from './native-chat-attachment-owner'

export type NativeChatAttachmentFocusOptions = {
  focus?: boolean
  preserveNotice?: () => boolean
  canClearNotice?: () => boolean
}

export type NoticeBatchTracker = {
  nextSeq: number
  activeNoticeSeq: number
}

export function beginNoticeBatch(
  tracker: NoticeBatchTracker,
  rawSetNotice: (notice: string | null) => void,
  options?: NativeChatAttachmentFocusOptions
): {
  options: NativeChatAttachmentFocusOptions
  setNotice: (notice: string | null) => void
  reject: (notice: string | null) => boolean
} {
  const seq = (tracker.nextSeq += 1)
  const prevCanClear = options?.canClearNotice
  const setNotice = (notice: string | null): void => {
    if (seq < tracker.activeNoticeSeq) {
      return
    }
    if (notice !== null && notice !== '') {
      tracker.activeNoticeSeq = seq
    }
    rawSetNotice(notice)
  }
  return {
    options: {
      ...options,
      canClearNotice: () =>
        Boolean((prevCanClear ? prevCanClear() : true) && seq >= tracker.activeNoticeSeq)
    },
    setNotice,
    reject: (notice: string | null): boolean => {
      if (!notice) {
        return notice !== null
      }
      setNotice(notice)
      return true
    }
  }
}

export function shouldKeepResolvedBatchNotice(
  batches: readonly {
    paths: readonly Pick<NativeChatAttachmentFocusOptions, 'preserveNotice' | 'canClearNotice'>[]
  }[]
): boolean {
  const ownFailure = batches.some((b) => b.paths.some((p) => p.preserveNotice?.()))
  const allStale =
    batches.length > 0 && batches.every((b) => b.paths.some((p) => p.canClearNotice?.() === false))
  return ownFailure || allStale
}

export function withPreserveNotice(
  options: NativeChatAttachmentFocusOptions | undefined,
  preserveNotice: (() => boolean) | undefined
): NativeChatAttachmentFocusOptions | undefined {
  if (!preserveNotice) {
    return options
  }
  const prev = options?.preserveNotice
  return { ...options, preserveNotice: () => Boolean(prev?.() || preserveNotice()) }
}

export function stripPreserveNotice(
  options: NativeChatAttachmentFocusOptions | undefined
): NativeChatAttachmentFocusOptions | undefined {
  if (!options?.preserveNotice && !options?.canClearNotice) {
    return options
  }
  const { preserveNotice: _, canClearNotice: __, ...rest } = options
  return Object.keys(rest).length > 0 ? rest : undefined
}

export function addAbandonListener(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export type NativeChatResolvedPathOperation = {
  apply: (
    insertReferences: ((paths: string[], placements?: AttachmentInsertion[]) => void) | null
  ) => boolean
  cancel: () => void
}

export type NativeChatResolvedPathOptions = NativeChatAttachmentFocusOptions & {
  operation?: NativeChatResolvedPathOperation
  /** Revalidates the destination without granting workspace-file provenance. */
  destinationIsCurrent?: () => boolean
  /** Revalidates internal path ownership when an IME-delayed attachment is applied. */
  targetOwnerIsCurrent?: () => boolean
}

export function nativeChatWorkspaceAttachmentMismatchNotice(): string {
  return translate(
    'components.native-chat.composer.workspaceAttachmentMismatch',
    'Files can only be attached to their source workspace.'
  )
}

/** Unknown ownership cannot prove an attachment still targets the captured destination. */
export function nativeChatAttachmentOwnerUnchanged(
  captured: NativeChatAttachmentOwner,
  current: NativeChatAttachmentOwner
): boolean {
  if (captured.kind === 'runtime-session' && current.kind === 'runtime-session') {
    return (
      captured.environmentId === current.environmentId &&
      captured.sessionId === current.sessionId &&
      resolveContinuedRuntimeEnvironmentRevision(
        captured.environmentId,
        captured.pairingRevision
      ) === current.pairingRevision
    )
  }
  if (captured.kind === 'remote' && current.kind === 'remote') {
    // Why: a file saved on one server or worktree is unreadable from another.
    return (
      captured.clipboardImageEnvironmentId === current.clipboardImageEnvironmentId &&
      captured.staging?.environmentId === current.staging?.environmentId &&
      captured.staging?.worktreeId === current.staging?.worktreeId &&
      captured.staging?.executionHostId === current.staging?.executionHostId
    )
  }
  return captured.kind === current.kind && captured.kind !== 'not-ready'
}

export type ComposerWorkspace = {
  structuredWorktreeId?: string
  terminalTabId: string
  structuredSession?: NativeChatStructuredAttachmentSession
}

export function isSameComposerWorkspace(
  captured: ComposerWorkspace,
  current: ComposerWorkspace
): boolean {
  return (
    captured.structuredWorktreeId === current.structuredWorktreeId &&
    captured.terminalTabId === current.terminalTabId &&
    captured.structuredSession?.sessionId === current.structuredSession?.sessionId &&
    captured.structuredSession?.runtimeEnvironmentId ===
      current.structuredSession?.runtimeEnvironmentId
  )
}
