import type { MailBlankKind, MailReplyDraft, MailTranslation } from '../../../core/mail-contract'
import { draftKey } from './mail-view'

/** 草稿里的一段。客户改过的字、填过的空都记在这里。 */
export type DraftPiece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'blank'; readonly blankId: string; readonly blank: MailBlankKind; readonly label: string; readonly value: string }

interface ReadyDraft {
  readonly status: 'ready'
  readonly pieces: ReadonlyArray<DraftPiece>
  readonly chineseMeaning: string | null
  /** 只记有手改的那几份。切换草稿、看另一封信后回来仍能认出原稿。 */
  readonly editedFrom?: ReadonlyArray<DraftPiece>
}

export type DraftState =
  | { readonly status: 'writing' }
  | ReadyDraft
  | { readonly status: 'failed'; readonly error: string }

export interface ReplyWork {
  /** 正在看哪一份草稿。 */
  readonly chosen: string | null
  /** 上一次提交的是哪一份。切去看旧稿不能把进度和失败提示也切走。 */
  readonly requested?: string
  /** 还没提交的那句回信要求。 */
  readonly instruction: string
  readonly drafts: Readonly<Record<string, DraftState>>
  /** 换页后新读到的正文可能比翻译先回来。两页共用这一份进度和结果。 */
  readonly translation?:
    | { readonly status: 'translating' }
    | { readonly status: 'ready'; readonly value: MailTranslation }
    | { readonly status: 'failed'; readonly error: string }
}

export function requestedDraft(work: ReplyWork): DraftState | undefined {
  return work.requested === undefined ? undefined : work.drafts[work.requested]
}

export function readyDraft(draft: MailReplyDraft): ReadyDraft {
  return { status: 'ready', pieces: toDraftPieces(draft), chineseMeaning: draft.chineseMeaning }
}

/** 没提交的要求、手改过还没复制走的草稿。改回原样的不算。 */
function hasReplyDraft({ instruction, drafts }: ReplyWork): boolean {
  if (instruction.trim() && drafts[draftKey({ instruction })]?.status !== 'ready') return true
  return Object.values(drafts).some((draft) => draft.status === 'ready' && draft.editedFrom !== undefined)
}

export function editDraft(draft: ReadyDraft, pieces: ReadonlyArray<DraftPiece>): ReadyDraft {
  const original = draft.editedFrom ?? draft.pieces
  // 不能只比复制出来的字。整段删掉，和留着一个没填的空，复制出来一样。
  const restored = pieces.length === original.length && pieces.every((piece, index) => {
    const before = original[index]
    return piece.kind === 'text' ? before?.kind === 'text' && piece.text === before.text
      : before?.kind === 'blank' && piece.blankId === before.blankId && piece.value === before.value
  })
  return restored ? { status: 'ready', pieces: original, chineseMeaning: draft.chineseMeaning } : { ...draft, pieces, editedFrom: original }
}

/** 剪贴板回话时可能已经换稿、改字或断开邮箱。只认当时交出去的那一版。 */
export function confirmCopiedReply(work: ReplyWork, key: string, pieces: ReadonlyArray<DraftPiece>): ReplyWork {
  const draft = work.drafts[key]
  if (draft?.status !== 'ready' || !draft.editedFrom || draft.pieces !== pieces) return work
  const copied: ReadyDraft = { status: 'ready', pieces, chineseMeaning: draft.chineseMeaning }
  return { ...work, drafts: { ...work.drafts, [key]: copied } }
}

/** 提醒覆盖这封信的所有手改稿，尚在生成的另一份和下一句要求仍归原处。 */
export function discardReplyEdits(work: ReplyWork): ReplyWork {
  const drafts = { ...work.drafts }
  for (const [key, draft] of Object.entries(drafts)) {
    if (draft.status === 'ready' && draft.editedFrom) drafts[key] = editDraft(draft, draft.editedFrom)
  }
  return { ...work, drafts }
}

/** 只收这封信的存稿。要求里的重复空格和生成时一样只算一个。 */
export function savedDraftsFor(mailId: string, drafts?: readonly MailReplyDraft[]): Readonly<Record<string, DraftState>> {
  const saved: Record<string, DraftState> = {}
  for (const draft of drafts ?? []) {
    if (draft.mailId === mailId) saved[draftKey(draft.source)] = readyDraft(draft)
  }
  return saved
}

/**
 * 每封信写到一半的回信。放在读信那块外面：按 Esc、换一封、去看别的页面，回来还在；
 * 换账号时由接数据的那一层整个换新的。只在内存里，不存盘。
 */
export interface ReplyWorkStore {
  get(mailId: string): ReplyWork
  hasDraft(): boolean
  change(mailId: string, edit: (work: ReplyWork) => ReplyWork): void
  /** 断开邮箱以后只留这几封的，别的连同写到一半的字一起清掉。 */
  retain(mailIds: ReadonlySet<string>): void
  subscribe(listener: () => void): () => void
}

const untouched: ReplyWork = { chosen: null, instruction: '', drafts: {} }

export function createReplyWorkStore(): ReplyWorkStore {
  const works = new Map<string, ReplyWork>()
  const listeners = new Set<() => void>()
  function publish(): void {
    for (const listener of [...listeners]) listener()
  }
  return {
    get: (mailId) => works.get(mailId) ?? untouched,
    hasDraft: () => [...works.values()].some(hasReplyDraft),
    change(mailId, edit) {
      works.set(mailId, edit(works.get(mailId) ?? untouched))
      publish()
    },
    retain(mailIds) {
      for (const mailId of works.keys()) if (!mailIds.has(mailId)) works.delete(mailId)
      publish()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function toDraftPieces(draft: MailReplyDraft): ReadonlyArray<DraftPiece> {
  return draft.parts.map((part) => part.kind === 'text' ? part : { ...part, value: '' })
}

export function readDraft(pieces: ReadonlyArray<DraftPiece>): { text: string; missing: ReadonlyArray<string> } {
  return {
    text: pieces.map((piece) => piece.kind === 'text' ? piece.text : piece.value.trim()).join('').trim(),
    missing: pieces.flatMap((piece) => piece.kind === 'blank' && !piece.value.trim() ? [piece.label] : []),
  }
}
