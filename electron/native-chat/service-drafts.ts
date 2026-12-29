import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readBoundedFileDigest } from '../bounded-file'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, SafeDataReadLimitError,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { CHAT_DRAFT_MAX_TEXT_LENGTH } from '../ui-bridge/core/chat-contract'
import type { ChatDomainService, ChatDraft, ChatDraftContinuation, ChatDraftExtra, ChatDraftOwner, ChatDraftsSnapshot, ChatHeldQuestion, ChatSaveDraftInput, ChatSaveDraftResult } from '../ui-bridge/core/chat-contract'
import { isCatalogId, isCatalogModel } from './service-catalog-options'
import type { NativeChatFolders, NativeChatProjectTarget } from './service-folders'
import type { NativeChatIndexStore } from './service-model'
import { checkFields, failure, reject, ServiceFault, validId, type ChatScope } from './service-scope'
import { isInteractionMode, isPermissionMode } from './types'

// What the customer typed and has not sent, one small file for each conversation
// and one for the home page. Letting go of words that were sent takes a file
// away, which needs no room on the disk and touches nobody else's words.
// This process holds the newest words and writes them down itself, so signing
// out, switching accounts and closing the app never wait for the window.

const label = '未发送的文字'
const asidePrefix = 'after-'
const noWords = '{"version":1,"draft":null}\n'
// The read limit applies to the complete file, including the version, wrapper and newline.
const draftEnvelopeBytes = Buffer.byteLength(noWords) - 'null'.length
const replacementMarkerBytes = Buffer.byteLength(',"instead":""') + 64
const maximumTextLength = CHAT_DRAFT_MAX_TEXT_LENGTH
const maximumDrafts = 500
const maximumExtras = 64
const maximumHeldQuestions = 200
const maximumBytes = 8 * 1024 * 1024
/** While somebody types, once a second is enough. */
const typingDelay = 1_000
/** Words that were sent or deleted must not come back after a crash. */
const settledDelay = 50
/** A full disk may get room again without another word being typed. */
const retryDelay = 10_000
/** Once both files are released, a restart should show a pending send instead of offering it again. */
const heldSendRetryDelay = 1_000
/** Another program looking at the file is done in a moment, as a rule. */
const readAttempts = 4
const readDelay = 100
const removeAttempts = 5
const removeDelay = 20

type StoredDraft = Omit<ChatSaveDraftInput, 'owner' | 'homeFolderId'> & { readonly homeDirectoryId?: string }
type ResolveDraftFolder = (directoryId: string) => Promise<NativeChatProjectTarget | null>
export type ListNativeDrafts = (resolveFolder?: ResolveDraftFolder) => ReturnType<ChatDomainService['listDrafts']>

export interface NativeChatDrafts {
  /**
   * Throws while the folder cannot be read. A file that is held or does not
   * fit in the remaining budget stays unread until a later try gets through.
   */
  read(owner: ChatDraftOwner): Promise<Pick<ChatDraftsSnapshot, 'drafts' | 'unread' | 'notWritten'> & { homeDirectoryId?: string }>
  /**
   * Answers once it has been written, or could not be. Without room the last
   * complete draft stays in place. Throws while the words of last time cannot
   * be read, or they would be replaced unseen.
   */
  save(owner: ChatDraftOwner, draft: StoredDraft): Promise<ChatSaveDraftResult>
  /** Protect the drafts of unreadable records before the list starts over. */
  keepForReset(owner: ChatDraftOwner): Promise<void>
  /** Only an actual removal, not a reset, should discard an unmatched draft. */
  removedSinceReset(owner: ChatDraftOwner, unmatched: readonly string[]): Promise<string[]>
  forget(owner: ChatDraftOwner, conversationIds: readonly string[]): Promise<void>
  /** Resolves once everything is on the disk, or cannot be put there. */
  flush(): Promise<void>
}

interface Entry {
  readonly draft: StoredDraft
  readonly json: string
  readonly heldMarker: string
  readonly bytes: number
}

/** What a second file says, put down beside a file that would neither change nor go away. */
interface Aside {
  /** Undefined as long as it has not been read. */
  readonly content: string | null | undefined
  /** The digest of the one content it counts instead of. It counts by itself as well, as soon as the file is gone. */
  readonly instead: string
}

/** Only the digest is needed while a newer file replaces this one. */
interface ReplacedFile {
  readonly sha256: string
}

interface Slot {
  readonly conversationId: string | null
  readonly file: string
  /** The newest words, null without any. */
  entry: Entry | null
  /** What is in the file, null without one. Undefined when that is not known, or nothing this version can read. */
  written: string | ReplacedFile | null | undefined
  /** Undefined without a second file. */
  aside: Aside | undefined
  /** Read budget reserved for the second file while it counts or is being written. */
  asideBytes?: number
  /** What a restart would find was sent or deleted since, and must not be offered to be paid for again. */
  settled: boolean
  /** Why the last write came to nothing, as far as that is known. */
  cause: ChatSaveDraftResult['cause']
  /** Whether the words of last time are known. Null until somebody asks, and again when they could not be read. */
  filling: Promise<boolean> | null
  timer: NodeJS.Timeout | null
  due: number
  writing: Promise<void>
  /** Those who want to know how the next write ends. */
  waiting: (() => void)[]
}

type Shelf = Map<string | null, Slot>

function roomFor(shelf: Shelf, slot: Slot): { bytes: number, drafts: number } {
  let bytes = maximumBytes
  let drafts = maximumDrafts
  for (const other of shelf.values()) {
    if (other === slot || !other.entry) continue
    bytes -= Math.max(other.entry.bytes, other.asideBytes ?? 0)
    drafts -= 1
  }
  return { bytes, drafts }
}

/** What it was and what the customer calls it. Where it is must not be in here. */
function toExtra({ kind, name }: ChatDraftExtra): ChatDraftExtra {
  const own = name.split(/[\\/]/).at(-1) ?? ''
  return { kind, name: redactSecretPatterns(own).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 120) }
}

function packContinuation<T extends ChatDraftContinuation>(item: T): T {
  return { ...item, ...(item.retryExtras && { retryExtras: item.retryExtras.map(toExtra) }) }
}

function pack({ conversationId, text, homeOverflow, homeDirectoryId, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats, continuation, forkDraftChoice, heldQuestions, folderMove }: StoredDraft, limit = maximumBytes): Entry {
  const draft: StoredDraft = {
    conversationId, text, ...(extras?.length ? { extras: extras.map(toExtra) } : {}),
    ...(folderMove && { folderMove: 'from' in folderMove ? { from: folderMove.from } : {
      to: folderMove.to, text: folderMove.text, ...(folderMove.extras?.length && { extras: folderMove.extras.map(toExtra) }),
    } }),
    ...(homeOverflow !== undefined && { homeOverflow }),
    ...(homeDirectoryId && { homeDirectoryId }),
    ...(continuation && { continuation: packContinuation(continuation) }),
    ...(forkDraftChoice && { forkDraftChoice: { ...forkDraftChoice } }),
    ...(heldQuestions?.length ? { heldQuestions: heldQuestions.map(packContinuation) } : {}),
    ...(unconfirmedText ? {
      unconfirmedText, ...(unconfirmedExtras?.length ? { unconfirmedExtras: unconfirmedExtras.map(toExtra) } : {}), ...(unconfirmedRepeats ? { unconfirmedRepeats } : {}),
    } : {}),
  }
  // Older readers reject extra fields inside a held question. They understand
  // "dismissed" as copy-only. Keep the reason outside both version-1 payloads.
  const unconfirmedHeld: number[] = []
  const storedQuestions = draft.heldQuestions?.map(({ unconfirmed, ...item }, index) => {
    if (!unconfirmed) return item
    unconfirmedHeld.push(index)
    return { ...item, dismissed: true }
  })
  const heldMarker = unconfirmedHeld.length ? `,"unconfirmedHeld":${JSON.stringify(unconfirmedHeld)}` : ''
  const envelopeBytes = draftEnvelopeBytes + Buffer.byteLength(heldMarker)
  const json = JSON.stringify({ ...draft, heldQuestions: storedQuestions })
  const bytes = Buffer.byteLength(json) + envelopeBytes
  // The customer's words take priority over the optional folder hint.
  if (bytes > limit && homeDirectoryId) return pack({ ...draft, homeDirectoryId: undefined }, limit)
  if (bytes <= limit || text !== '' || draft.extras || !unconfirmedText) return { draft, json, heldMarker, bytes }
  // Changing a typed sentence into a pending send must fit even on a full shelf.
  // This disk-only tuple saves enough for the largest safe repeat count without
  // dropping any names, held questions or choices. A new typed draft never uses it.
  const compact = JSON.stringify([conversationId, unconfirmedText, unconfirmedRepeats ?? 0, {
    extras: draft.unconfirmedExtras, continuation: draft.continuation, heldQuestions: storedQuestions,
  }])
  return { draft, json: compact, heldMarker, bytes: Buffer.byteLength(compact) + envelopeBytes }
}

/** A conversation does not list its folder. One where something has been typed since was not just begun when the app was killed. */
function hasArrived(typed: ChatDraft, { text, unconfirmedText, unconfirmedExtras }: ChatDraft): boolean {
  // A matching first part cannot account for the separate words typed offline.
  if (typed.homeOverflow !== undefined) return false
  function listOf(extras: ChatDraft['extras']): string {
    return JSON.stringify((extras ?? []).flatMap(({ kind, name }) => kind === 'folder' ? [] : [[kind, name]]).sort())
  }
  return text === '' && unconfirmedText === typed.text && listOf(unconfirmedExtras) === listOf(typed.extras)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maximumTextLength
}

function isExtras(value: unknown): value is ChatDraftExtra[] | undefined {
  if (value === undefined) return true
  if (!Array.isArray(value) || value.length > maximumExtras) return false
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some(key => key !== 'kind' && key !== 'name')
      || (item.kind !== 'attachment' && item.kind !== 'skill' && item.kind !== 'folder') || typeof item.name !== 'string' || item.name.length > 1_024) return false
  }
  return true
}

function isCount(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

const draftChoiceFields = ['modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode']
const continuationFields = [...draftChoiceFields, 'retryText', 'retryExtras']
const heldQuestionFields = [...continuationFields, 'dismissed', 'unconfirmed']

function isContinuation(value: unknown, kind: 'choice' | 'continuation' | 'held' = 'continuation'): value is ChatDraftContinuation {
  const fields = kind === 'held' ? heldQuestionFields : kind === 'choice' ? draftChoiceFields : continuationFields
  if (!isRecord(value) || Object.keys(value).some(key => !fields.includes(key))) return false
  const { modelId, reasoningEffort, permissionMode, interactionMode, fastMode, retryText, retryExtras } = value
  if (kind === 'held' && (retryText === undefined || (value.dismissed !== undefined && typeof value.dismissed !== 'boolean')
    || (value.unconfirmed !== undefined && typeof value.unconfirmed !== 'boolean') || (value.dismissed && value.unconfirmed))) return false
  return (modelId === null || (isCatalogModel(modelId) && modelId.length <= 128))
    && (reasoningEffort === null || (isCatalogId(reasoningEffort) && reasoningEffort.length <= 64))
    && (permissionMode === null || isPermissionMode(permissionMode))
    && (interactionMode === null || isInteractionMode(interactionMode))
    && (fastMode === null || typeof fastMode === 'boolean')
    && (retryText === undefined ? retryExtras === undefined : isText(retryText) && retryText.trim() !== '' && isExtras(retryExtras))
}

function isHeldQuestions(value: unknown): value is ChatHeldQuestion[] {
  if (!Array.isArray(value) || value.length > maximumHeldQuestions) return false
  // Bound the total before building a single JSON string out of up to 200 long questions.
  let bytes = 0
  for (const item of value) {
    if (!isContinuation(item, 'held')) return false
    bytes += Buffer.byteLength(JSON.stringify(item))
    if (bytes > maximumBytes) return false
  }
  return true
}

function isFolderMove(value: unknown, id: string): value is NonNullable<StoredDraft['folderMove']> {
  if (!isRecord(value)) return false
  if ('from' in value) return Object.keys(value).length === 1 && validId(value.from) && value.from !== id
  return Object.keys(value).every(key => key === 'to' || key === 'text' || key === 'extras')
    && validId(value.to) && value.to !== id && isText(value.text) && isExtras(value.extras)
}

function parseDraft(value: unknown): StoredDraft | null {
  if (!isRecord(value)) return null
  const { conversationId, text, homeOverflow, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats, continuation, forkDraftChoice, heldQuestions } = value
  if ((conversationId !== null && !validId(conversationId)) || !isText(text) || !isExtras(extras)
    || (unconfirmedText !== undefined && !isText(unconfirmedText)) || !isExtras(unconfirmedExtras) || !isCount(unconfirmedRepeats)) return null
  if (homeOverflow !== undefined && (conversationId !== null || !isText(homeOverflow) || !text.trim() || !homeOverflow.trim()
    || text.trimEnd().length + 1 + homeOverflow.length <= maximumTextLength
    || unconfirmedText !== undefined || unconfirmedExtras !== undefined || unconfirmedRepeats !== undefined)) return null
  if (continuation !== undefined && (conversationId === null || !isContinuation(continuation) || (continuation.retryText && unconfirmedText !== undefined))) return null
  if (forkDraftChoice !== undefined && (conversationId === null || !text.trim() || !isContinuation(forkDraftChoice, 'choice'))) return null
  if (heldQuestions !== undefined && (conversationId === null || !isHeldQuestions(heldQuestions))) return null
  const { folderMove } = value
  if (folderMove !== undefined && (conversationId === null || !text.trim() || unconfirmedText !== undefined || continuation || !isFolderMove(folderMove, conversationId))) return null
  return { conversationId, text, homeOverflow, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats, continuation, forkDraftChoice, heldQuestions, folderMove }
}

/** Accept both versions of the disk record, never the compact form over IPC. */
function parseStoredDraft(value: unknown): StoredDraft | null {
  if (!Array.isArray(value)) {
    const draft = parseDraft(value)
    const id = isRecord(value) ? value.homeDirectoryId : undefined
    return draft?.conversationId === null && typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
      && draft.extras?.filter(item => item.kind === 'folder').length === 1 ? { ...draft, homeDirectoryId: id } : draft
  }
  const [conversationId, sent, repeats, details] = value
  if (value.length !== 4 || !isText(sent) || !sent || typeof repeats !== 'number' || !isRecord(details)
    || Object.keys(details).some(key => !['extras', 'continuation', 'heldQuestions'].includes(key))) return null
  return parseDraft({
    conversationId, text: '', unconfirmedText: sent, unconfirmedRepeats: repeats,
    unconfirmedExtras: details.extras, continuation: details.continuation, heldQuestions: details.heldQuestions,
  })
}

function restoreStoredDraft(record: Record<string, unknown> | null): StoredDraft | null {
  const draft = parseStoredDraft(record?.draft)
  const indexes = record?.unconfirmedHeld
  if (indexes === undefined) return draft
  if (!draft?.heldQuestions || !Array.isArray(indexes) || indexes.length > draft.heldQuestions.length) return null
  const heldQuestions = [...draft.heldQuestions]
  for (const index of indexes) {
    if (!Number.isSafeInteger(index) || !heldQuestions[index]?.dismissed) return null
    const { dismissed, ...question } = heldQuestions[index]
    heldQuestions[index] = { ...question, unconfirmed: true }
  }
  return { ...draft, heldQuestions }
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

function digest(content: string | ReplacedFile): string {
  return typeof content === 'string' ? createHash('sha256').update(content).digest('hex') : content.sha256
}

function storedFile(entry: Entry | null, instead?: string): string {
  const marker = instead === undefined ? '' : `,"instead":"${instead}"`
  return `{"version":1,"draft":${entry?.json ?? 'null'}${entry?.heldMarker ?? ''}${marker}}\n`
}

function contentOf({ entry }: Pick<Slot, 'entry'>): string | null {
  return entry && storedFile(entry)
}

/** Whether it is the second file that counts. */
function counts({ written, aside }: Slot): boolean {
  return aside !== undefined && (written === null || (written !== undefined && aside.instead === digest(written)))
}

/** What a restart would find. Undefined when that is not known. */
function foundIn(slot: Slot): string | null | undefined {
  const found = counts(slot) ? slot.aside?.content : slot.written
  if (found && typeof found !== 'string') return undefined
  return found === noWords ? null : found
}

function isKept(slot: Slot): boolean {
  return foundIn(slot) === contentOf(slot)
}

/** Whether the words on their way are on the disk. What has been typed since does not matter here. */
function isSentKept(slot: Slot): boolean {
  const sent = slot.entry?.draft.unconfirmedText
  return !sent || restoreStoredDraft(parseFile(foundIn(slot) ?? null))?.unconfirmedText === sent
}

/** With the names of all files for one that has yet to be read. */
function createSlot(folder: string, conversationId: string | null, files?: ReadonlySet<string>): Slot {
  const fileName = fileNameOf(conversationId)
  return {
    conversationId, file: path.join(folder, fileName), entry: null, written: files ? undefined : null,
    aside: files?.has(asidePrefix + fileName) ? { content: undefined, instead: '' } : undefined,
    settled: false, cause: undefined, filling: files ? null : Promise.resolve(true), timer: null, due: 0, writing: Promise.resolve(), waiting: [],
  }
}

/** The one of the two files that a restart goes by. */
function fileOf(slot: Slot): string {
  return counts(slot) ? asideOf(slot.file) : slot.file
}

/** Undefined when it could be either, or something else. */
function causeOf(error: unknown): ChatSaveDraftResult['cause'] {
  const told = error instanceof Error && error.cause !== undefined ? error.cause : error
  const code = isRecord(told) ? told.code : undefined
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'disk-full'
  // Not being allowed to make a new file in the folder is not the same as a file that will not be replaced.
  return code === 'EBUSY' || (told !== error && (code === 'EPERM' || code === 'EACCES')) ? 'in-use' : undefined
}

/** A full disk is what the customer can do something about, so nothing else hides it. */
function noteCause(slot: Slot, error: unknown): void {
  if (slot.cause !== 'disk-full') slot.cause = causeOf(error)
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
      if (error instanceof SafeDataReadLimitError) {
        // A file beyond the format limit is invalid. A smaller allowance only
        // means another draft took the room, possibly just the fallback marker.
        if (limit < maximumBytes) throw error
        return null
      }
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

async function store(file: string, content: string | null, attempts = removeAttempts): Promise<void> {
  if (findReparseComponent(file)) throw new Error('redirected')
  if (content !== null) {
    ensureSafeDataDirectory(path.dirname(file), label)
    return writeAtomicSafeUtf8File(file, content, label)
  }
  for (let attempt = 1; assertSafeDataFile(file, label); attempt += 1) {
    try {
      await removeSafeDataFile(file, label)
    } catch (error) {
      if (attempt === attempts) throw error
      await pause(removeDelay * 2 ** attempt)
    }
  }
}

async function dropAside(slot: Slot): Promise<void> {
  if (slot.aside) await store(asideOf(slot.file), null)
  slot.aside = undefined
  slot.asideBytes = undefined
}

function asideHasWords({ aside }: Slot): boolean {
  return aside !== undefined && aside.content !== null
}

/** True once the file says this, and nothing beside it says otherwise. The app may be killed after any step. */
async function put(slot: Slot, content: string | null): Promise<boolean> {
  try {
    if (content === null && asideHasWords(slot)) {
      // Whichever of the two goes first, the other one would count. So one of them says first that there is nothing.
      await putAside(slot, null)
      if (asideHasWords(slot)) {
        if (slot.written !== noWords && await store(slot.file, noWords).then(() => true, () => false)) slot.written = noWords
        // The one that does not count goes first, also when there is no room to say anything.
        if (!counts(slot)) await dropAside(slot)
      }
    }
    // The same words as back then, once more: the second file would count again.
    const unchanged = slot.written && typeof slot.written !== 'string'
      ? content !== null && slot.written.sha256 === digest(content) : content === slot.written
    if (content !== null && !unchanged && slot.aside?.instead === digest(content)) {
      // The only one left has to say something newer first.
      if (counts(slot)) return false
      await dropAside(slot)
    }
    if (!unchanged) await store(slot.file, content)
    slot.written = content
    await dropAside(slot)
    return true
  } catch (error) {
    noteCause(slot, error)
    return false
  }
}

/** Another program holds on to words that were sent, or that have been changed since. Until it lets go, a second file says what is true instead of exactly that content. */
async function putAside(slot: Slot, entry: Entry | null, limit = maximumBytes): Promise<'too-large' | void> {
  const content = contentOf({ entry })
  const { written } = slot
  if (written === undefined || (counts(slot) && slot.aside?.content === content)) return
  const instead = written === null ? '' : digest(written)
  const file = storedFile(entry, instead)
  const bytes = Buffer.byteLength(file)
  if (entry && bytes > limit) return 'too-large'
  // Other conversations can be saved while the atomic write is in progress.
  const previous = slot.asideBytes
  slot.asideBytes = Math.max(previous ?? 0, bytes)
  try {
    await store(asideOf(slot.file), file)
    slot.aside = { content, instead }
    if (written !== null) slot.written = { sha256: instead }
    slot.asideBytes = entry ? bytes : undefined
  } catch (error) {
    slot.asideBytes = previous
    noteCause(slot, error)
    // Neither works. It is tried again like any other write.
  }
}

/** Throws while one of the two files cannot be read. */
async function fill(slot: Slot, limit: number): Promise<void> {
  const second = slot.aside ? await readFile(asideOf(slot.file), limit) : null
  const beside = parseFile(second)
  const unpack = (record: Record<string, unknown> | null) => {
    const draft = restoreStoredDraft(record)
    return draft?.conversationId === slot.conversationId ? pack(draft, Array.isArray(record?.draft) ? 0 : maximumBytes) : null
  }
  const entry = unpack(beside)
  const instead = typeof beside?.instead === 'string' ? beside.instead : ''
  // Only an explicit null means deleted. A damaged record must not clear a valid original.
  const validAside = (entry !== null || beside?.draft === null) && typeof beside?.instead === 'string'
    && (instead === '' || /^[0-9a-f]{64}$/.test(instead))
  const content = await readFile(slot.file, limit).catch(async error => {
    // A long obsolete file must not consume the space of its short replacement.
    // The digest reader verifies the file identity and the absolute size limit,
    // without bringing all the old words into memory. A mismatch stays unread.
    if (!(error instanceof SafeDataReadLimitError) || !validAside || !instead || findReparseComponent(slot.file)) throw error
    const { sha256 } = await readBoundedFileDigest(slot.file, maximumBytes, label)
    if (sha256 !== instead) throw error
    return { sha256 }
  })
  // Forgotten while it was being read.
  if (slot.settled) return
  if (slot.aside) {
    // A missing primary lets its replacement stand alone. An unsafe or
    // oversized primary also reads as null, but cannot be assumed missing.
    if (validAside && content === null && (findReparseComponent(slot.file) || assertSafeDataFile(slot.file, label))) throw new Error('unread')
    slot.aside = { content: contentOf({ entry }), instead: validAside ? instead : '' }
    if (validAside && (content === null || instead === digest(content))) {
      slot.entry = entry
      slot.asideBytes = entry && second ? Buffer.byteLength(second) : undefined
      slot.written = content === null ? null : { sha256: instead }
      return
    }
  }
  if (content !== null && typeof content !== 'string') throw new Error('unread')
  slot.entry = unpack(parseFile(content))
  slot.written = slot.entry || content === noWords ? content : undefined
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

  function resetList(owner: ChatDraftOwner): string {
    return path.join(folderOf(owner), 'before-reset')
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
    slot.filling ??= fill(slot, Math.max(1, roomFor(shelf, slot).bytes)).then(() => {
      // Something is left to be tidied up beside it.
      if (slot.aside) schedule(shelf, slot, settledDelay)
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
      slot.cause = undefined
      // Words that went from the home page into a conversation are on the disk there first.
      let mayGo = true
      if (slot.conversationId === null && content === null && foundIn(slot) !== null) {
        const others = [...shelf.values()].filter(other => other !== slot)
        await Promise.all(others.map(other => other.timer ? write(shelf, other) : other.writing))
        mayGo = others.every(isSentKept)
      }
      // A file nobody could read may be from a newer version. It stays until there is something to put in its place.
      let done = mayGo && ((content === null && slot.written === undefined && !settled) || await put(slot, content))
      if (!done && mayGo && foundIn(slot) !== content && slot.written !== content) {
        const aside = await putAside(slot, entry, roomFor(shelf, slot).bytes)
        // Taking the old words away needs no room on the disk, and makes some. The new ones are safe beside them, if they fit there.
        // While somebody types this comes round every second, and a file that is held has just refused five times.
        // Where there is room, clearing first would only open a gap in which neither the old ones nor the new ones are there.
        const emptied = content !== null && foundIn(slot) === content
          ? await store(slot.file, null, settled ? removeAttempts : 1).then(() => { slot.written = null; return true }, () => false)
          : !entry?.draft.folderMove && aside !== 'too-large' && settled && (content === null || slot.cause !== 'in-use') && await put(slot, null)
        if (emptied) done = await put(slot, content)
      }
      if (settled && foundIn(slot) !== content) slot.settled = true
      // The words are still held here. The next change tries again, and so does leaving.
      if (!done) schedule(shelf, slot, slot.cause === 'in-use' && !isSentKept(slot) ? heldSendRetryDelay : retryDelay)
      // The home page may have been waiting for this one.
      const home = shelf.get(null)
      if (home && home !== slot && home.settled && home.timer && isSentKept(slot)) schedule(shelf, home, settledDelay)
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

  // Both files can survive a crash. Never infer a move from two equal sentences.
  // Retire only the matching source, before an edit can replace the receipt.
  async function finishFolderMove(shelf: Shelf, target: Slot): Promise<void> {
    const receipt = target.entry?.draft.folderMove
    if (!receipt || !('from' in receipt) || !isKept(target)) return
    const source = shelf.get(receipt.from)
    const draft = source?.entry?.draft
    const move = draft?.folderMove
    if (!source || !draft || !move || !('to' in move) || move.to !== target.conversationId) return
    const { conversationId, heldQuestions } = draft
    const { text, extras } = move
    source.entry = text.trim() || extras?.length || heldQuestions?.length ? pack({ conversationId, text, extras, heldQuestions }) : null
    // The prepared file may be the only copy of the next sentence. When the disk
    // fills, don't free space by deleting it before its replacement is durable.
    source.settled = source.entry === null
    await write(shelf, source)
  }

  return {
    async read(owner) {
      const shelf = await open(owner)
      const home = shelf.get(null)
      const isFirstLook = home?.filling === null
      const unread = []
      for (const slot of shelf.values()) if (!await ready(shelf, slot)) unread.push(slot.conversationId)
      for (const slot of shelf.values()) if (slot.entry?.draft.folderMove) await finishFolderMove(shelf, slot)
      const drafts: ChatDraft[] = []
      let homeDirectoryId: string | undefined
      for (const slot of shelf.values()) {
        if (!slot.entry) continue
        const { folderMove, homeDirectoryId: directoryId, ...draft } = slot.entry.draft
        // The other half may still arrive when a locked file is released.
        if (folderMove && 'to' in folderMove && unread.includes(folderMove.to)) {
          unread.push(draft.conversationId)
          continue
        }
        if (draft.conversationId === null) homeDirectoryId = directoryId
        drafts.push(draft)
      }
      // The app was killed after the words had arrived in a conversation and before they left the home page.
      // The same words written later, or with something else to go along, were typed once more.
      let moved = false
      if (isFirstLook && home.entry) {
        const typed = home.entry.draft
        for (const slot of shelf.values()) moved ||= slot.entry !== null && hasArrived(typed, slot.entry.draft) && await isOlder(fileOf(home), fileOf(slot))
      }
      if (moved && home) clear(shelf, home)
      return {
        drafts: moved ? drafts.filter(({ conversationId }) => conversationId !== null) : drafts,
        ...(!moved && homeDirectoryId && { homeDirectoryId }),
        ...(unread.length ? { unread } : {}),
        ...([...shelf.values()].some(slot => slot.entry && !isKept(slot)) ? { notWritten: true } : {}),
      }
    },
    async save(owner, draft) {
      const shelf = await open(owner)
      const slot = shelf.get(draft.conversationId) ?? createSlot(folderOf(owner), draft.conversationId)
      shelf.set(draft.conversationId, slot)
      if (!await ready(shelf, slot)) throw new Error('unread')
      const room = roomFor(shelf, slot)
      const limit = room.bytes - (slot.asideBytes ? replacementMarkerBytes : 0)
      const next = draft.text.trim() || draft.unconfirmedText || draft.extras?.length || draft.continuation?.retryText || draft.heldQuestions?.length ? pack(draft, limit) : null
      // Refusing an edit must not schedule a deletion or replace a pending write.
      if (next && (room.drafts <= 0 || next.bytes > room.bytes)) return { kept: false, problem: 'no-room' }
      const previous = slot.entry
      const settles = !next || !!next.draft.folderMove || !!previous?.draft.folderMove || next.draft.unconfirmedText !== previous?.draft.unconfirmedText
        || next.draft.continuation?.retryText !== previous?.draft.continuation?.retryText
        || !isDeepStrictEqual(next.draft.heldQuestions, previous?.draft.heldQuestions)
      slot.entry = next
      if (settles) slot.settled = true
      const written = new Promise<void>(resolve => { slot.waiting.push(resolve) })
      // A selection can be the last change before closing. Keep the old
      // words if writing it fails, just as we would for a text edit.
      const picked = draft.conversationId === null && (next?.draft.homeDirectoryId !== previous?.draft.homeDirectoryId
        || next?.draft.extras?.find(item => item.kind === 'folder')?.name !== previous?.draft.extras?.find(item => item.kind === 'folder')?.name)
      schedule(shelf, slot, picked ? 0 : settles ? settledDelay : typingDelay)
      await written
      // A refused transfer must not silently arrive on a later automatic retry.
      if (next?.draft.folderMove) {
        if (slot.entry !== next || !isKept(slot)) {
          if (slot.entry === next) slot.entry = previous
          return { kept: false, problem: 'not-written', ...(slot.cause && { cause: slot.cause }) }
        }
        await finishFolderMove(shelf, slot)
      }
      return isKept(slot) ? { kept: true } : { kept: false, problem: 'not-written', ...(slot.cause ? { cause: slot.cause } : {}) }
    },
    async keepForReset(owner) {
      // Include unread files and edits still waiting to be written, also on a second reset.
      // Only the conversation numbers go here. Words and display names stay in their own files.
      const shelf = await open(owner)
      const ids = [...shelf.values()].flatMap(({ conversationId, entry, written }) =>
        conversationId !== null && (entry || written === undefined) ? [conversationId] : [])
      if (ids.length > maximumDrafts) throw new Error('too many drafts')
      if (ids.length) await store(resetList(owner), JSON.stringify(ids))
    },
    async removedSinceReset(owner, unmatched) {
      const file = resetList(owner)
      if (findReparseComponent(file)) throw new Error('redirected')
      // validId accepts at most 256 ASCII characters, none requiring JSON escapes.
      const content = await readSafeUtf8File(file, label, 2 + maximumDrafts * (256 + 3))
      if (content === null) return [...unmatched]
      const ids: unknown = JSON.parse(content)
      if (!Array.isArray(ids) || ids.length > maximumDrafts || !ids.every(validId)) throw new Error('invalid list')
      const kept = new Set(ids)
      return unmatched.filter(id => !kept.has(id))
    },
    async forget(owner, conversationIds) {
      const shelf = await open(owner).catch(() => null)
      // Words of a conversation that is gone are never shown to anybody.
      if (!shelf) return
      for (const id of conversationIds) {
        const slot = shelf.get(id)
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

export function createDraftMethods(scope: ChatScope, store: Pick<NativeChatIndexStore, 'read'>, folders: NativeChatFolders, drafts?: NativeChatDrafts): {
  listDrafts: ListNativeDrafts
  saveDraft: ChatDomainService['saveDraft']
} {
  return {
    listDrafts: resolveFolder => scope.scoped(async lease => {
      if (!drafts) reject('UNSUPPORTED')
      const owner = { siteId: lease.siteId, userId: lease.userId }
      const { homeDirectoryId, ...found } = await drafts.read(owner).catch(() => reject('CONVERSATION_READ_FAILED'))
      // The app was killed between removing a conversation and removing its words. Read after the
      // words, or a conversation that has just begun would look like one that is gone.
      const index = await store.read(lease).catch(() => null)
      const unmatched = index ? found.drafts.flatMap(({ conversationId: id }) => id !== null && !index.conversations.some(({ conversationId }) => conversationId === id) ? [id] : []) : []
      const gone = unmatched.length ? await drafts.removedSinceReset(owner, unmatched).catch(() => null) : []
      if (gone?.length) await drafts.forget(owner, gone)
      // An unreadable list tells us nothing about the missing conversations.
      // Leave them for a retry without holding back the home page or a new conversation.
      const hidden = new Set(gone ?? unmatched)
      let homeFolder = null
      if (index && homeDirectoryId && resolveFolder) {
        scope.check(lease)
        const target = await resolveFolder(homeDirectoryId).catch(() => null)
        scope.check(lease)
        const label = found.drafts.find(item => item.conversationId === null)?.extras?.find(item => item.kind === 'folder')
        if (target && label && toExtra({ kind: 'folder', name: path.basename(target.projectPath) }).name === label.name) {
          homeFolder = folders.restoreDraftFolder(lease, target, homeDirectoryId)
        }
      }
      return {
        ...found, owner, maxTextLength: maximumTextLength, supportsHomeOverflow: true,
        ...(resolveFolder && { homeFolder }),
        ...(gone === null && { unread: [...(found.unread ?? []), ...unmatched] }),
        drafts: found.drafts.filter(({ conversationId }) => conversationId === null || !hidden.has(conversationId)),
      }
    }),
    // Goes by whose words they are and not by the login of the moment. Somebody
    // whose login has run out is still typing into their own page; once another
    // person has come in, words of the last one are refused, however late they arrive.
    async saveDraft(input) {
      try {
        checkFields(input, ['owner', 'conversationId', 'text', 'homeOverflow', 'homeFolderId', 'extras', 'unconfirmedText', 'unconfirmedExtras', 'unconfirmedRepeats', 'continuation', 'forkDraftChoice', 'heldQuestions', 'folderMove'])
        checkFields(input.owner, ['siteId', 'userId'])
        const draft = parseDraft(input) ?? reject('INVALID_INPUT')
        if (!drafts) reject('UNSUPPORTED')
        const owner = scope.getOwner()
        if (!owner || owner.siteId !== input.owner.siteId || owner.userId !== input.owner.userId) reject('ACCOUNT_SWITCHED')
        if (input.homeFolderId !== undefined && (!validId(input.homeFolderId) || draft.conversationId !== null
          || draft.extras?.filter(item => item.kind === 'folder').length !== 1)) reject('INVALID_INPUT')
        const homeDirectoryId = input.homeFolderId && scope.isCurrent(owner) ? folders.draftDirectoryId(owner, input.homeFolderId) : undefined
        return { ok: true, data: await drafts.save(owner, { ...draft, homeDirectoryId }) }
      } catch (error) {
        return { ok: false, error: error instanceof ServiceFault ? error.detail : failure('BACKEND_GUARD_BLOCKED') }
      }
    },
  }
}
