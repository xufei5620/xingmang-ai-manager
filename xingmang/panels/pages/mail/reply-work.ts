import type { MailBlankKind, MailReplyDraft } from '../../../core/mail-contract'

/** 草稿里的一段。客户改过的字、填过的空都记在这里。 */
export type DraftPiece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'blank'; readonly blankId: string; readonly blank: MailBlankKind; readonly label: string; readonly value: string }

export type DraftState =
  | { readonly status: 'writing' }
  | { readonly status: 'ready'; readonly pieces: ReadonlyArray<DraftPiece>; readonly chineseMeaning: string | null }
  | { readonly status: 'failed'; readonly error: string }

export interface ReplyWork {
  /** 正在看哪一份草稿。 */
  readonly chosen: string | null
  /** 还没提交的那句回信要求。 */
  readonly instruction: string
  readonly drafts: Readonly<Record<string, DraftState>>
}

/**
 * 每封信写到一半的回信。放在读信那块外面：按 Esc、换一封、去看别的页面，回来还在；
 * 换账号时由接数据的那一层整个换新的。只在内存里，不存盘。
 */
export interface ReplyWorkStore {
  get(mailId: string): ReplyWork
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
