import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, SafeDataReadLimitError,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { ChatDomainService, ChatDraft, ChatDraftExtra, ChatDraftOwner, ChatDraftsSnapshot, ChatSaveDraftResult } from '../ui-bridge/core/chat-contract'
import type { NativeChatIndexStore } from './service-model'
import { checkFields, failure, reject, ServiceFault, validId, type ChatScope } from './service-scope'

// What the customer typed and has not sent, one small file for each conversation
// and one for the home page. Letting go of words that were sent takes a file
// away, which needs no room on the disk and touches nobody else's words.
// This process holds the newest words and writes them down itself, so signing
// out, switching accounts and closing the app never wait for the window.

const label = '未发送的文字'
const asidePrefix = 'after-'
const noWords = '{"version":1,"draft":null}\n'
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
const removeAttempts = 5
const removeDelay = 20

export interface NativeChatDrafts {
  /**
   * Throws while the folder cannot be read. A file that another program holds
   * is named as unread and left alone until a later try gets through.
   */
  read(owner: ChatDraftOwner): Promise<Pick<ChatDraftsSnapshot, 'drafts' | 'unread' | 'notWritten'>>
  /**
   * Answers once it has been written, or could not be. Without room nothing of
   * it is kept: half of a text is worse than being told. Throws while the words
   * of last time cannot be read, or they would be replaced unseen.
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
  readonly conversationId: string | null
  readonly file: string
  /** The newest words, null without any. */
  entry: Entry | null
  /** What is in the file, null without one. Undefined when that is not known, or nothing this version can read. */
  written: string | null | undefined
  /**
   * What was put down beside a file that would neither change nor go away, and counts instead of it. Undefined without
   * such a second file, null as well for one that has yet to be read.
   */
  aside: string | null | undefined
  /** Whether there are words in that second file. They count by themselves as soon as the file is gone. */
  asideHasWords: boolean
  /** What is in the file was sent or deleted since, and must not be offered to be paid for again. */
  settled: boolean
  /** Whether the words of last time are known. Null until somebody asks, and again when they could not be read. */
  filling: Promise<boolean> | null
  timer: NodeJS.Timeout | null
  due: number
  writing: Promise<void>
  /** Those who want to know how the next write ends. */
  waiting: (() => void)[]
}

type Shelf = Map<string | null, Slot>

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

/** A conversation does not list its folder. */
function hasArrived(typed: ChatDraft, { unconfirmedText, unconfirmedExtras }: ChatDraft): boolean {
  function listOf(extras: ChatDraft['extras']): string {
    return JSON.stringify((extras ?? []).flatMap(({ kind, name }) => kind === 'folder' ? [] : [[kind, name]]).sort())
  }
  return unconfirmedText === typed.text && listOf(unconfirmedExtras) === listOf(typed.extras)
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

function parseFile(content: string | null): Record<string, unknown> | null {
  if (content === null) return null
  try {
    const value: unknown = JSON.parse(content)
    return isRecord(value) && value.version === 1 ? value : null
  } catch {
    return null
  }
}

function fileNameOf(conversationId: string | null): string {
  return conversationId === null ? 'home.json' : `talk-${conversationId}.json`
}

/** Undefined for a file that is none of these. */
function conversationOf(fileName: string): string | null | undefined {
  const name = fileName.startsWith(asidePrefix) ? fileName.slice(asidePrefix.length) : fileName
  if (name === fileNameOf(null)) return null
  const id = /^talk-(.+)\.json$/.exec(name)?.[1]
  return validId(id) ? id : undefined
}

/** Half a write of this app that was killed. The words in it are the customer's. */
function isLeftover(fileName: string): boolean {
  const name = /^\.(.+)\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.exec(fileName)?.[1]
  return name !== undefined && conversationOf(name) !== undefined
}

function asideOf(file: string): string {
  return path.join(path.dirname(file), asidePrefix + path.basename(file))
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function contentOf({ entry }: Pick<Slot, 'entry'>): string | null {
  return entry && `{"version":1,"draft":${entry.json}}\n`
}

/** Whether a restart would find the newest words, and nothing else. */
function isKept(slot: Slot): boolean {
  return (slot.aside === undefined ? slot.written : slot.aside) === contentOf(slot)
}

/** With the names of all files for one that has yet to be read. */
function createSlot(folder: string, conversationId: string | null, files?: ReadonlySet<string>): Slot {
  const fileName = fileNameOf(conversationId)
  return {
    conversationId, file: path.join(folder, fileName), entry: null, written: files ? undefined : null, aside: files?.has(asidePrefix + fileName) ? null : undefined,
    asideHasWords: false, settled: false, filling: files ? null : Promise.resolve(true), timer: null, due: 0, writing: Promise.resolve(), waiting: [],
  }
}

function pause(delay: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, delay) })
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
    await pause(readDelay)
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
    return writeAtomicSafeUtf8File(file, content, label)
  }
  for (let attempt = 1; assertSafeDataFile(file, label); attempt += 1) {
    try {
      await removeSafeDataFile(file, label)
    } catch (error) {
      if (attempt === removeAttempts) throw error
      await pause(removeDelay * 2 ** attempt)
    }
  }
}

async function dropAside(slot: Slot): Promise<void> {
  if (slot.aside !== undefined) await store(asideOf(slot.file), null)
  slot.aside = undefined
  slot.asideHasWords = false
}

/** True once the file says this, and nothing beside it says otherwise. */
async function put(slot: Slot, content: string | null): Promise<boolean> {
  try {
    if (content === null && slot.asideHasWords) {
      // Whichever of the two goes first, the other one would count. So one of them says first that there is nothing.
      await putAside(slot, null)
      if (slot.asideHasWords) {
        if (slot.written !== noWords && await store(slot.file, noWords).then(() => true, () => false)) slot.written = noWords
        if (slot.written === noWords) await dropAside(slot)
      }
    }
    if (content !== slot.written) await store(slot.file, content)
    slot.written = content
    await dropAside(slot)
    return true
  } catch {
    return false
  }
}

/** Another program holds on to words that were sent. Until it lets go, a second file says what is true instead of exactly that content. */
async function putAside(slot: Slot, entry: Entry | null): Promise<void> {
  const content = contentOf({ entry })
  if (typeof slot.written !== 'string' || (content === slot.aside && slot.asideHasWords === (entry !== null))) return
  try {
    await store(asideOf(slot.file), `{"version":1,"draft":${entry ? entry.json : 'null'},"instead":"${digest(slot.written)}"}\n`)
    slot.aside = content
    slot.asideHasWords = entry !== null
  } catch {
    // Neither works. It is tried again like any other write.
  }
}

/** Throws while one of the two files cannot be read. */
async function fill(slot: Slot, limit: number): Promise<void> {
  const content = await readFile(slot.file, limit)
  const beside = slot.aside === undefined ? null : parseFile(await readFile(asideOf(slot.file), limit))
  const unpack = (value: unknown) => {
    const draft = parseDraft(value)
    return draft?.conversationId === slot.conversationId ? pack(draft) : null
  }
  // Forgotten while it was being read.
  if (slot.settled) return
  if (beside && (content === null || beside.instead === digest(content))) {
    slot.entry = unpack(beside.draft)
    slot.written = content ?? undefined
    slot.aside = contentOf(slot)
    slot.asideHasWords = slot.entry !== null
    slot.settled = true
    return
  }
  slot.entry = unpack(parseFile(content)?.draft)
  slot.written = slot.entry || content === noWords ? content : undefined
  // It speaks of something the file no longer says. Left there, it would count again as soon as the file is gone or says the same once more.
  if (slot.aside !== undefined) {
    slot.aside = contentOf(slot)
    slot.asideHasWords = beside !== null && unpack(beside.draft) !== null
  }
}

/** False as well when nobody can tell. */
async function isOlder(file: string, than: string): Promise<boolean> {
  try {
    const [first, second] = await Promise.all([file, than].map(name => fs.promises.lstat(name)))
    return first.mtimeMs <= second.mtimeMs
  } catch {
    return false
  }
}

export function createNativeChatDrafts(root: string): NativeChatDrafts {
  const shelves = new Map<string, Promise<Shelf>>()

  async function load(folder: string): Promise<Shelf> {
    const names = await listFiles(folder)
    for (const name of names.filter(isLeftover)) await store(path.join(folder, name), null).catch(() => undefined)
    const ids = new Set(names.map(conversationOf).filter(id => id !== undefined))
    const files = new Set(names)
    return new Map([...ids].slice(0, maximumDrafts).map(id => [id, createSlot(folder, id, files)]))
  }

  function folderOf({ siteId, userId }: ChatDraftOwner): string {
    return path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'drafts')
  }

  function open(owner: ChatDraftOwner): Promise<Shelf> {
    const folder = folderOf(owner)
    const known = shelves.get(folder)
    if (known) return known
    const opened = load(folder)
    shelves.set(folder, opened)
    opened.catch(() => shelves.delete(folder))
    return opened
  }

  /** False while the words of last time cannot be read. */
  function ready(shelf: Shelf, slot: Slot): Promise<boolean> {
    const used = [...shelf.values()].reduce((sum, { entry }) => sum + (entry?.bytes ?? 0), 0)
    slot.filling ??= fill(slot, Math.max(1, maximumBytes - used)).then(() => {
      // Something is left to be tidied up beside it.
      if (slot.aside !== undefined) schedule(shelf, slot, settledDelay)
      return true
    }, () => {
      slot.filling = null
      return false
    })
    return slot.filling
  }

  function write(shelf: Shelf, slot: Slot): Promise<void> {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.writing = slot.writing.then(async () => {
      const waiting = slot.waiting.splice(0)
      const { entry, settled } = slot
      const content = contentOf({ entry })
      slot.settled = false
      // Words that went from the home page into a conversation are on the disk there first.
      if (slot.conversationId === null && content === null && slot.written !== null) {
        await Promise.all([...shelf.values()].filter(other => other !== slot).map(other => other.timer ? write(shelf, other) : other.writing))
      }
      // A file nobody could read may be from a newer version. It stays until there is something to put in its place.
      let done = (content === null && slot.written === undefined && !settled) || await put(slot, content)
      if (!done && settled && slot.written !== content) {
        await putAside(slot, entry)
        // Taking the old words away needs no room on the disk, and makes some. The new ones are safe beside them, if they fit there.
        const emptied = content !== null && slot.aside === content
          ? await store(slot.file, null).then(() => { slot.written = null; return true }, () => false)
          : await put(slot, null)
        if (emptied) done = await put(slot, content)
        if (!done) slot.settled = true
      }
      // The words are still held here. The next change tries again, and so does leaving.
      if (!done) schedule(shelf, slot, retryDelay)
      for (const tell of waiting) tell()
    })
    return slot.writing
  }

  /** The first change starts the clock and later ones do not push it back, or steady typing would never be written. */
  function schedule(shelf: Shelf, slot: Slot, delay: number): void {
    const due = Date.now() + delay
    if (slot.timer && slot.due <= due) return
    if (slot.timer) clearTimeout(slot.timer)
    slot.due = due
    slot.timer = setTimeout(() => void write(shelf, slot), delay)
    slot.timer.unref()
  }

  function clear(shelf: Shelf, slot: Slot): void {
    slot.entry = null
    slot.settled = true
    schedule(shelf, slot, settledDelay)
  }

  return {
    async read(owner) {
      const shelf = await open(owner)
      const home = shelf.get(null)
      const isFirstLook = home?.filling === null
      const unread = []
      for (const slot of shelf.values()) if (!await ready(shelf, slot)) unread.push(slot.conversationId)
      const drafts = [...shelf.values()].flatMap(({ entry }) => entry ? [entry.draft] : [])
      // The app was killed after the words had arrived in a conversation and before they left the home page.
      // The same words written later, or with something else to go along, were typed once more.
      let moved = false
      if (isFirstLook && home.entry) {
        const typed = home.entry.draft
        for (const { entry, file } of shelf.values()) moved ||= entry !== null && hasArrived(typed, entry.draft) && await isOlder(home.file, file)
      }
      if (moved && home) clear(shelf, home)
      return {
        drafts: moved ? drafts.filter(({ conversationId }) => conversationId !== null) : drafts,
        ...(unread.length ? { unread } : {}),
        ...([...shelf.values()].some(slot => slot.entry && !isKept(slot)) ? { notWritten: true } : {}),
      }
    },
    async save(owner, draft) {
      const shelf = await open(owner)
      const slot = shelf.get(draft.conversationId) ?? createSlot(folderOf(owner), draft.conversationId)
      shelf.set(draft.conversationId, slot)
      if (!await ready(shelf, slot)) throw new Error('unread')
      const next = draft.text.trim() || draft.unconfirmedText ? pack(draft) : null
      const others = [...shelf.values()].flatMap(({ entry }) => entry && entry !== slot.entry ? [entry.bytes] : [])
      const fits = !next || (others.length < maximumDrafts && others.reduce((sum, bytes) => sum + bytes, next.bytes) <= maximumBytes)
      const settles = !next || !fits || next.draft.unconfirmedText !== slot.entry?.draft.unconfirmedText
      slot.entry = fits ? next : null
      if (settles) slot.settled = true
      const written = new Promise<void>(resolve => { slot.waiting.push(resolve) })
      schedule(shelf, slot, settles ? settledDelay : typingDelay)
      if (!fits) return { kept: false, problem: 'no-room' }
      await written
      return isKept(slot) ? { kept: true } : { kept: false, problem: 'not-written' }
    },
    async forget(owner, conversationIds) {
      const shelf = await open(owner).catch(() => null)
      // Words of a conversation that is gone are never shown to anybody.
      if (!shelf) return
      for (const id of conversationIds ?? [...shelf.keys()]) {
        const slot = id === null ? undefined : shelf.get(id)
        if (!slot) continue
        // One that could not be read goes unread.
        slot.filling ??= Promise.resolve(true)
        clear(shelf, slot)
      }
    },
    async flush() {
      await Promise.all([...shelves.values()].map(opened => opened.then(shelf => Promise.all([...shelf.values()].map(slot => write(shelf, slot))), () => undefined)))
    },
  }
}

export function createDraftMethods(scope: ChatScope, store: Pick<NativeChatIndexStore, 'read'>, drafts?: NativeChatDrafts): Pick<ChatDomainService, 'listDrafts' | 'saveDraft'> {
  return {
    listDrafts: () => scope.scoped(async lease => {
      if (!drafts) reject('UNSUPPORTED')
      const owner = { siteId: lease.siteId, userId: lease.userId }
      const found = await drafts.read(owner).catch(() => reject('CONVERSATION_READ_FAILED'))
      // The app was killed between removing a conversation and removing its words. Read after the
      // words, or a conversation that has just begun would look like one that is gone.
      const index = await store.read(lease).catch(() => null)
      const gone = index ? found.drafts.flatMap(({ conversationId: id }) => id !== null && !index.conversations.some(({ conversationId }) => conversationId === id) ? [id] : []) : []
      if (gone.length) await drafts.forget(owner, gone)
      return { ...found, owner, maxTextLength: maximumTextLength, drafts: found.drafts.filter(({ conversationId }) => conversationId === null || !gone.includes(conversationId)) }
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
