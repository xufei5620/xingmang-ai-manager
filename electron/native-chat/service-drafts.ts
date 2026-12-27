import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, SafeDataReadLimitError,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { ChatDomainService, ChatDraft, ChatDraftExtra, ChatDraftOwner, ChatSaveDraftResult } from '../ui-bridge/core/chat-contract'
import { checkFields, failure, reject, ServiceFault, validId, type ChatScope } from './service-scope'

// What the customer typed and has not sent, one small file for each conversation
// and one for the home page. Letting go of words that were sent takes a file
// away, which needs no room on the disk and touches nobody else's words.
// This process holds the newest words and writes them down itself, so signing
// out, switching accounts and closing the app never wait for the window.

const label = '未发送的文字'
const maximumTextLength = 200_000
const maximumDrafts = 500
const maximumExtras = 64
const maximumBytes = 8 * 1024 * 1024
/** While somebody types, once a second is enough. */
const typingDelay = 1_000
/** Words that were sent or deleted must not come back after a crash. */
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

interface Slot {
  readonly file: string
  /** The newest words, null without any. */
  entry: Entry | null
  /** What is in the file, null without one. Undefined for a file that says nothing useful. */
  written: string | null | undefined
  /** What is in the file was sent or deleted since, and must not be offered to be paid for again. */
  settled: boolean
  timer: NodeJS.Timeout | null
  due: number
  writing: Promise<void>
  /** Those who want to know how the next write ends. */
  waiting: (() => void)[]
}

interface Shelf {
  readonly folder: string
  readonly slots: Map<string | null, Slot>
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

function parse(content: string | null): ChatDraft | null {
  if (content === null) return null
  try {
    const value: unknown = JSON.parse(content)
    return isRecord(value) && value.version === 1 ? parseDraft(value.draft) : null
  } catch {
    return null
  }
}

function fileNameOf(conversationId: string | null): string {
  return conversationId === null ? 'home.json' : `talk-${conversationId}.json`
}

/** Undefined for a file that is none of these. */
function conversationOf(fileName: string): string | null | undefined {
  if (fileName === fileNameOf(null)) return null
  const id = /^talk-(.+)\.json$/.exec(fileName)?.[1]
  return validId(id) ? id : undefined
}

function contentOf({ entry }: Slot): string | null {
  return entry && `{"version":1,"draft":${entry.json}}\n`
}

function createSlot(folder: string, conversationId: string | null): Slot {
  return { file: path.join(folder, fileNameOf(conversationId)), entry: null, written: null, settled: false, timer: null, due: 0, writing: Promise.resolve(), waiting: [] }
}

/** Null when there is nothing, or nothing that could ever be read. */
async function readFile(file: string, limit: number): Promise<string | null> {
  for (let attempt = 1; ; attempt += 1) {
    if (findReparseComponent(file)) return null
    try {
      return await readSafeUtf8File(file, label, limit)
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

async function listFiles(folder: string): Promise<string[]> {
  if (findReparseComponent(folder)) return []
  try {
    return await fs.promises.readdir(folder)
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return []
    throw error
  }
}

async function store(file: string, content: string | null): Promise<void> {
  if (findReparseComponent(file)) throw new Error('redirected')
  if (content !== null) {
    ensureSafeDataDirectory(path.dirname(file), label)
    await writeAtomicSafeUtf8File(file, content, label)
  } else if (assertSafeDataFile(file, label)) await removeSafeDataFile(file, label)
}

async function put(slot: Slot, content: string | null): Promise<boolean> {
  try {
    if (content !== slot.written) await store(slot.file, content)
    slot.written = content
    return true
  } catch {
    return false
  }
}

export function createNativeChatDrafts(root: string): NativeChatDrafts {
  const shelves = new Map<string, Promise<Shelf>>()

  async function load(folder: string): Promise<Shelf> {
    const slots = new Map<string | null, Slot>()
    let used = 0
    for (const name of (await listFiles(folder)).filter(name => conversationOf(name) !== undefined).slice(0, maximumDrafts)) {
      const conversationId = conversationOf(name) ?? null
      const slot = createSlot(folder, conversationId)
      const draft = parse(await readFile(slot.file, Math.max(1, maximumBytes - used)))
      const entry = draft?.conversationId === conversationId ? pack(draft) : null
      used += entry?.bytes ?? 0
      slots.set(conversationId, { ...slot, entry, written: entry ? contentOf({ ...slot, entry }) : undefined })
    }
    return { folder, slots }
  }

  function open({ siteId, userId }: ChatDraftOwner): Promise<Shelf> {
    const folder = path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'drafts')
    const known = shelves.get(folder)
    if (known) return known
    const opened = load(folder)
    shelves.set(folder, opened)
    opened.catch(() => shelves.delete(folder))
    return opened
  }

  function slotOf({ folder, slots }: Shelf, conversationId: string | null): Slot {
    const known = slots.get(conversationId)
    if (known) return known
    const slot = createSlot(folder, conversationId)
    slots.set(conversationId, slot)
    return slot
  }

  function write(slot: Slot): Promise<void> {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.writing = slot.writing.then(async () => {
      const waiting = slot.waiting.splice(0)
      const { settled } = slot
      const content = contentOf(slot)
      slot.settled = false
      // A file nobody could read may be from a newer version. It stays until there is something to put in its place.
      let done = (content === null && slot.written === undefined && !settled) || await put(slot, content)
      if (!done && settled) {
        // Taking the old words away needs no room on the disk, and makes some.
        const removed = await put(slot, null)
        if (!removed) slot.settled = true
        done = removed && await put(slot, content)
      }
      // The words are still held here. The next change tries again, and so does leaving.
      if (!done) schedule(slot, retryDelay)
      for (const tell of waiting) tell()
    })
    return slot.writing
  }

  /** The first change starts the clock and later ones do not push it back, or steady typing would never be written. */
  function schedule(slot: Slot, delay: number): void {
    const due = Date.now() + delay
    if (slot.timer && slot.due <= due) return
    if (slot.timer) clearTimeout(slot.timer)
    slot.due = due
    slot.timer = setTimeout(() => void write(slot), delay)
    slot.timer.unref()
  }

  return {
    read: async owner => [...(await open(owner)).slots.values()].flatMap(({ entry }) => entry ? [entry.draft] : []),
    async save(owner, draft) {
      const shelf = await open(owner)
      const slot = slotOf(shelf, draft.conversationId)
      const next = draft.text.trim() || draft.unconfirmedText ? pack(draft) : null
      const others = [...shelf.slots.values()].flatMap(({ entry }) => entry && entry !== slot.entry ? [entry.bytes] : [])
      const fits = !next || (others.length < maximumDrafts && others.reduce((sum, bytes) => sum + bytes, next.bytes) <= maximumBytes)
      const settles = !next || !fits || next.draft.unconfirmedText !== slot.entry?.draft.unconfirmedText
      slot.entry = fits ? next : null
      if (settles) slot.settled = true
      const written = new Promise<void>(resolve => { slot.waiting.push(resolve) })
      schedule(slot, settles ? settledDelay : typingDelay)
      if (!fits) return { kept: false, problem: 'no-room' }
      await written
      return slot.written === contentOf(slot) ? { kept: true } : { kept: false, problem: 'not-written' }
    },
    async forget(owner, conversationIds) {
      const shelf = await open(owner).catch(() => null)
      // Words of a conversation that is gone are never shown to anybody.
      if (!shelf) return
      for (const id of conversationIds ?? [...shelf.slots.keys()]) {
        const slot = id === null ? undefined : shelf.slots.get(id)
        if (!slot) continue
        slot.entry = null
        slot.settled = true
        schedule(slot, settledDelay)
      }
    },
    async flush() {
      await Promise.all([...shelves.values()].map(opened => opened.then(({ slots }) => Promise.all([...slots.values()].map(write)), () => undefined)))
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
