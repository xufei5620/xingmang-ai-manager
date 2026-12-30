import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describeInsufficientDiskSpace, paidGenerationMinimumFreeBytes, readDiskSpace } from './disk-space'
import { requireEvidence, RecoveryBusy, type RecoverySession } from './recovery-account'
import { recoveryRoot } from './recovery-delivery'
import { isRecoveryUuid } from './recovery-inbox-v1'
import { assertRecoveryRoot, type RecoveryRoot } from './recovery-media-root'
import {
  discardGenerationStash, findStashedResults, probeGenerationOutput, publishGenerationResult, stashGenerationResult, type GenerationContent,
} from './generation-results'
import {
  generationTriggers, isServerId, type GenerationAsset, type GenerationKey, type GenerationLedgerEntry,
  type GenerationPause, type GenerationRequest, type GenerationRun, type GenerationSettlement, type GenerationTrigger,
} from './generation-records'
import { createGenerationStore, type GenerationStore } from './generation-store'

const WINDOW_MS = 60_000
const WINDOW_UNITS = 12
const RUN_LIMIT_MS = 60 * 60_000
const FAILURE_LIMIT = 3
const AUTOMATIC_UNIT_LIMIT = 8
const MANUAL_UNIT_LIMIT = 64
/** Result still unknown or not saved. Sending the same work again could charge twice. */
const OPEN_PHASES = new Set(['unconfirmed', 'pending_reconcile', 'save_failed_after_charge'])

export const generationNotSubmittedMessage = '请求未提交，本次未扣费。'
export const generationUnresolvedMessage = '上一次的结果还没有核对清楚，可能已经扣费。请先核对，确定要新做一次再继续。'
export const generationLostMessage = '暂无可恢复的本地副本。请勿直接重试，以免再次扣费，请先核对用量记录。'

/** Nothing was sent, whatever the reason. */
export class GenerationNotSubmitted extends Error {
  constructor(message = generationNotSubmittedMessage) { super(message) }
}

/** The server says that an accepted task came to nothing. Whether it charged is not known here. */
export class GenerationTaskFailed extends Error {}

/** An automatic run stands still until the customer clicks "continue". */
export class GenerationPaused extends Error {
  constructor(readonly kind: GenerationPause, readonly reason: string | null) {
    super(kind === 'failures' ? '连着 3 次没做成，先停下了' : kind === 'duration' ? '已经跑了 1 小时，先停下了' : '已停止')
  }
}

export interface GenerationInput {
  projectId: string
  /** Allocated by the main process when the click is accepted. Repeating it never sends again. */
  requestId?: string
  /** The node or action, stable across restarts. */
  operationId: string
  trigger: GenerationTrigger
  runId?: string | null
  taskGroupId?: string | null
  unitCount: number
  /** The customer confirmed a new request although an earlier one is still open. Ignored for automatic work. */
  startNew?: boolean
}

export interface GenerationSendContext extends GenerationKey {
  signal: AbortSignal
  /** Record the server's own ids the moment they arrive. */
  note(ids: { gatewayRequestId?: string; taskId?: string }): Promise<void>
}

export type GenerationReply =
  | { kind: 'content'; files: GenerationContent[] }
  /** Accepted by the server and fetched later by its task id. */
  | { kind: 'task' }
  /** A single reply can contain both finished pictures and short-lived addresses that did not download. */
  | { kind: 'link'; url: string; moreUrls?: readonly string[]; files?: Buffer[] }
  | { kind: 'failed'; reason: string }

export interface GenerationResult {
  request: GenerationRequest
  /** False when an identical request was already known, so nothing was sent. */
  sent: boolean
}

/** electron/automations/unattended-rate-limiter.ts, created once by the main process. */
export interface UnattendedLimiter {
  acquire(options: { units: number; signal?: AbortSignal; onQueued?(): void }): Promise<void>
}

export interface GenerationDeskOptions {
  capture(userId: number): RecoverySession
  /**
   * The one counter for everything nobody is watching: conversations, tools and
   * generations share it, so 12 a minute stays 12. Never asked for the
   * customer's own clicks.
   */
  limiter: UnattendedLimiter
  now?(): number
  readSpace?: typeof readDiskSpace
}

/** Known in memory and not on disk. While it is here it counts, whatever the record says. */
interface Volatile {
  files?: GenerationContent[]
  urls?: string[]
  /** At least one address expired. Saving its siblings cannot close the whole request. */
  expired?: boolean
  gatewayRequestId?: string | null
  taskId?: string | null
}

/** What the later copy does not know must not wipe what the earlier one had: bytes and addresses may come from two copies of one order. */
function merged(earlier: Volatile | undefined, later: Volatile | undefined): Volatile {
  return { ...earlier, ...Object.fromEntries(Object.entries(later ?? {}).filter(([, value]) => value !== undefined && value !== null)) }
}

/** Everything known for one login. A later login starts from the files alone. */
interface Desk {
  session: RecoverySession
  root?: Promise<RecoveryRoot>
  opened?: Promise<void>
  /** The opened folder that the ledger was last compared with. */
  settled?: RecoveryRoot
  /** Sent according to the ledger, but their request record is gone from the folder. By project. */
  orphans: Map<string, number>
  projects: Map<string, { requests: Map<string, GenerationRequest>; damaged: number }>
  active: Map<string, 'opening' | 'sending'>
  recovering: Map<string, Promise<GenerationRequest>>
  volatile: Map<string, Volatile>
  runs: Map<string, AbortController>
}

const notStoredReason = '作品没有存下来'

function keyOf(key: GenerationKey): string {
  return key.projectId + '/' + key.requestId
}

function shortReason(value: string): string {
  return value.replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, 200)
}

/**
 * The one way a paid generation leaves the app. Records first, then at most one
 * send per request. Results that could not be saved are fetched or stored again
 * without ever asking the server to generate a second time.
 *
 * Conversations on the customer's own DeepSeek key do not come through here:
 * they cost no balance and must leave no charge record.
 */
export function createGenerationDesk(options: GenerationDeskOptions) {
  const now = options.now ?? Date.now
  const createdAt = now()
  /** Accounts whose automatic work from before this start is already in the shared counter. */
  const counted = new Set<string>()
  const desks = new Map<string, Desk>()
  /**
   * By account: paid results that no folder has yet, while someone else is signed in. Each one is the only copy, or
   * the only way to it. They stay in this process, are listed for nobody else, and go back to the same account only.
   */
  const late = new Map<string, Map<string, Volatile>>()

  function setAside(desk: Desk, id: string, held: Volatile): void {
    if (!held.files && !held.urls && !held.taskId) return
    const { inbox } = desk.session
    const list = late.get(inbox) ?? new Map<string, Volatile>()
    late.set(inbox, list.set(id, merged(list.get(id), held)))
  }

  function deskFor(userId: number): Desk {
    const session = options.capture(userId)
    const id = JSON.stringify([session.inbox, session.revision])
    const known = desks.get(id)
    if (known) return known
    // Another login ended. Nothing of it may be shown, continued or downloaded.
    // The same person on the same site signing in again is the exception: what is
    // still on its way or only in memory was paid for by exactly this account.
    let same: Desk | undefined
    for (const [other, desk] of desks) {
      for (const run of desk.runs.values()) run.abort()
      if (desk.session.inbox === session.inbox) same = desk
      else {
        for (const [key, held] of desk.volatile) setAside(desk, key, held)
        desk.volatile.clear()
      }
      if (!desk.active.size) desks.delete(other)
    }
    const volatile = same?.volatile ?? new Map<string, Volatile>()
    for (const [key, held] of late.get(session.inbox) ?? []) volatile.set(key, merged(held, volatile.get(key)))
    late.delete(session.inbox)
    const desk: Desk = {
      session, orphans: new Map(), projects: new Map(), active: same?.active ?? new Map(), recovering: new Map(),
      volatile, runs: new Map(),
    }
    desks.set(id, desk)
    return desk
  }

  /** The desk a reply belongs to when it arrives: this login, or a later one of the same person on the same site. */
  function follow(desk: Desk): Desk {
    try {
      desk.session.assertCurrent()
      return desk
    } catch (error) {
      const userId = Number(desk.session.owner.userId)
      let inbox: string | undefined
      try { inbox = options.capture(userId).inbox } catch { /* Signed out, or someone else. */ }
      if (inbox !== desk.session.inbox) throw error
      return deskFor(userId)
    }
  }

  /**
   * The answer came while nobody, or someone else, was signed in. It is neither
   * shown nor written, but kept in memory for the case that the same person comes
   * back before the app ends.
   */
  function hold(desk: Desk, id: string, reply: GenerationReply, ids: { gatewayRequestId?: string; taskId?: string }): void {
    const files = reply.kind === 'content' || reply.kind === 'link' ? reply.files : undefined
    const held = desk.volatile.get(id)
    const urls = reply.kind === 'link' ? [reply.url, ...(reply.moreUrls ?? [])] : held?.urls
    const buffers = files?.length && files.every((content) => Buffer.isBuffer(content)) ? files : undefined
    if (!buffers && !urls && !ids.taskId) return
    const kept = { ...held, ...ids, files: buffers, urls }
    if ([...desks.values()].some((other) => other.session.inbox !== desk.session.inbox)) setAside(desk, id, kept)
    else desk.volatile.set(id, kept)
  }

  /** Root lock, inbox lock, same generation and no move under way, for one short step. */
  async function locked<T>(desk: Desk, work: (store: GenerationStore, root: RecoveryRoot) => Promise<T>): Promise<T> {
    const { session } = desk
    const pauses = [25, 50, 100, 200, 400, 800]
    for (let attempt = 0; ; attempt++) {
      session.assertCurrent()
      const pending = desk.root ??= recoveryRoot(session)
      let entered = false
      try {
        const root = await pending
        return await session.locked(async () => {
          await assertRecoveryRoot(root)
          entered = true
          return work(createGenerationStore(session, root, now), root)
        }, root.directory)
      } catch (error) {
        if (entered) throw error
        // After a move the next attempt opens the new folder.
        const busy = error instanceof RecoveryBusy
        if (!busy && desk.root === pending) {
          desk.root = undefined
          desk.opened = undefined
          desk.projects.clear()
        }
        if (attempt >= (busy ? pauses.length : 1)) throw error
        if (busy) await delay(pauses[attempt])
      }
    }
  }

  async function project(desk: Desk, store: GenerationStore, projectId: string) {
    const known = desk.projects.get(projectId)
    if (known) return known
    const { requests, damaged } = await store.projectRequests(projectId)
    const loaded = { damaged, requests: new Map(requests.map((request) => [request.requestId, request])) }
    desk.projects.set(projectId, loaded)
    return loaded
  }

  async function saveRequest(
    desk: Desk, store: GenerationStore, before: GenerationRequest | null, next: GenerationRequest,
  ): Promise<GenerationRequest> {
    const saved = await store.writeRequest(before, next)
    desk.projects.get(saved.projectId)?.requests.set(saved.requestId, saved)
    return saved
  }

  /** Closes a request that provably never left. Works from any point before the send. */
  async function release(
    desk: Desk, store: GenerationStore, key: GenerationKey, reason: 'cancel' | 'reconcile' = 'cancel',
  ): Promise<void> {
    let request: GenerationRequest | null
    try { request = await store.readRequest(key) } catch (error) {
      // Keep the damaged registration open. Its own project counts it when loading requests.
      if (reason !== 'reconcile') throw error
      return desk.session.assertCurrent()
    }
    if (request?.phase === 'unconfirmed') await saveRequest(desk, store, request, { ...request, phase: 'not_submitted' })
    const entry = await store.readEntry(key)
    if (entry && (entry.phase === 'registered' || entry.phase === 'armed')) {
      await store.writeEntry(entry, { ...entry, phase: 'released' })
    }
  }

  /**
   * Like locked, with the ledger compared to the folder first. The folder can
   * change during a login, and a new one does not know the orders of a lost one.
   */
  function reconciled<T>(desk: Desk, work: (store: GenerationStore, root: RecoveryRoot) => Promise<T>): Promise<T> {
    return locked(desk, async (store, root) => {
      if (desk.settled !== root) {
        await reconcile(desk, store, root)
        desk.settled = root
      }
      return work(store, root)
    })
  }

  // Before the first new request of a login and of every folder. "Armed" is
  // written last, so without it nothing was sent. With it, only the server knows.
  async function reconcile(desk: Desk, store: GenerationStore, root: RecoveryRoot): Promise<void> {
    const orphans = new Map<string, number>()
    let recent = 0
    for (const entry of await store.entries()) {
      if (entry.phase === 'registered') {
        await release(desk, store, entry, 'reconcile')
        continue
      }
      const armedAt = Date.parse(entry.armedAt ?? '')
      if (entry.trigger !== 'manual' && entry.phase !== 'released' && armedAt <= createdAt && armedAt > now() - WINDOW_MS) {
        recent += entry.unitCount
      }
      // A known charge says nothing about the work: it may still wait in the stash.
      if (entry.phase === 'armed' || entry.phase === 'settled') await settleArmed(desk, store, root, entry, orphans)
    }
    desk.orphans = orphans
    // A restart must not hand out a fresh minute, whichever account is opened first.
    if (recent && !counted.has(desk.session.inbox)) {
      void options.limiter.acquire({ units: Math.min(recent, WINDOW_UNITS) }).catch(() => undefined)
    }
    counted.add(desk.session.inbox)
  }

  function open(desk: Desk): Promise<void> {
    if (desk.opened) return desk.opened
    const opened = reconciled(desk, async () => undefined)
    desk.opened = opened
    opened.catch(() => { if (desk.opened === opened) desk.opened = undefined })
    return opened
  }

  /** The app stopped somewhere after the send. Keep what is really there, and never call it finished on a guess. */
  async function settleArmed(
    desk: Desk, store: GenerationStore, root: RecoveryRoot, entry: GenerationLedgerEntry, orphans: Map<string, number>,
  ): Promise<void> {
    let request: GenerationRequest | null
    // A damaged record is counted where the project is read.
    try { request = await store.readRequest(entry) } catch { return desk.session.assertCurrent() }
    if (!request) {
      if (entry.phase === 'armed') orphans.set(entry.projectId, (orphans.get(entry.projectId) ?? 0) + 1)
      return
    }
    if (request.phase === 'not_submitted') {
      await store.writeEntry(entry, { ...entry, phase: 'released' })
      return
    }
    // Sent before the same person signed in again, and its reply is still to come.
    if (desk.active.get(keyOf(entry)) === 'sending') return
    if (!OPEN_PHASES.has(request.phase) || request.recovery === 'disk') return
    const stashed = await findStashedResults(desk.session, root, entry, request.assets)
    if (stashed.length) {
      const assets = [...request.assets, ...stashed]
      await saveRequest(desk, store, request, {
        ...request, assets, recovery: 'disk', phase: assets.length >= entry.unitCount ? 'save_failed_after_charge' : 'pending_reconcile',
      })
    } else if (request.phase === 'unconfirmed') {
      await saveRequest(desk, store, request, { ...request, phase: 'pending_reconcile', recovery: request.taskId ? 'task' : null })
    }
  }

  function runSignal(desk: Desk, runId: string): AbortSignal {
    let controller = desk.runs.get(runId)
    if (!controller || controller.signal.aborted) desk.runs.set(runId, controller = new AbortController())
    return controller.signal
  }

  function newRun(store: GenerationStore, runId: string): GenerationRun {
    const { siteId, userId } = store.owner
    const startedAt = new Date(now()).toISOString()
    return {
      version: 1, siteId, userId, revision: 1, updatedAt: startedAt, runId, startedAt, consecutiveFailures: 0, paused: null, reason: null,
    }
  }

  async function checkRun(store: GenerationStore, runId: string): Promise<void> {
    const run = await store.readRun(runId)
    if (!run) {
      await store.writeRun(null, newRun(store, runId))
      return
    }
    if (run.paused) throw new GenerationPaused(run.paused, run.reason)
    if (now() - Date.parse(run.startedAt) >= RUN_LIMIT_MS) {
      await store.writeRun(run, { ...run, paused: 'duration', reason: null })
      throw new GenerationPaused('duration', null)
    }
  }

  async function countOutcome(store: GenerationStore, runId: string, failure: string | null): Promise<void> {
    const run = await store.readRun(runId)
    if (!run || run.paused) return
    if (failure === null) {
      if (run.consecutiveFailures) await store.writeRun(run, { ...run, consecutiveFailures: 0 })
      return
    }
    const consecutiveFailures = run.consecutiveFailures + 1
    await store.writeRun(run, consecutiveFailures < FAILURE_LIMIT
      ? { ...run, consecutiveFailures }
      : { ...run, consecutiveFailures, paused: 'failures', reason: shortReason(failure) })
  }

  /** The outcome of the request itself is already decided. A disk that is full stops the next one anyway. */
  async function count(desk: Desk, runId: string, failure: string | null): Promise<void> {
    await locked(desk, (store) => countOutcome(store, runId, failure)).catch(() => desk.session.assertCurrent())
  }

  /**
   * A task that was fetched after its run had gone on ends a row of failures.
   * One that cannot be stored is not counted: it may have been when the answer
   * broke off, and a disk that takes nothing stops the next order anyway.
   */
  async function countFetchedTask(desk: Desk, key: GenerationKey): Promise<void> {
    await locked(desk, async (store) => {
      const runId = (await store.readEntry(key))?.runId
      if (runId) await countOutcome(store, runId, null)
    }).catch(() => desk.session.assertCurrent())
  }

  /** Automatic work is neither refused nor asked about, it waits. */
  async function takeTurn(units: number, signal: AbortSignal, onQueued: ((queued: boolean) => void) | undefined): Promise<void> {
    let queued = false
    await options.limiter.acquire({ units, signal, onQueued: () => onQueued?.(queued = true) })
    if (queued) onQueued?.(false)
  }

  type Admission = { known: GenerationRequest } | { registered: GenerationRequest }

  /** Already answered by what is on disk: nothing to send, and no turn to wait for. */
  async function alreadyKnown(desk: Desk, store: GenerationStore, input: GenerationInput, key: GenerationKey): Promise<GenerationRequest | null> {
    const existing = await store.readRequest(key)
    if (existing || input.trigger === 'manual') return existing
    for (const request of (await project(desk, store, key.projectId)).requests.values()) {
      // Finished in this same run, for example before a pause: keep it.
      if (request.operationId === input.operationId && request.phase === 'saved'
        && (await store.readEntry(request))?.runId === input.runId) return request
    }
    await checkRun(store, input.runId!)
    return null
  }

  async function admit(desk: Desk, input: GenerationInput, key: GenerationKey, signal: AbortSignal): Promise<Admission> {
    const { session } = desk
    const automatic = input.trigger !== 'manual'
    return reconciled(desk, async (store, root) => {
      signal.throwIfAborted()
      const known = await alreadyKnown(desk, store, input, key)
      if (known) return { known }
      requireEvidence(!await store.readEntry(key))
      const { requests, damaged } = await project(desk, store, key.projectId)
      const earlier = [...requests.values()].filter((request) => request.operationId === input.operationId)
      const open = damaged > 0 || desk.orphans.has(key.projectId) || earlier.some((request) => OPEN_PHASES.has(request.phase)
        || (automatic && request.phase === 'failed_unverified'))
      if (open && (automatic || !input.startNew)) throw new GenerationNotSubmitted(generationUnresolvedMessage)
      const directory = probeGenerationOutput(session, root, key)
      const full = describeInsufficientDiskSpace(
        await (options.readSpace ?? readDiskSpace)(directory), paidGenerationMinimumFreeBytes)
      session.assertCurrent()
      if (full) throw new GenerationNotSubmitted(generationNotSubmittedMessage + full)

      const { siteId, userId } = session.owner
      const createdAt = new Date(now()).toISOString()
      const envelope = { version: 1 as const, siteId, userId, revision: 1, updatedAt: createdAt, ...key }
      try {
        const entry: GenerationLedgerEntry = await store.writeEntry(null, {
          ...envelope, trigger: input.trigger, taskGroupId: input.taskGroupId ?? null, runId: automatic ? input.runId! : null,
          unitCount: input.unitCount, settledMicros: null, billingSource: null, phase: 'registered', registeredAt: createdAt,
          armedAt: null,
        })
        const registered = await saveRequest(desk, store, null, {
          ...envelope, operationId: input.operationId, createdAt, phase: 'unconfirmed', gatewayRequestId: null, taskId: null,
          settlement: null, chargeSource: null, recheckCount: 0, nextCheckAt: null, recovery: null, assets: [],
        })
        await store.writeEntry(entry, { ...entry, phase: 'armed', armedAt: new Date(now()).toISOString() })
        return { registered }
      } catch {
        // Not sent, whichever of the three writes failed. If this cannot be
        // recorded either, the next login finds the same facts on disk.
        await release(desk, store, key).catch(() => undefined)
        throw new GenerationNotSubmitted()
      }
    })
  }

  function withHeldIds(desk: Desk, request: GenerationRequest): GenerationRequest {
    const held = desk.volatile.get(keyOf(request))
    return {
      ...request, gatewayRequestId: request.gatewayRequestId ?? held?.gatewayRequestId ?? null, taskId: request.taskId ?? held?.taskId ?? null,
    }
  }

  async function update(
    desk: Desk, key: GenerationKey, change: (request: GenerationRequest) => Partial<GenerationRequest>,
    after?: (store: GenerationStore) => Promise<void>,
  ): Promise<GenerationRequest> {
    return locked(desk, async (store) => {
      const request = await store.readRequest(key)
      requireEvidence(request)
      const known = withHeldIds(desk, request)
      const saved = await saveRequest(desk, store, request, { ...known, ...change(known) })
      const held = desk.volatile.get(keyOf(key))
      if (held && !held.files && !held.urls) desk.volatile.delete(keyOf(key))
      await after?.(store)
      return saved
    })
  }

  /**
   * After the send a disk that takes no more records must not cost the result.
   * What could not be written stays in memory for this login, and the answer
   * shown is the true one.
   */
  async function record(
    desk: Desk, base: GenerationRequest, change: (request: GenerationRequest) => Partial<GenerationRequest>,
  ): Promise<GenerationRequest> {
    try { return await update(desk, base, change) } catch {
      desk.session.assertCurrent()
      const known = withHeldIds(desk, base)
      const wanted = { ...known, ...change(known) }
      const { gatewayRequestId, taskId } = wanted
      if (gatewayRequestId !== base.gatewayRequestId || taskId !== base.taskId) {
        desk.volatile.set(keyOf(base), { ...desk.volatile.get(keyOf(base)), gatewayRequestId, taskId })
      }
      return wanted
    }
  }

  /** Stash, then record, then publish. Each step can be repeated on its own after an interruption. */
  async function keep(desk: Desk, base: GenerationRequest, files: GenerationContent[]): Promise<GenerationRequest> {
    // A later download adds to the pictures already published from this reply.
    const published = base.recovery === 'memory' || base.recovery === 'temp-url'
      ? base.assets.filter((asset) => asset.relativePath.startsWith('assets/')) : []
    requireEvidence(files.length > 0 && files.length + published.length <= 64)
    const key = { projectId: base.projectId, requestId: base.requestId }
    const assertCurrent = desk.session.assertCurrent
    const assets = [...published]
    const held = desk.volatile.get(keyOf(key))
    try {
      const root = await locked(desk, async (_store, current) => current)
      // Kept in memory although some of it was already written: use that copy instead of leaving it behind.
      const written = held?.files ? await findStashedResults(desk.session, root, key, []) : []
      for (const content of files) {
        const sha256 = Buffer.isBuffer(content) ? createHash('sha256').update(content).digest('hex') : null
        const at = written.findIndex((asset) => asset.sha256 === sha256)
        assets.push(at >= 0 ? written.splice(at, 1)[0] : await stashGenerationResult(root, key, content, assertCurrent))
      }
      // A restart between staging and publication loses the addresses. Do not mistake the staged subset for a complete order.
      await update(desk, key, () => ({
        phase: held?.urls || held?.expired ? 'pending_reconcile' : 'save_failed_after_charge', recovery: 'disk', assets,
      }))
    } catch {
      // The server has already done the work. These bytes may be the only copy.
      try { assertCurrent() } catch (gone) {
        hold(desk, keyOf(key), { kind: 'content', files }, {})
        throw gone
      }
      const buffers = files.every((content) => Buffer.isBuffer(content))
      if (buffers) desk.volatile.set(keyOf(key), { ...desk.volatile.get(keyOf(key)), files })
      return record(desk, base, (request) => ({
        phase: 'save_failed_after_charge', assets: published, recovery: buffers ? 'memory' : request.taskId ? 'task' : null,
      }))
    }
    if (held?.urls) desk.volatile.set(keyOf(key), { urls: held.urls, expired: held.expired })
    else desk.volatile.delete(keyOf(key))
    return publish(desk, key).catch(async () => {
      assertCurrent()
      return locked(desk, async (store) => {
        const request = await store.readRequest(key)
        requireEvidence(request)
        return request
      })
    })
  }

  async function publish(desk: Desk, key: GenerationKey): Promise<GenerationRequest> {
    const { session } = desk
    return locked(desk, async (store, root) => {
      const request = await store.readRequest(key)
      requireEvidence(request && request.recovery === 'disk' && request.assets.length)
      const assets: GenerationAsset[] = []
      for (const asset of request.assets) assets.push(await publishGenerationResult(session, root, key, asset))
      // Found after an interruption, and fewer than ordered: these are kept, the rest still has to be checked.
      const partial = request.phase === 'pending_reconcile'
      const pending = desk.volatile.get(keyOf(key))?.urls
      const saved = await saveRequest(desk, store, request, pending
        ? { ...request, phase: 'save_failed_after_charge', recovery: 'temp-url', assets }
        : partial ? { ...request, recovery: request.taskId ? 'task' : null, assets }
          : { ...request, phase: 'saved', recovery: null, assets })
      // The works are safe. A leftover copy costs space, not a result.
      for (const asset of assets) {
        try { discardGenerationStash(session, root, key, asset) } catch { session.assertCurrent() }
      }
      return saved
    })
  }

  function validate(input: GenerationInput): GenerationKey {
    const automatic = input.trigger !== 'manual'
    requireEvidence(generationTriggers.includes(input.trigger) && isRecoveryUuid(input.projectId) && isRecoveryUuid(input.operationId)
      && (input.requestId === undefined || isRecoveryUuid(input.requestId))
      && (automatic ? isRecoveryUuid(input.runId) : !input.runId)
      && (input.taskGroupId === undefined || input.taskGroupId === null || isRecoveryUuid(input.taskGroupId)))
    const limit = automatic ? AUTOMATIC_UNIT_LIMIT : MANUAL_UNIT_LIMIT
    if (!Number.isSafeInteger(input.unitCount) || input.unitCount < 1 || input.unitCount > limit) {
      throw new GenerationNotSubmitted(`一次最多生成 ${limit} 个，请减少数量。`)
    }
    return { projectId: input.projectId, requestId: input.requestId ?? randomUUID() }
  }

  async function generate(
    userId: number, input: GenerationInput, send: (context: GenerationSendContext) => Promise<GenerationReply>,
    controls: { signal?: AbortSignal; onQueued?(queued: boolean): void } = {},
  ): Promise<GenerationResult> {
    const key = validate(input)
    let desk = deskFor(userId)
    const { session, active } = desk
    const id = keyOf(key)
    const automatic = input.trigger !== 'manual'
    const signals = [controls.signal, automatic ? runSignal(desk, input.runId!) : undefined]
    const signal = AbortSignal.any(signals.filter((entry) => entry !== undefined))
    // Two clicks in the same moment share the id before either reached the disk.
    if (active.has(id)) throw new GenerationNotSubmitted('这次生成已经在进行，不用再点。')
    // A retry may itself be opening a previous login's unfinished request.
    active.set(id, 'opening')
    try {
      await open(desk)
      if (automatic) {
        const finished = await locked(desk, (store) => alreadyKnown(desk, store, input, key))
        if (finished) return { request: finished, sent: false }
        await takeTurn(input.unitCount, signal, controls.onQueued)
      }
      session.assertCurrent()
      const admission = await admit(desk, input, key, signal)
      if ('known' in admission) return { request: admission.known, sent: false }
      active.set(id, 'sending')
      let known = admission.registered
      try {
        session.assertCurrent()
        signal.throwIfAborted()
      } catch (error) {
        await locked(desk, (store) => release(desk, store, key)).catch(() => undefined)
        throw error
      }

      const ids: { gatewayRequestId?: string; taskId?: string } = {}
      const withIds = (request: GenerationRequest) => ({
        gatewayRequestId: request.gatewayRequestId ?? ids.gatewayRequestId ?? null,
        taskId: request.taskId ?? ids.taskId ?? null,
      })
      const note: GenerationSendContext['note'] = async (received) => {
        for (const name of ['gatewayRequestId', 'taskId'] as const) {
          const value = received[name]
          if (value !== undefined && isServerId(value)) ids[name] ??= value
        }
        // A failed write is made good when the reply is recorded.
        desk = follow(desk)
        known = await record(desk, known, withIds)
      }
      let reply: GenerationReply
      try {
        reply = await send({ ...key, signal, note })
        // An answer without a result or a task number tells nothing about the charge.
        if ((reply.kind === 'content' && !reply.files.length) || (reply.kind === 'task' && !ids.taskId)) {
          throw new Error('服务没有返回可用的结果，请先核对用量记录。')
        }
      } catch (error) {
        try { desk = follow(desk) } catch (gone) {
          // A task number that came while signed out is the only way to the paid result.
          hold(desk, id, { kind: 'task' }, ids)
          throw gone
        }
        if (error instanceof GenerationNotSubmitted) {
          await locked(desk, async (store) => {
            await release(desk, store, key)
            if (automatic) await countOutcome(store, input.runId!, error.message)
          }).catch(() => undefined) // Unwritten, the order stays open. That must not hide that nothing was sent.
          throw error
        }
        // Sent, and no usable answer. It may have been charged, so it stays open.
        const stopped = signal.aborted
        await record(desk, known, (request) => {
          const ids = withIds(request)
          return { ...ids, phase: 'pending_reconcile', recovery: ids.taskId ? 'task' : null }
        })
        if (automatic && !stopped) await count(desk, input.runId!, '生成没有完成，结果待核对')
        throw error
      }
      try { desk = follow(desk) } catch (error) {
        hold(desk, id, reply, ids)
        throw error
      }
      /** Signing out between the answer and its record must not cost the answer either. */
      const noted = (change: Parameters<typeof record>[2]) => record(desk, known, change).catch((error: unknown) => {
        hold(desk, id, reply, ids)
        throw error
      })
      let request: GenerationRequest
      if (reply.kind === 'content') {
        // Stash the only copy first. keep's update writes any ids that note could not save.
        if (ids.gatewayRequestId || ids.taskId) desk.volatile.set(id, { ...desk.volatile.get(id), ...ids })
        request = await keep(desk, known, reply.files)
      } else if (reply.kind === 'task') {
        request = await noted((before) => ({ ...withIds(before), phase: 'pending_reconcile', recovery: 'task' }))
      } else if (reply.kind === 'link') {
        desk.volatile.set(id, { ...desk.volatile.get(id), ...ids, urls: [reply.url, ...(reply.moreUrls ?? [])] })
        request = reply.files?.length ? await keep(desk, known, reply.files) : await noted((before) => ({
          ...withIds(before), phase: 'save_failed_after_charge', recovery: 'temp-url',
        }))
      } else {
        request = await record(desk, known, (before) => ({ ...withIds(before), phase: 'failed_unverified', recovery: null }))
      }
      if (automatic) {
        const failure = reply.kind === 'failed' ? reply.reason
          : request.phase === 'save_failed_after_charge' ? notStoredReason : null
        if (reply.kind !== 'task') await count(desk, input.runId!, failure)
      }
      return { request, sent: true }
    } finally {
      active.delete(id)
    }
  }

  function effective(desk: Desk, saved: GenerationRequest): GenerationRequest {
    const request = withHeldIds(desk, saved)
    if (request.phase === 'saved' || desk.active.has(keyOf(saved))) return request
    const held = desk.volatile.get(keyOf(saved))
    if (held?.files || held?.urls) {
      const recovery = held.files ? 'memory' : request.recovery === 'disk' ? 'disk' : 'temp-url'
      return { ...request, phase: 'save_failed_after_charge', recovery }
    }
    const open = request.phase === 'unconfirmed'
    const lost = open || request.recovery === null || request.recovery === 'memory' || request.recovery === 'temp-url'
    if (!OPEN_PHASES.has(request.phase) || !lost) return request
    return { ...request, phase: open ? 'pending_reconcile' : request.phase, recovery: request.taskId ? 'task' : null }
  }

  /**
   * The order as the folder has it. What the folder does not know is filled in
   * from `remembered`: it may have taken no more records when the task number
   * came, or the disk with the record is gone for good and a new, empty folder
   * took its place while the task was still being waited for. The ledger stayed
   * on this computer and proves that the order is real, so its record is made again.
   */
  async function reenter(desk: Desk, store: GenerationStore, key: GenerationKey, remembered: GenerationRequest | undefined): Promise<GenerationRequest> {
    const saved = await store.readRequest(key)
    if (saved && (saved.taskId || !remembered?.taskId || !OPEN_PHASES.has(saved.phase))) return saved
    // The replacement drive has no request file. A picture has no server task
    // number either. Only this account's live bytes or links plus its original
    // armed ledger entry can establish that there is something to recover.
    if (!saved && remembered && !remembered.taskId) {
      const held = desk.volatile.get(keyOf(key))
      requireEvidence(remembered.siteId === store.owner.siteId && remembered.userId === store.owner.userId
        && keyOf(remembered) === keyOf(key) && remembered.phase === 'save_failed_after_charge'
        && ((remembered.recovery === 'memory' && held?.files?.length) || (remembered.recovery === 'temp-url' && held?.urls?.length)))
      const entry = await store.readEntry(key)
      requireEvidence((entry?.phase === 'armed' || entry?.phase === 'settled') && entry.registeredAt === remembered.createdAt)
      desk.settled = undefined
      return saveRequest(desk, store, null, { ...remembered, assets: [] })
    }
    requireEvidence(remembered?.taskId && keyOf(remembered) === keyOf(key))
    if (saved) {
      return saveRequest(desk, store, saved, {
        ...saved, taskId: remembered.taskId, gatewayRequestId: saved.gatewayRequestId ?? remembered.gatewayRequestId,
      })
    }
    const entry = await store.readEntry(key)
    requireEvidence(entry?.phase === 'armed' || entry?.phase === 'settled')
    // It was counted as an order without a record. Count again.
    desk.settled = undefined
    return saveRequest(desk, store, null, { ...remembered, phase: 'pending_reconcile', recovery: 'task', assets: [] })
  }

  /** Puts an accepted order back into the folder, see reenter. Nothing is sent, asked or fetched here. */
  async function restore(userId: number, key: GenerationKey, remembered: GenerationRequest): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    await open(desk)
    requireEvidence(!desk.active.has(keyOf(key)))
    return effective(desk, await locked(desk, (store) => reenter(desk, store, key, remembered)))
  }

  /**
   * Saves or fetches a result that is already paid for. There is no way to send
   * a generation from here. Two clicks share one attempt. `task` throws
   * GenerationTaskFailed only when the server itself says the task failed.
   * `remembered` is the order as it was before its folder was lost, see reenter.
   */
  function recover(userId: number, key: GenerationKey, sources: {
    task?(taskId: string, signal: AbortSignal): Promise<GenerationContent[]>
    download?(url: string, signal: AbortSignal): Promise<{ status: number; files: GenerationContent[] }>
  } = {}, remembered?: GenerationRequest): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    const id = keyOf(key)
    const running = desk.recovering.get(id)
    if (running) return running
    const work = (async () => {
      await open(desk)
      requireEvidence(!desk.active.has(id))
      const saved = await locked(desk, (store) => reenter(desk, store, key, remembered))
      if (saved.phase === 'saved') return saved
      let request = effective(desk, saved)
      const signal = AbortSignal.timeout(30 * 60_000)
      if (request.recovery === 'disk' || request.recovery === 'memory') {
        const files = desk.volatile.get(id)?.files
        if (files) request = await keep(desk, request, files)
        else request = await publish(desk, key)
        if (request.recovery !== 'temp-url' || !sources.download) return request
      }
      const held = desk.volatile.get(id)
      if (request.recovery === 'temp-url' && held?.urls && sources.download) {
        const files: GenerationContent[] = []
        const retry: string[] = []
        let expired = held.expired
        for (const url of held.urls) {
          desk.session.assertCurrent()
          const reply = signal.aborted ? null : await sources.download(url, signal).catch(() => null)
          desk.session.assertCurrent()
          if (reply?.status === 200 && reply.files.length) files.push(...reply.files)
          else if (reply && [403, 404, 410].includes(reply.status)) expired = true
          else retry.push(url)
        }
        desk.volatile.set(id, { ...held, urls: retry.length ? retry : undefined, expired })
        if (files.length) return keep(desk, request, files)
        if (retry.length) throw new Error('下载没有完成，请稍后再试。')
        await record(desk, request, (before) => ({
          phase: before.assets.length ? 'pending_reconcile' : before.phase, recovery: before.taskId ? 'task' : null,
        }))
        throw new Error(generationLostMessage)
      }
      if (request.recovery === 'task' && request.taskId && sources.task) {
        const open = request.phase === 'pending_reconcile'
        let files: GenerationContent[]
        try { files = await sources.task(request.taskId, signal) } catch (error) {
          // Only the server's own word ends an open order. Anything else, a refused check included, leaves it to be asked again.
          if (!(error instanceof GenerationTaskFailed) || !open || request.assets.length) throw error
          desk.session.assertCurrent()
          return record(desk, request, () => ({ phase: 'failed_unverified', recovery: null }))
        }
        desk.session.assertCurrent()
        const result = await keep(desk, request, files)
        // Its outcome was still open when the run went on. A result that is already there was counted then.
        if (open && result.phase === 'saved') await countFetchedTask(desk, key)
        return result
      }
      if (request.recovery !== saved.recovery || request.phase !== saved.phase) {
        await update(desk, key, () => ({ phase: request.phase, recovery: request.recovery }))
      }
      throw new Error(generationLostMessage)
    })().finally(() => { if (desk.recovering.get(id) === work) desk.recovering.delete(id) })
    desk.recovering.set(id, work)
    return work
  }

  /**
   * Complete evidence only: every charge and refund of this request, read back from the account.
   * `ended` says that the order itself is over. One that is still running may show no charge yet.
   */
  async function settle(
    userId: number, key: GenerationKey, settlement: GenerationSettlement, charge: { source: string | null; micros: number; ended: boolean },
    expected?: GenerationRequest,
  ): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    await open(desk)
    return update(desk, key, (request) => {
      // A manual lookup runs outside the lock. Do not let its answer overwrite a
      // newer check, a recovered picture or another copy after a folder change.
      if (expected) requireEvidence(request.revision === expected.revision && request.phase === expected.phase
        && request.gatewayRequestId === expected.gatewayRequestId && request.operationId === expected.operationId
        && request.createdAt === expected.createdAt && !request.settlement && !request.taskId && !request.recovery
        && !request.assets.length && !desk.recovering.has(keyOf(key)))
      requireEvidence(!desk.active.has(keyOf(key)) && request.phase !== 'not_submitted' && request.phase !== 'unconfirmed'
        && (charge.ended || request.phase !== 'pending_reconcile')
        && (!request.settlement || (request.settlement.debitQuota === settlement.debitQuota
          && request.settlement.refundQuota === settlement.refundQuota)))
      // An unclear order that brought nothing is over once it is proven to have cost nothing.
      const held = desk.volatile.get(keyOf(key))
      if (expected) requireEvidence(!held?.files && !held?.urls)
      const empty = (request.phase === 'pending_reconcile' || request.phase === 'save_failed_after_charge')
        && !request.recovery && !request.taskId && !request.assets.length && !held?.files && !held?.urls
      const ended = request.phase.startsWith('failed_') || empty
      return {
        settlement: request.settlement ?? settlement, chargeSource: charge.source, nextCheckAt: null,
        phase: ended && settlement.debitQuota === 0 ? 'failed_confirmed_zero'
          : ended && settlement.debitQuota === settlement.refundQuota ? 'failed_refunded_zero' : request.phase,
      }
    }, async (store) => {
      const entry = await store.readEntry(key)
      if (entry?.phase === 'armed') {
        await store.writeEntry(entry, { ...entry, phase: 'settled', settledMicros: charge.micros, billingSource: charge.source })
      }
    })
  }

  /** One more look at the account's records that proved nothing yet. */
  async function noteRecheck(userId: number, key: GenerationKey, nextCheckAt: string | null): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    return update(desk, key, (request) => ({ recheckCount: request.recheckCount + 1, nextCheckAt }))
  }

  /** A number that the disk would not take when it came is written with the next look at its project. Quitting must not cost it. */
  async function writeHeldIds(desk: Desk, store: GenerationStore, requests: readonly GenerationRequest[]): Promise<void> {
    for (const request of requests) {
      const known = withHeldIds(desk, request)
      if (known.taskId === request.taskId || desk.active.has(keyOf(request))) continue
      await saveRequest(desk, store, request, known)
      const held = desk.volatile.get(keyOf(request))
      if (held && !held.files && !held.urls) desk.volatile.delete(keyOf(request))
    }
  }

  async function list(userId: number, projectId: string): Promise<{ requests: GenerationRequest[]; damaged: number }> {
    const desk = deskFor(userId)
    await open(desk)
    return reconciled(desk, async (store) => {
      const { requests, damaged } = await project(desk, store, projectId)
      await writeHeldIds(desk, store, [...requests.values()]).catch(() => desk.session.assertCurrent())
      return {
        requests: [...requests.values()].map((request) => effective(desk, request)), damaged: damaged + (desk.orphans.get(projectId) ?? 0),
      }
    })
  }

  /** An earlier login of the same person that still has something on its way shares its list with the current one. */
  function unsavedLists(): Set<Map<string, Volatile>> {
    return new Set([...[...desks.values()].map((desk) => desk.volatile), ...late.values()])
  }

  async function changeRun(userId: number, runId: string, change: Partial<GenerationRun>): Promise<void> {
    await locked(deskFor(userId), async (store) => {
      // Stopped before its first request: remember that as well.
      const run = await store.readRun(runId)
      await store.writeRun(run, { ...(run ?? newRun(store, runId)), ...change })
    })
  }

  return {
    generate, recover, restore, settle, noteRecheck, list,
    /** For works made outside a canvas project, such as the image page. */
    standaloneProject: (userId: number) => locked(deskFor(userId), (store) => store.standaloneProject()),
    inspectRun: (userId: number, runId: string) => locked(deskFor(userId), (store) => store.readRun(runId)),
    /** The customer's click. Counts start again; what is finished stays finished. */
    continueRun: (userId: number, runId: string) => changeRun(userId, runId, {
      paused: null, reason: null, consecutiveFailures: 0, startedAt: new Date(now()).toISOString(),
    }),
    /** Takes effect in memory first, so nothing waiting in line can still go out. */
    stopRun: (userId: number, runId: string) => {
      deskFor(userId).runs.get(runId)?.abort()
      return changeRun(userId, runId, { paused: 'stopped', reason: null })
    },
    /** Before an exit, and as RecoveryTakeoverOptions.hasActiveGeneration before a change of media folder. */
    hasActiveRequests: () => [...desks.values()].some((desk) => desk.active.size > 0 || desk.recovering.size > 0),
    /** Whether the bytes or addresses of this order are in memory only, for whichever account it is. */
    isHeld: (key: GenerationKey): boolean => [...unsavedLists()].some((list) => {
      const held = list.get(keyOf(key))
      return Boolean(held?.files || held?.urls)
    }),
    /** Works, or the task numbers needed to fetch them, that would be gone for good after quitting. With an account, only its own. */
    countUnsavedResults: (userId?: number) => {
      let lists: Iterable<Map<string, Volatile>> = unsavedLists()
      if (userId !== undefined) {
        const { inbox } = options.capture(userId)
        lists = new Set([...[...desks.values()].filter((desk) => desk.session.inbox === inbox).map((desk) => desk.volatile), late.get(inbox) ?? new Map()])
      }
      return [...lists].reduce((total, list) => total + list.size, 0)
    },
  }
}

export type GenerationDesk = ReturnType<typeof createGenerationDesk>
