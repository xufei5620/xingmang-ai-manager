import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, SafeDataReadLimitError,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { ChatDomainService, ChatDraft, ChatDraftExtra, ChatDraftOwner, ChatSaveDraftResult } from '../ui-bridge/core/chat-contract'
import { checkFields, failure, reject, ServiceFault, validId, type ChatScope } from './service-scope'

// What the customer typed and has not sent, one small file for each account.
// This process holds the newest words and writes them down itself, so signing
// out, switching accounts and closing the app never wait for the window.

const label = '未发送的文字'
const maximumTextLength = 200_000
const maximumDrafts = 500
const maximumExtras = 64
const maximumBytes = 8 * 1024 * 1024
/** While somebody types, once a second is enough. */
const typingDelay = 1_000
/** Words that were sent or deleted must not come back after a crash. Long enough for a move from one box to another to be one write. */
const settledDelay = 50
/** A full disk may get room again without another word being typed. */
const retryDelay = 10_000
/** Another program looking at the file is done in a moment, as a rule. */
const readAttempts = 4
const readDelay = 100

export interface NativeChatDrafts {
  /** Throws while the file is there and cannot be read. Nothing is written then: nobody knows what would be replaced. */
  read(owner: ChatDraftOwner): Promise<ChatDraft[]>
  /**
   * Answers once it has been written, or could not be. Without room nothing of
   * it is kept: half of a text is worse than being told.
   */
  save(owner: ChatDraftOwner, draft: ChatDraft): Promise<ChatSaveDraftResult>
  /** Without numbers, those of every conversation. The home page keeps its words. */
  forget(owner: ChatDraftOwner, conversationIds?: readonly string[]): Promise<void>
  /** Resolves once everything is on the disk, or cannot be put there. */
  flush(): Promise<void>
}

interface Entry {
  readonly draft: ChatDraft
  readonly json: string
  readonly bytes: number
}

interface Shelf {
  readonly file: string
  readonly entries: Map<string | null, Entry>
  written: string
  /** Counts the times words were sent or deleted, and how far the file has followed. */
  settled: number
  writtenSettled: number
  timer: NodeJS.Timeout | null
  due: number
  writing: Promise<void>
  /** Those who want to know how the next write ends. */
  waiting: ((written: boolean) => void)[]
}

/** What it was and what the customer calls it. Where it is must not be in here. */
function toExtra({ kind, name }: ChatDraftExtra): ChatDraftExtra {
  const own = name.split(/[\\/]/).at(-1) ?? ''
  return { kind, name: redactSecretPatterns(own).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 120) }
}

function pack({ conversationId, text, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats }: ChatDraft): Entry {
  const draft = {
    conversationId, text, ...(extras?.length ? { extras: extras.map(toExtra) } : {}),
    ...(unconfirmedText ? {
      unconfirmedText, ...(unconfirmedExtras?.length ? { unconfirmedExtras: unconfirmedExtras.map(toExtra) } : {}), ...(unconfirmedRepeats ? { unconfirmedRepeats } : {}),
    } : {}),
  }
  const json = JSON.stringify(draft)
  return { draft, json, bytes: Buffer.byteLength(json) + 1 }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maximumTextLength
}

function isExtras(value: unknown): value is ChatDraftExtra[] | undefined {
  return value === undefined || (Array.isArray(value) && value.length <= maximumExtras && value.every(item => isRecord(item)
    && (item.kind === 'attachment' || item.kind === 'skill' || item.kind === 'folder') && typeof item.name === 'string' && item.name.length <= 1_024))
}

function isCount(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

function parseDraft(value: unknown): ChatDraft | null {
  if (!isRecord(value)) return null
  const { conversationId, text, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats } = value
  if ((conversationId !== null && !validId(conversationId)) || !isText(text) || !isExtras(extras)
    || (unconfirmedText !== undefined && !isText(unconfirmedText)) || !isExtras(unconfirmedExtras) || !isCount(unconfirmedRepeats)) return null
  return { conversationId, text, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats }
}

function parse(content: string | null): ChatDraft[] {
  if (content === null) return []
  try {
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.drafts)) return []
    return value.drafts.slice(0, maximumDrafts).map(parseDraft).filter(draft => draft !== null)
  } catch {
    return []
  }
}

function encode({ entries }: Pick<Shelf, 'entries'>): string {
  return entries.size ? `{"version":1,"drafts":[${[...entries.values()].map(({ json }) => json).join(',')}]}\n` : ''
}

/** Null when there is nothing, or nothing that could ever be read. */
async function readFile(file: string): Promise<string | null> {
  for (let attempt = 1; ; attempt += 1) {
    if (findReparseComponent(file)) return null
    try {
      return await readSafeUtf8File(file, label, maximumBytes)
    } catch (error) {
      if (error instanceof SafeDataReadLimitError) return null
      if (attempt === readAttempts) {
        // The system said no (in use, not allowed, a faulty disk). Anything else is about what the file is.
        if (error instanceof Error && 'code' in error) throw error
        return null
      }
    }
    await new Promise(resolve => { setTimeout(resolve, readDelay) })
  }
}

export function createNativeChatDrafts(root: string): NativeChatDrafts {
  const shelves = new Map<string, Promise<Shelf>>()

  async function load(file: string): Promise<Shelf> {
    const entries = new Map(parse(await readFile(file)).map(draft => [draft.conversationId, pack(draft)]))
    return { file, entries, written: encode({ entries }), settled: 0, writtenSettled: 0, timer: null, due: 0, writing: Promise.resolve(), waiting: [] }
  }

  function open({ siteId, userId }: ChatDraftOwner): Promise<Shelf> {
    const file = path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'drafts.json')
    const known = shelves.get(file)
    if (known) return known
    const opened = load(file)
    shelves.set(file, opened)
    opened.catch(() => shelves.delete(file))
    return opened
  }

  async function store({ file }: Shelf, content: string): Promise<void> {
    if (findReparseComponent(file)) throw new Error('redirected')
    if (content) {
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, content, label)
    } else if (assertSafeDataFile(file, label)) await removeSafeDataFile(file, label)
  }

  async function put(shelf: Shelf, content: string, settled: number): Promise<boolean> {
    try {
      if (content !== shelf.written) await store(shelf, content)
      shelf.written = content
      shelf.writtenSettled = settled
      return true
    } catch {
      return false
    }
  }

  function write(shelf: Shelf): Promise<void> {
    if (shelf.timer) clearTimeout(shelf.timer)
    shelf.timer = null
    shelf.writing = shelf.writing.then(async () => {
      const waiting = shelf.waiting.splice(0)
      const { settled } = shelf
      const written = await put(shelf, encode(shelf), settled)
      if (!written) {
        // The words are still held here. The next change tries again, and so does leaving.
        // What is in the file may have been sent, and would be offered to be paid for
        // again after a restart. Taking a file away needs no room on the disk.
        if (settled !== shelf.writtenSettled) await put(shelf, '', settled)
        schedule(shelf, retryDelay)
      }
      for (const tell of waiting) tell(written)
    })
    return shelf.writing
  }

  /** The first change starts the clock and later ones do not push it back, or steady typing would never be written. */
  function schedule(shelf: Shelf, delay: number): void {
    const due = Date.now() + delay
    if (shelf.timer && shelf.due <= due) return
    if (shelf.timer) clearTimeout(shelf.timer)
    shelf.due = due
    shelf.timer = setTimeout(() => void write(shelf), delay)
    shelf.timer.unref()
  }

  return {
    read: async owner => [...(await open(owner)).entries.values()].map(({ draft }) => draft),
    async save(owner, draft) {
      const shelf = await open(owner)
      const { entries } = shelf
      const next = draft.text.trim() || draft.unconfirmedText ? pack(draft) : null
      entries.delete(draft.conversationId)
      const used = [...entries.values()].reduce((sum, { bytes }) => sum + bytes, 64)
      const fits = !next || (entries.size < maximumDrafts && used + next.bytes <= maximumBytes)
      if (next && fits) entries.set(draft.conversationId, next)
      const typing = next && fits && !draft.unconfirmedText
      if (!typing) shelf.settled += 1
      const written = new Promise<boolean>(resolve => { shelf.waiting.push(resolve) })
      schedule(shelf, typing ? typingDelay : settledDelay)
      if (!fits) return { kept: false, problem: 'no-room' }
      return await written ? { kept: true } : { kept: false, problem: 'not-written' }
    },
    async forget(owner, conversationIds) {
      const shelf = await open(owner).catch(() => null)
      // Words of a conversation that is gone are never shown to anybody.
      if (!shelf) return
      for (const id of conversationIds ?? [...shelf.entries.keys()]) if (id !== null) shelf.entries.delete(id)
      shelf.settled += 1
      schedule(shelf, settledDelay)
    },
    async flush() {
      await Promise.all([...shelves.values()].map(opened => opened.then(write, () => undefined)))
    },
  }
}

export function createDraftMethods(scope: ChatScope, drafts?: NativeChatDrafts): Pick<ChatDomainService, 'listDrafts' | 'saveDraft'> {
  return {
    listDrafts: () => scope.scoped(async ({ siteId, userId }) => {
      if (!drafts) reject('UNSUPPORTED')
      const owner = { siteId, userId }
      return { owner, maxTextLength: maximumTextLength, drafts: await drafts.read(owner).catch(() => reject('CONVERSATION_READ_FAILED')) }
    }),
    // Goes by whose words they are and not by the login of the moment. Somebody
    // whose login has run out is still typing into their own page; once another
    // person has come in, words of the last one are refused, however late they arrive.
    async saveDraft(input) {
      try {
        checkFields(input, ['owner', 'conversationId', 'text', 'extras', 'unconfirmedText', 'unconfirmedExtras', 'unconfirmedRepeats'])
        checkFields(input.owner, ['siteId', 'userId'])
        const draft = parseDraft(input) ?? reject('INVALID_INPUT')
        if (!drafts) reject('UNSUPPORTED')
        const owner = scope.getOwner()
        if (!owner || owner.siteId !== input.owner.siteId || owner.userId !== input.owner.userId) reject('ACCOUNT_SWITCHED')
        return { ok: true, data: await drafts.save(owner, draft) }
      } catch (error) {
        return { ok: false, error: error instanceof ServiceFault ? error.detail : failure('BACKEND_GUARD_BLOCKED') }
      }
    },
  }
}
