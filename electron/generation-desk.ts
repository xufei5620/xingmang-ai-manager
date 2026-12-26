import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describeInsufficientDiskSpace, paidGenerationMinimumFreeBytes, readDiskSpace } from './disk-space'
import { requireEvidence, RecoveryBusy, type RecoverySession } from './recovery-account'
import { recoveryRoot } from './recovery-delivery'
import { isRecoveryUuid } from './recovery-inbox-v1'
import { assertRecoveryRoot, type RecoveryRoot } from './recovery-media-root'
import {
  discardGenerationStash, probeGenerationOutput, publishGenerationResult, stashGenerationResult, type GenerationContent,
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
  /** The server answered with a short-lived address and the download did not finish. */
  | { kind: 'link'; url: string }
  | { kind: 'failed'; reason: string }

export interface GenerationResult {
  request: GenerationRequest
  /** False when an identical request was already known, so nothing was sent. */
  sent: boolean
}

export interface GenerationDeskOptions {
  capture(userId: number): RecoverySession
  now?(): number
  wait?(milliseconds: number, signal: AbortSignal): Promise<unknown>
  readSpace?: typeof readDiskSpace
}

interface Volatile {
  files?: GenerationContent[]
  url?: string
}

/** Everything known for one login. A later login starts from the files alone. */
interface Desk {
  session: RecoverySession
  root?: Promise<RecoveryRoot>
  opened?: Promise<void>
  window: { key: string; at: number; units: number }[]
  projects: Map<string, { requests: Map<string, GenerationRequest>; damaged: number }>
  line: Promise<void>
  active: Set<string>
  recovering: Map<string, Promise<GenerationRequest>>
  volatile: Map<string, Volatile>
  runs: Map<string, AbortController>
}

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
  const wait = options.wait ?? ((milliseconds: number, signal: AbortSignal) => delay(milliseconds, undefined, { signal }))
  const desks = new Map<string, Desk>()

  function deskFor(userId: number): Desk {
    const session = options.capture(userId)
    const id = JSON.stringify([session.inbox, session.revision])
    const known = desks.get(id)
    if (known) return known
    // Another login ended. Nothing of it may be shown, continued or downloaded.
    for (const [other, desk] of desks) {
      for (const run of desk.runs.values()) run.abort()
      desk.volatile.clear()
      if (!desk.active.size) desks.delete(other)
    }
    const desk: Desk = {
      session, window: [], projects: new Map(), line: Promise.resolve(), active: new Set(), recovering: new Map(),
      volatile: new Map(), runs: new Map(),
    }
    desks.set(id, desk)
    return desk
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
  async function release(desk: Desk, store: GenerationStore, key: GenerationKey): Promise<void> {
    const request = await store.readRequest(key)
    if (request?.phase === 'unconfirmed') await saveRequest(desk, store, request, { ...request, phase: 'not_submitted' })
    const entry = await store.readEntry(key)
    if (entry && (entry.phase === 'registered' || entry.phase === 'armed')) {
      await store.writeEntry(entry, { ...entry, phase: 'released' })
    }
    desk.window = desk.window.filter((item) => item.key !== keyOf(key))
  }

  // Runs once per login, before the first new request. "Armed" is written last,
  // so without it nothing was sent. With it, only the server knows.
  function open(desk: Desk): Promise<void> {
    if (desk.opened) return desk.opened
    const opened = locked(desk, async (store) => {
      for (const entry of await store.entries()) {
        if (entry.phase === 'registered') {
          await release(desk, store, entry)
          continue
        }
        if (entry.trigger !== 'manual' && entry.phase !== 'released') {
          desk.window.push({ key: keyOf(entry), at: Date.parse(entry.armedAt ?? entry.registeredAt), units: entry.unitCount })
        }
        if (entry.phase !== 'armed') continue
        const request = await store.readRequest(entry).catch(() => null)
        if (request?.phase === 'not_submitted') await store.writeEntry(entry, { ...entry, phase: 'released' })
        else if (request?.phase === 'unconfirmed') {
          await saveRequest(desk, store, request, {
            ...request, phase: 'pending_reconcile', recovery: request.taskId ? 'task' : null,
          })
        }
      }
    })
    desk.opened = opened
    opened.catch(() => {
      desk.window = []
      if (desk.opened === opened) desk.opened = undefined
    })
    return opened
  }

  function usedUnits(desk: Desk): number {
    const time = now()
    // A clock that was set back must not hold the line for hours.
    desk.window = desk.window.filter((item) => item.at > time - WINDOW_MS && item.at <= time + WINDOW_MS)
    return desk.window.reduce((total, item) => total + item.units, 0)
  }

  function nextRoom(desk: Desk, units: number): number {
    let used = usedUnits(desk)
    for (const item of [...desk.window].sort((left, right) => left.at - right.at)) {
      used -= item.units
      if (used + units <= WINDOW_UNITS) return Math.max(1, item.at + WINDOW_MS - now())
    }
    return WINDOW_MS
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

  type Admission = { known: GenerationRequest } | { key: GenerationKey }

  async function admit(desk: Desk, input: GenerationInput, key: GenerationKey, signal: AbortSignal): Promise<Admission> {
    const { session } = desk
    const automatic = input.trigger !== 'manual'
    return locked(desk, async (store, root) => {
      signal.throwIfAborted()
      const existing = await store.readRequest(key)
      if (existing) return { known: existing }
      requireEvidence(!await store.readEntry(key))
      const { requests, damaged } = await project(desk, store, key.projectId)
      const earlier = [...requests.values()].filter((request) => request.operationId === input.operationId)
      if (automatic) {
        for (const request of earlier) {
          // Finished in this same run, for example before a pause: keep it.
          if (request.phase === 'saved' && (await store.readEntry(request))?.runId === input.runId) return { known: request }
        }
      }
      const open = damaged > 0 || earlier.some((request) => OPEN_PHASES.has(request.phase)
        || (automatic && request.phase === 'failed_unverified'))
      if (open && (automatic || !input.startNew)) throw new GenerationNotSubmitted(generationUnresolvedMessage)
      if (automatic) await checkRun(store, input.runId!)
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
        await saveRequest(desk, store, null, {
          ...envelope, operationId: input.operationId, createdAt, phase: 'unconfirmed', gatewayRequestId: null, taskId: null,
          settlement: null, chargeSource: null, recheckCount: 0, nextCheckAt: null, recovery: null, assets: [],
        })
        const armedAt = now()
        await store.writeEntry(entry, { ...entry, phase: 'armed', armedAt: new Date(armedAt).toISOString() })
        if (automatic) desk.window.push({ key: keyOf(key), at: armedAt, units: input.unitCount })
      } catch {
        // Not sent, whichever of the three writes failed. If this cannot be
        // recorded either, the next login finds the same facts on disk.
        await release(desk, store, key).catch(() => undefined)
        throw new GenerationNotSubmitted()
      }
      return { key }
    })
  }

  /** Automatic work waits its turn in one line per account. It is neither refused nor asked about. */
  async function inLine(
    desk: Desk, units: number, signal: AbortSignal, onQueued: ((queued: boolean) => void) | undefined,
    work: () => Promise<Admission>,
  ): Promise<Admission> {
    const before = desk.line
    let leave = () => {}
    desk.line = new Promise<void>((resolve) => { leave = resolve })
    let queued = false
    try {
      const stopped = new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      stopped.catch(() => undefined)
      if (usedUnits(desk) + units > WINDOW_UNITS) onQueued?.(queued = true)
      await Promise.race([before, stopped])
      while (usedUnits(desk) + units > WINDOW_UNITS) {
        if (!queued) onQueued?.(queued = true)
        await wait(nextRoom(desk, units), signal)
        signal.throwIfAborted()
        desk.session.assertCurrent()
      }
      if (queued) onQueued?.(false)
      return await work()
    } finally {
      // Leaving early must not let the next one pass someone still in front.
      void before.then(leave)
    }
  }

  async function update(
    desk: Desk, key: GenerationKey, change: (request: GenerationRequest) => Partial<GenerationRequest>,
    after?: (store: GenerationStore) => Promise<void>,
  ): Promise<GenerationRequest> {
    return locked(desk, async (store) => {
      const request = await store.readRequest(key)
      requireEvidence(request)
      const saved = await saveRequest(desk, store, request, { ...request, ...change(request) })
      await after?.(store)
      return saved
    })
  }

  /** Stash, then record, then publish. Each step can be repeated on its own after an interruption. */
  async function keep(desk: Desk, key: GenerationKey, files: GenerationContent[]): Promise<GenerationRequest> {
    requireEvidence(files.length > 0 && files.length <= 64)
    const assertCurrent = desk.session.assertCurrent
    let assets: GenerationAsset[] = []
    try {
      const root = await locked(desk, async (_store, current) => current)
      for (const content of files) assets.push(await stashGenerationResult(root, key, content, assertCurrent))
      await update(desk, key, () => ({ phase: 'save_failed_after_charge', recovery: 'disk', assets }))
    } catch {
      assertCurrent()
      // The server has already done the work. These bytes may be the only copy.
      const buffers = files.every((content) => Buffer.isBuffer(content))
      if (buffers) desk.volatile.set(keyOf(key), { files })
      assets = []
      return update(desk, key, (request) => ({
        phase: 'save_failed_after_charge', assets, recovery: buffers ? 'memory' : request.taskId ? 'task' : null,
      }))
    }
    desk.volatile.delete(keyOf(key))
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
      const saved = await saveRequest(desk, store, request, { ...request, phase: 'saved', recovery: null, assets })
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
    const desk = deskFor(userId)
    const { session } = desk
    const id = keyOf(key)
    const automatic = input.trigger !== 'manual'
    const signals = [controls.signal, automatic ? runSignal(desk, input.runId!) : undefined]
    const signal = AbortSignal.any(signals.filter((entry) => entry !== undefined))
    // Two clicks in the same moment share the id before either reached the disk.
    if (desk.active.has(id)) throw new GenerationNotSubmitted('这次生成已经在进行，不用再点。')
    desk.active.add(id)
    try {
      await open(desk)
      const work = () => admit(desk, input, key, signal)
      const admission = automatic ? await inLine(desk, input.unitCount, signal, controls.onQueued, work) : await work()
      if ('known' in admission) return { request: admission.known, sent: false }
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
        await update(desk, key, withIds).catch(() => session.assertCurrent())
      }
      let reply: GenerationReply
      try {
        reply = await send({ ...key, signal, note })
        // An answer without a result or a task number tells nothing about the charge.
        if ((reply.kind === 'content' && !reply.files.length) || (reply.kind === 'task' && !ids.taskId)) {
          throw new Error('服务没有返回可用的结果，请先核对用量记录。')
        }
      } catch (error) {
        session.assertCurrent()
        if (error instanceof GenerationNotSubmitted) {
          await locked(desk, async (store) => {
            await release(desk, store, key)
            if (automatic) await countOutcome(store, input.runId!, error.message)
          })
          throw error
        }
        // Sent, and no usable answer. It may have been charged, so it stays open.
        const stopped = signal.aborted
        await update(desk, key, (request) => {
          const known = withIds(request)
          return { ...known, phase: 'pending_reconcile', recovery: known.taskId ? 'task' : null }
        }, async (store) => {
          if (automatic && !stopped) await countOutcome(store, input.runId!, '生成没有完成，结果待核对')
        })
        throw error
      }
      session.assertCurrent()
      let request: GenerationRequest
      if (reply.kind === 'content') {
        await update(desk, key, withIds).catch(() => session.assertCurrent())
        request = await keep(desk, key, reply.files)
      } else if (reply.kind === 'task') {
        request = await update(desk, key, (before) => ({ ...withIds(before), phase: 'pending_reconcile', recovery: 'task' }))
      } else if (reply.kind === 'link') {
        desk.volatile.set(id, { url: reply.url })
        request = await update(desk, key, (before) => ({
          ...withIds(before), phase: 'save_failed_after_charge', recovery: 'temp-url',
        }))
      } else {
        request = await update(desk, key, (before) => ({ ...withIds(before), phase: 'failed_unverified', recovery: null }))
      }
      if (automatic) {
        const failure = reply.kind === 'failed' ? reply.reason
          : request.phase === 'save_failed_after_charge' ? '作品没有存下来' : null
        if (reply.kind !== 'task') await locked(desk, (store) => countOutcome(store, input.runId!, failure))
      }
      return { request, sent: true }
    } finally {
      desk.active.delete(id)
    }
  }

  function effective(desk: Desk, request: GenerationRequest): GenerationRequest {
    const lost = (request.recovery === 'memory' || request.recovery === 'temp-url') && !desk.volatile.has(keyOf(request))
    return lost ? { ...request, recovery: request.taskId ? 'task' : null } : request
  }

  /**
   * Saves or fetches a result that is already paid for. There is no way to send
   * a generation from here. Two clicks share one attempt.
   */
  function recover(userId: number, key: GenerationKey, sources: {
    task?(taskId: string, signal: AbortSignal): Promise<GenerationContent[]>
    download?(url: string, signal: AbortSignal): Promise<{ status: number; files: GenerationContent[] }>
  } = {}): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    const id = keyOf(key)
    const running = desk.recovering.get(id)
    if (running) return running
    const work = (async () => {
      await open(desk)
      requireEvidence(!desk.active.has(id))
      const saved = await locked(desk, (store) => store.readRequest(key))
      requireEvidence(saved)
      if (saved.phase === 'saved') return saved
      const request = effective(desk, saved)
      const held = desk.volatile.get(id)
      const signal = AbortSignal.timeout(30 * 60_000)
      if (request.recovery === 'disk') return publish(desk, key)
      if (request.recovery === 'memory' && held?.files) return keep(desk, key, held.files)
      if (request.recovery === 'temp-url' && held?.url && sources.download) {
        const reply = await sources.download(held.url, signal)
        desk.session.assertCurrent()
        if ([403, 404, 410].includes(reply.status)) {
          desk.volatile.delete(id)
          await update(desk, key, (before) => ({ recovery: before.taskId ? 'task' : null }))
          throw new Error(generationLostMessage)
        }
        if (reply.status !== 200) throw new Error('下载没有完成，请稍后再试。')
        return keep(desk, key, reply.files)
      }
      if (request.recovery === 'task' && request.taskId && sources.task) {
        const files = await sources.task(request.taskId, signal)
        desk.session.assertCurrent()
        return keep(desk, key, files)
      }
      if (request.recovery !== saved.recovery) await update(desk, key, () => ({ recovery: request.recovery }))
      throw new Error(generationLostMessage)
    })().finally(() => { if (desk.recovering.get(id) === work) desk.recovering.delete(id) })
    desk.recovering.set(id, work)
    return work
  }

  /** Complete evidence only: every charge and refund of this request, read back from the account. */
  async function settle(
    userId: number, key: GenerationKey, settlement: GenerationSettlement, charge: { source: string | null; micros: number },
  ): Promise<GenerationRequest> {
    const desk = deskFor(userId)
    await open(desk)
    return update(desk, key, (request) => {
      requireEvidence(!desk.active.has(keyOf(key)) && request.phase !== 'not_submitted' && request.phase !== 'unconfirmed'
        && (!request.settlement || (request.settlement.debitQuota === settlement.debitQuota
          && request.settlement.refundQuota === settlement.refundQuota)))
      const ended = request.phase.startsWith('failed_')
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

  async function list(userId: number, projectId: string): Promise<{ requests: GenerationRequest[]; damaged: number }> {
    const desk = deskFor(userId)
    await open(desk)
    return locked(desk, async (store) => {
      const { requests, damaged } = await project(desk, store, projectId)
      return { requests: [...requests.values()].map((request) => effective(desk, request)), damaged }
    })
  }

  async function changeRun(userId: number, runId: string, change: Partial<GenerationRun>): Promise<void> {
    await locked(deskFor(userId), async (store) => {
      // Stopped before its first request: remember that as well.
      const run = await store.readRun(runId)
      await store.writeRun(run, { ...(run ?? newRun(store, runId)), ...change })
    })
  }

  return {
    generate, recover, settle, noteRecheck, list,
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
    /** Before a change of media folder or an exit. */
    hasActiveRequests: () => [...desks.values()].some((desk) => desk.active.size > 0 || desk.recovering.size > 0),
    /** Works that would be gone for good after quitting. */
    hasUnsavedResults: () => [...desks.values()].some((desk) => desk.volatile.size > 0),
  }
}

export type GenerationDesk = ReturnType<typeof createGenerationDesk>
