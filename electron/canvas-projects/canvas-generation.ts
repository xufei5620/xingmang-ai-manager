import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describeAiAssetDownloadFailure } from '../ai-asset-store'
import {
  GenerationNotSubmitted, GenerationTaskFailed, generationLostMessage, generationUnresolvedMessage, type GenerationDesk, type GenerationSendContext,
} from '../generation-desk'
import type { GenerationRequest } from '../generation-records'
import type { GenerationContent } from '../generation-results'
import type { RecoveryRoot } from '../recovery-media-root'
import { matchRelayQuotaFailureMessage } from '../relay-quota-failure'
import type { CanvasAssetPage, CanvasBoardDocument, CanvasOutput, CanvasTurn, CanvasTurnPlace } from '../ui-bridge/core/canvas-contract'
import { buildAcceptedOrder, createAcceptedVideos } from './canvas-accepted-videos'
import { createPictureChargeCheck, type PictureBilling } from './canvas-charge'
import { CanvasFailure, canvasMessages } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import type { CanvasLibrary } from './canvas-library'
import type { CanvasPictureOutcome } from './canvas-picture-sender'
import { CanvasVideoRejected, type CanvasVideoSender } from './canvas-video-sender'
import {
  appendTurn, buildTurnView, conflictingClicks, customerReason, describeOutput, inspectBackupTurns, isOpenStatus, outputMessages,
  publishedPictureIds, recoverPromptOverflow, turnsFormat, updateOutput,
  type LiveState, type OutputEnding, type StoredOutput, type StoredTurn,
} from './canvas-turns'
import { readKeptJson, writeKeptJson } from './kept-json-file'

/** 一个账号同时最多发这么多张，多的排队。 */
const maximumAtOnce = 4

/** 这一次登录：文件夹、账号、还是不是它。 */
export interface CanvasAccount {
  readonly userId: number
  readonly folder: CanvasFolder
  /** 这个账号自己的那一份。排队、等结果的时候换了账号，也不会记到别人那边。 */
  readonly desk: Pick<GenerationDesk, 'generate' | 'recover' | 'restore' | 'list' | 'standaloneProject' | 'isHeld' | 'settle'>
  readonly pictureBilling?: PictureBilling
  sameSession(): boolean
  readonly download: (url: string) => Promise<Buffer>
  /** 等视频做完、取回来。这个账号的站上没有视频时是 null。 */
  readonly collectVideo: CanvasVideoSender['collect'] | null
  isCurrent(): boolean
  /** 有一轮变了。换了账号以后不会再叫。 */
  turnChanged(turn: CanvasTurn): void
  assetsChanged(capacity?: CanvasAssetPage['capacity']): void
}

export type NewTurn = Omit<StoredTurn, 'deskProjectId' | 'createdAt' | 'outputs'>

interface StartingClick {
  readonly turnId: string
  readonly startNew: boolean
}

export interface NewOutput {
  readonly outputId: string
  readonly operationId: string
  readonly kitItem?: StoredOutput['kitItem']
  send(context: GenerationSendContext): Promise<CanvasPictureOutcome>
}

export interface CanvasGenerationOptions {
  readonly library: CanvasLibrary
  pendingBoardTurns(folder: CanvasFolder, projectId: string): Promise<CanvasBoardDocument['pendingTurns']>
  boardIds(root: RecoveryRoot): Promise<readonly string[]>
  /** 同一个人续期以后，原来那份不能再用了，换成现在这一份；换了人回 null。 */
  readonly renew?: (account: CanvasAccount) => CanvasAccount | null
  now?(): number
  /** 素材文件夹用不了时，隔多久再看一眼。 */
  readonly folderRetryMs?: number
  /** 没存进去的图隔多久自动再存一次，越等越久。测试里设小一点。 */
  readonly saveRetryMs?: number
  /** 存不上这种不影响结果的小事，记一行日志。 */
  log?(event: string, error: unknown): void
}

interface Live {
  readonly turnId: string
  readonly outputId: string
  readonly operationId: string
  readonly controller: AbortController
  /** 在排队时另存过的画板。取消不会产生扣费记录，副本也要记下停止原因。 */
  copies?: Set<string>
  state: 'queued' | 'running'
  done?: Promise<void>
}

/** 扣费记在哪个编号下面，要发的几张就怎么编号。只算编号，不读盘、不发请求。 */
export type BuildOutputs = (deskProjectId: string) => Promise<readonly NewOutput[]>
/** 服务端收下了、正在等它做完取回来的一段视频。只查只取，停在哪一步都不会多扣费。 */
interface Fetching {
  readonly turn: StoredTurn
  readonly operationId: string
  readonly controller: AbortController
  readonly done: Promise<void>
  /** 等的时候又有人来叫过（醒来、重新连上网）：这一次没取到的话再取一次。 */
  again: boolean
}

/** 做好了、还没存进素材文件夹的一张图：哪个账号的、哪一轮、记到哪一步。 */
interface HeldPicture {
  readonly owner: CanvasFolder['owner']
  readonly turn: StoredTurn
  readonly request: GenerationRequest
}

/** 盘满着的时候别老是重写几十兆，越等越久，最多隔这么久试一次。 */
const slowestSaveRetryMs = 5 * 60_000

export function createCanvasGeneration(options: CanvasGenerationOptions) {
  const now = options.now ?? Date.now
  const checkCharge = createPictureChargeCheck(now)
  const live = new Map<string, Live>()
  let stopRevision = 0
  const waiting: { readonly outputId: string; start(): void }[] = []
  const starting = new Map<string, Promise<CanvasTurn>>()
  /** 正在登记的操作编号：从核对到存好要读写几次盘，这中间就得算它已经占着了。 */
  const reserved = new Set<string>()
  let running = 0
  const fetching = new Map<string, Fetching>()
  const accepted = createAcceptedVideos(options.log)
  // 只有主进程还拿着内容的图才能跟到新盘。保留原轮次和原单，不接受界面传来的归属或描述。换了账号也留着，换回来接着存。
  const heldPictures = new Map<string, HeldPicture>()
  /** 替客户把上面那些存回去的那一趟，同时只有一趟。`account` 换成最近来叫的那一份。 */
  let saving: { account: CanvasAccount; nudge: AbortController; nudged: boolean } | null = null
  let savingPaused = false
  /** 开机时素材盘还没接上，等它接上再把没取完的视频扫一遍。 */
  let folderWait: AbortController | null = null
  /** 交出去了、服务端还没回话的视频单子。任务号没记下之前先别换账号、别退出，不然钱花了，片子取不回来。 */
  const ordering = new Set<Promise<void>>()
  /** 换账号、退出叫停以后，到 `resumeVideos` 之前，谁来叫都不开始取。 */
  let videosPaused = false
  /** 结果拿到了，正在往素材清单里记的。 */
  let finishing = 0
  /** 正在换账号的那几秒里做完的：先留着，换完再看还是不是这个人。 */
  const held: (() => Promise<void>)[] = []

  function turnsPath(root: RecoveryRoot, place: CanvasTurnPlace, projectId: string | null): string {
    const base = path.join(root.directory, 'projects', 'v1')
    if (place !== 'board') return path.join(base, `turns-${place}.json`)
    if (!projectId) throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
    return path.join(base, projectId, 'turns.json')
  }

  function recordFormat(place: CanvasTurnPlace, projectId: string | null): typeof turnsFormat {
    if (place === 'video') return turnsFormat
    return {
      ...turnsFormat,
      // 通过完整的轮次校验，点击、图片和操作编号都在。另存过的画布仍要按原来的 deskProjectId 查账。
      canRecoverText: ({ turns }) => turns.every((turn) => turn.place === place && turn.projectId === projectId),
      recoverOverflow: recoverPromptOverflow,
      assertConsistent(current, previous) {
        if (conflictingClicks(current, previous)) {
          throw new CanvasFailure('DAMAGED', '生成记录和备份不一致。为避免重复扣费，这次没有重新发送，请联系客服。')
        }
      },
    }
  }

  /** 仅在客户主动生成时恢复。账本没有点击编号，不能按张数、描述或先后次序猜。 */
  async function restoreCheckedBackup(
    account: CanvasAccount, root: RecoveryRoot, place: CanvasTurnPlace, projectId: string | null, text: string, click: StartingClick,
  ): Promise<'restored' | 'unverified' | StoredTurn> {
    const history = inspectBackupTurns(text)
    if (!history) return 'unverified'
    const deskProjectId = projectId ?? await account.desk.standaloneProject(account.userId)
    const { requests, uncertain } = await known(account, deskProjectId)
    if (uncertain) return 'unverified'
    const matched = new Set<string>()
    for (const turn of history.turns) {
      if (turn.place !== place || turn.projectId !== projectId || turn.deskProjectId !== deskProjectId) return 'unverified'
      for (const { outputId, operationId } of turn.outputs) {
        if (matched.has(outputId) || requests.get(outputId)?.operationId !== operationId) return 'unverified'
        matched.add(outputId)
      }
    }
    if (matched.size !== requests.size) return 'unverified'
    // 一次重交只能认出自己这一轮，不能替其余轮次确认点击编号。整份转成正本后，
    // 关掉确认框再点（或重开）就会被当成新请求，所以先留着唯一的新版备份。
    const existing = history.turns.find(({ turnId }) => turnId === click.turnId)
    if (!existing && matched.size && !click.startNew) throw new CanvasFailure('PREVIOUS_UNRESOLVED', generationUnresolvedMessage)
    return account.folder.change(async (current) => {
      if (current.rootId !== root.rootId || current.generation !== root.generation) throw new CanvasFailure('FOLDER_NOT_READY', canvasMessages.folderMoving)
      const file = turnsPath(current, place, projectId)
      const format = recordFormat(place, projectId)
      if (existing && history.turns.length > 1) {
        const latest = await readKeptJson(file, format)
        if (latest.state !== 'newer-version' || latest.newerBackupText !== text) {
          throw new CanvasFailure('DAMAGED', '生成记录已经变化，请重新核对。')
        }
        return existing
      }
      await writeKeptJson(file, history, format, account.folder.assertCurrent, { checkedBackup: text })
      return 'restored' as const
    })
  }

  async function readHistory(
    root: RecoveryRoot, place: CanvasTurnPlace, projectId: string | null, mode: 'read' | 'write' | { beforeStart: CanvasAccount; click: StartingClick } = 'read',
  ) {
    const beforeStops = stopRevision
    const load = () => readKeptJson(turnsPath(root, place, projectId), recordFormat(place, projectId))
    let kept = await load()
    if (typeof mode === 'object' && place !== 'video' && kept.state === 'newer-version' && kept.newerBackupText) {
      const result = await restoreCheckedBackup(mode.beforeStart, root, place, projectId, kept.newerBackupText, mode.click)
      if (typeof result === 'object') return { turns: [result], incomplete: true, beforeStops }
      if (result === 'restored') kept = await load()
    }
    if (kept.state === 'newer-version') throw new CanvasFailure('NEWER_VERSION', '生成记录是用更新的版本存的，请先更新星芒。')
    // 上一份可以用来找回已有结果，但它不能证明后来没发过。账本只有图片编号，不能反推出点击编号。
    if (mode === 'write' && place !== 'video' && (kept.state === 'damaged' || (kept.state === 'ready' && kept.fromBackup))) {
      throw new CanvasFailure('DAMAGED', '生成记录不完整，无法核对上一次是否已发送。为避免重复扣费，这次没有重新发送，请联系客服。')
    }
    if (kept.state === 'ready') return { turns: kept.value.turns, incomplete: kept.fromBackup === true, beforeStops }
    return { turns: [], incomplete: true, beforeStops }
  }

  async function readTurns(root: RecoveryRoot, place: CanvasTurnPlace, projectId: string | null, writing = false): Promise<readonly StoredTurn[]> {
    return (await readHistory(root, place, projectId, writing ? 'write' : 'read')).turns
  }

  async function changeTurns(
    account: CanvasAccount, place: CanvasTurnPlace, projectId: string | null,
    change: (turns: readonly StoredTurn[]) => readonly StoredTurn[] | null,
    backup: 'previous' | 'current' = 'previous',
  ): Promise<void> {
    await account.folder.change(async (root) => {
      const current = await readTurns(root, place, projectId, true)
      const next = change(current)
      if (!next) throw new CanvasFailure('LIMIT_REACHED', '还没查清的生成太多了，请先点它们上面的「查询结果」。')
      if (next === current) return
      await writeKeptJson(turnsPath(root, place, projectId), { version: 1, turns: next }, recordFormat(place, projectId), account.folder.assertCurrent, backup)
    })
  }

  function liveState(outputId: string): LiveState | undefined {
    const entry = live.get(outputId)
    if (!entry) return fetching.get(outputId)?.controller.signal.aborted === false ? { status: 'running' } : undefined
    return entry.state === 'running' ? { status: 'running' }
      : { status: 'queued', ahead: running + waiting.findIndex((item) => item.outputId === outputId) }
  }

  interface Known {
    readonly requests: ReadonlyMap<string, GenerationRequest>
    readonly uncertain: boolean
    /** 同一份账里有请求、这张画布却没有对应轮次的格子，按操作编号核对。 */
    readonly gaps?: ReadonlySet<string>
  }

  async function known(account: CanvasAccount, deskProjectId: string): Promise<Known> {
    const { requests, damaged } = await account.desk.list(account.userId, deskProjectId)
    return { requests: new Map(requests.map((request) => [request.requestId, request])), uncertain: damaged > 0 }
  }

  /**
   * 给客户看、和再做之前要不要先问，用这一份。程序资料夹里还留着任务号，就说明服务端收下过：
   * 素材文件夹和账本里都没有它，也不能说成「没有发出去」。只查只取的地方不用它：补不进去的，取回来也存不下。
   */
  async function shownFacts(account: CanvasAccount, { place, deskProjectId }: Pick<StoredTurn, 'place' | 'deskProjectId'>): Promise<Known> {
    const facts = await known(account, deskProjectId)
    if (place !== 'video') return facts
    const requests = new Map(facts.requests)
    for (const video of await accepted.list(account.folder)) {
      const order = buildAcceptedOrder(account.folder.owner, video)
      if (order.projectId === deskProjectId && !requests.has(order.requestId)) requests.set(order.requestId, order)
    }
    return { ...facts, requests }
  }

  function view(turn: StoredTurn, { requests, uncertain, gaps }: Known, incomplete = false): CanvasTurn {
    // 手动查询和整页重读必须认同一份证据，查不到请求时不能把旧备份里的登记判成未发送。
    const missing: string[] = []
    const shown = buildTurnView(turn, turn.outputs.map((output) => {
      const gap = turn.place === 'board' && (incomplete || uncertain || gaps?.has(output.operationId) === true)
      if (gap) missing.push(output.outputId)
      return describeOutput(output, liveState(output.outputId), requests.get(output.outputId), uncertain || gap, turn.place)
    }))
    if (!missing.length) return shown
    return { ...shown, historyIncomplete: missing.length === turn.outputs.length ? true : missing }
  }

  /** 做好了、还没记进素材清单的补记一次，例如存完图就断电。记不上不影响图本身。 */
  async function settle(account: CanvasAccount, turn: StoredTurn, shown: CanvasTurn, { requests }: Known): Promise<CanvasTurn> {
    let outputs: CanvasOutput[] | undefined
    for (const [index, output] of shown.outputs.entries()) {
      if (turn.outputs[index].settled || output.status === 'running' || output.status === 'queued') continue
      // 一格展示一张，原单已取到的图全部进素材。缺的图补齐之前保留这格的「重新保存」。
      const open = isOpenStatus(output)
      const ids = turn.video ? (output.assetId ? [output.assetId] : []) : publishedPictureIds(requests.get(output.outputId))
      let listed = true
      for (const assetId of ids) {
        try {
          if ((open || ids.length > 1) && await options.library.describe(account.folder, assetId)) continue
          const asset = await (turn.video ? options.library.measureVideo : options.library.read)(account.folder, assetId)
          await options.library.register(account.folder, asset, {
            title: turn.prompt, origin: turn.place === 'edit' ? 'edited' : 'generated', modelName: turn.modelName,
            slot: output.outputId, onAdded: account.assetsChanged,
          })
        } catch (error) {
          const reason = error instanceof CanvasFailure && (error.code === 'WRITE_FAILED' || error.code === 'LIMIT_REACHED') ? error.message : null
          if (turn.video && !reason) throw error
          account.folder.assertCurrent()
          options.log?.('canvas.turn.settle-failed', error)
          listed = false
          // 原图已经存好。保留完成状态和编号供客户另存，清单能写后重读记录会再补登记。
          outputs ??= [...shown.outputs]
          const help = reason ?? '请点「保存图片」另存原图，稍后再打开画布。'
          outputs[index] = { ...output, customerMessage: open
            ? '部分图片已保存，但暂时没有列入「我的素材」。请稍后重新打开画布。'
            : `${turn.video ? '视频' : '图片'}已生成，暂时没有列入「我的素材」。${help}` }
          continue
        }
      }
      if (open || !listed) continue
      await changeTurns(account, turn.place, turn.projectId, (turns) => updateOutput(turns, turn.turnId, output.outputId, (current) => {
        // 查账期间同一轮的另一张可能刚取消。只在写锁里看最新记录，已有停止原因时不能改成普通失败。
        if (current.settled) return
        const checked = !turn.video && requests.get(output.outputId)?.settlement
        return { settled: true, ending: current.ending ?? (checked ? 'failed' : output.charge === 'not-charged' ? 'not-sent' : null) }
      }))
      if (turn.video) await accepted.remove(account.folder, output.outputId)
    }
    return outputs ? { ...shown, outputs } : shown
  }

  async function showTurn(account: CanvasAccount, turn: StoredTurn, facts: Known, incomplete: boolean, beforeStops: number): Promise<CanvasTurn> {
    const shown = view(turn, facts, incomplete)
    if (turn.outputs.every(({ settled }) => settled)) return shown
    const result = await settle(account, turn, shown, facts).catch((error: unknown) => {
      account.folder.assertCurrent()
      options.log?.('canvas.turn.settle-failed', error)
      return shown
    })
    // 排队中的图片没有账单。查账或补记素材时若刚好取消，只补已确认停止的图片，保留同轮其他结果。
    if (beforeStops === stopRevision) return result
    const latest = await account.folder.read((root) => readHistory(root, turn.place, turn.projectId))
    const current = latest.turns.find((item) => item.turnId === turn.turnId && item.deskProjectId === turn.deskProjectId)
    if (!current || latest.incomplete) return result
    return { ...result, outputs: result.outputs.map((output) => {
      const saved = current.outputs.find((item) => item.outputId === output.outputId)
      if (saved?.ending !== 'stopped' || facts.requests.has(output.outputId)) return output
      return describeOutput(saved, undefined, undefined, facts.uncertain, turn.place)
    }) }
  }

  async function refresh(account: CanvasAccount, turnId: string, place: CanvasTurnPlace, projectId: string | null, submitted?: StoredTurn): Promise<CanvasTurn> {
    const { turns, incomplete, beforeStops } = await account.folder.read((root) => readHistory(root, place, projectId))
    const turn = turns.find((entry) => entry.turnId === turnId)
    // 刚发出去的那一轮还在手上。盘上的点击编号变了，仍能用实际发出的图片编号查回原图，不改写有分歧的记录。
    if (!turn && submitted && !submitted.video && turns.some((entry) => entry.deskProjectId === submitted.deskProjectId
      && submitted.outputs.every(({ outputId }) => entry.outputs.some((item) => item.outputId === outputId)))) {
      return showTurn(account, submitted, await shownFacts(account, submitted), true, beforeStops)
    }
    if (!turn) throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
    return showTurn(account, turn, await shownFacts(account, turn), incomplete, beforeStops)
  }

  /** 没查清的那一张，把这次为什么没查到写上去。 */
  function explain(shown: CanvasTurn, outputId: string, message: string): CanvasTurn {
    return {
      ...shown, outputs: shown.outputs.map((output): CanvasOutput => {
        if (output.outputId !== outputId || !isOpenStatus(output)) return output
        // 临时链接已失效、账单又未能证实时，保留两件事的说明，不能只说还没查到。
        if (output.status === 'unconfirmed' && output.charge === 'unknown' && !output.assetId && output.customerMessage) return output
        // 同一单已保存的图片仍可取用，不能用「暂无可恢复的本地副本」盖掉它们的去向。
        if (output.assetId && message === generationLostMessage) return output
        // 已经做好、只是又没存上的，不能说成「还没有查到结果」。手上那份也没了、存不回来的才换一句。
        return output.status === 'unsaved' && message !== generationLostMessage ? output : { ...output, customerMessage: message }
      }),
    }
  }

  /** 交给界面了没有。中途换了账号的回 false。 */
  async function announce(account: CanvasAccount, turn: StoredTurn, note?: { readonly outputId: string; readonly message: string }): Promise<boolean> {
    let shown: CanvasTurn
    try {
      shown = await refresh(account, turn.turnId, turn.place, turn.projectId, turn)
    } catch (error) {
      if (!account.isCurrent()) return false
      options.log?.('canvas.turn.refresh-failed', error)
      // 素材文件夹这时读不了（硬盘拔了）：不能让客户一直看着「正在做」，按没查清显示，回头再核对。
      shown = view(turn, { requests: new Map(), uncertain: true })
    }
    if (!account.isCurrent()) return false
    account.turnChanged(note ? explain(shown, note.outputId, note.message) : shown)
    return true
  }

  /**
   * 一张做完了：记下原因、告诉界面。正在换账号时说不清是谁，先留着：换完还是他就接着交出去，
   * 换了人就不交，图和扣费记录都在他自己的文件夹里，下次登录看得到。
   */
  async function conclude(
    started: CanvasAccount, turn: StoredTurn, entry: Live, ended: { readonly ending: OutputEnding; readonly message: string } | null, keep: boolean,
  ): Promise<void> {
    const { outputId } = entry
    const account = started.isCurrent() ? started : options.renew?.(started)
    if (!account) {
      live.delete(outputId)
      if (keep) held.push(() => conclude(started, turn, entry, ended, false))
      return
    }
    if (ended) {
      const stopped = ended.ending === 'stopped'
      const note = (projectId: string | null) => changeTurns(account, turn.place, projectId, (turns) =>
        updateOutput(turns, turn.turnId, outputId, () => stopped ? { ...ended, settled: true } : ended),
      ).catch((error: unknown) => { if (account.isCurrent()) options.log?.('canvas.turn.note-failed', error) })
      await note(turn.projectId)
      if (stopped) {
        for (const id of entry.copies ?? []) await note(id)
        stopRevision += 1
      }
    }
    live.delete(outputId)
    finishing += 1
    try {
      if (!await announce(account, turn) && keep) held.push(() => conclude(started, turn, entry, ended, false))
    } finally {
      finishing -= 1
    }
  }

  /** 文件夹好好的就回 false。硬盘没接上、正在搬的，隔一会儿看一眼，等到能用（或者叫停、换了人）才回 true。 */
  async function waitedForFolder(account: CanvasAccount, signal: AbortSignal): Promise<boolean> {
    for (let waited = false; ; waited = true) {
      if (signal.aborted || !account.isCurrent()) return true
      try {
        await account.folder.read(async () => undefined)
        return waited
      } catch { /* 还用不了，等一会儿再看。 */ }
      await delay(options.folderRetryMs ?? 15_000, undefined, { signal }).catch(() => undefined)
    }
  }

  /** 等的时候原来的盘没了、换成了新的空文件夹：这一轮也记到新的里面，不然作品存好了，页面上却没有它。 */
  async function keepTurn(account: CanvasAccount, turn: StoredTurn): Promise<void> {
    const listed = (turns: readonly StoredTurn[]): boolean => turns.some(({ turnId }) => turnId === turn.turnId)
    if (listed(await account.folder.read((root) => readTurns(root, turn.place, turn.projectId)))) return
    await changeTurns(account, turn.place, turn.projectId, (turns) => listed(turns) ? turns : appendTurn(turns, turn))
  }

  function isOwner(account: CanvasAccount, { owner }: HeldPicture): boolean {
    return owner.siteId === account.folder.owner.siteId && owner.userId === account.folder.owner.userId
  }

  /** 只补登记，不取图。新盘上的同名轮次和未核实的旧备份都不能覆盖。画布不在这里补：新盘上没有那张画布。 */
  async function regainHeld(
    account: CanvasAccount, place: CanvasTurnPlace, turns: readonly StoredTurn[], wanted?: { turnId: string; outputId?: string },
  ): Promise<boolean> {
    const { folder, desk, userId } = account
    const byProject = new Map<string, Known>()
    let added = false
    let unavailable: CanvasFailure | undefined
    for (const held of heldPictures.values()) {
      const { turn, request } = held
      // 已经写进原来那块盘暂存区的，内容不在手上，等那块盘接回来。
      if (request.recovery === 'disk' || turn.place !== place || !isOwner(account, held)) continue
      // 新点击只查自己的编号，不能等无关的旧单补存。
      if (wanted && (wanted.turnId !== turn.turnId || (wanted.outputId && wanted.outputId !== request.requestId))) continue
      const listed = turns.find((item) => item.turnId === turn.turnId)
      try {
        if (listed) {
          // 同轮另一张图可能已补回轮次，但每一张都有自己的请求和扣费凭据。
          const output = listed.outputs.find((item) => item.outputId === request.requestId)
          if (listed.deskProjectId !== turn.deskProjectId || !output || output.operationId !== request.operationId || output.settled) continue
          let facts = byProject.get(turn.deskProjectId)
          if (!facts) {
            facts = await known(account, turn.deskProjectId)
            byProject.set(turn.deskProjectId, facts)
          }
          if (facts.requests.has(request.requestId)) continue
        }
        const restored = await desk.restore(userId, { projectId: turn.deskProjectId, requestId: request.requestId }, request)
        folder.assertCurrent()
        if (restored.operationId !== request.operationId) throw new CanvasFailure('DAMAGED', '没有核对上原来的记录，请接回原来的素材盘再试。')
        if (!listed) {
          await keepTurn(account, turn)
          added = true
        }
      } catch (error) {
        folder.assertCurrent()
        // 一张暂时写不进去，其他张仍能补。原点击查不清时不能作为新单再发。
        if (wanted && !listed) {
          // 指定了原图却找不到它时，弹「再做一次」也无法核对原图，只会反复询问。
          unavailable = error instanceof CanvasFailure ? error : new CanvasFailure(
            wanted.outputId ? 'NOT_FOUND' : 'PREVIOUS_UNRESOLVED',
            '没有核对上原来的记录。请接回原来的素材盘或查看用量明细，不要重复提交。',
          )
        }
        options.log?.('canvas.picture.regain-failed', error)
      }
    }
    if (unavailable && !added) throw unavailable
    return added
  }

  /** 手上那份存回去、断了的下载再取一次。不重新生成，也不会再扣费。回这一单现在的样子，没取到的说为什么。 */
  async function recoverPicture(
    account: CanvasAccount, turn: StoredTurn, outputId: string,
  ): Promise<{ readonly request: GenerationRequest | null; readonly message: string | null }> {
    const held = heldPictures.get(outputId)
    try {
      const request = await account.desk.recover(account.userId, { projectId: turn.deskProjectId, requestId: outputId }, {
        download: async (url) => {
          try { return { status: 200, files: [await account.download(url)] } } catch (error) {
            return { status: describeAiAssetDownloadFailure(error)?.httpStatus ?? 0, files: [] }
          }
        },
      }, held?.request)
      noteHeld(account, turn, outputId, request)
      return { request, message: null }
    } catch (error) {
      account.folder.assertCurrent()
      const said = error instanceof Error ? error.message : ''
      if (said === generationLostMessage) heldPictures.delete(outputId)
      return { request: null, message: customerReason(said, outputMessages.nothingFound) }
    }
  }

  function noteHeld({ folder }: CanvasAccount, turn: StoredTurn, outputId: string, request: GenerationRequest): void {
    const unsaved = request.phase === 'save_failed_after_charge' && request.recovery !== null && request.recovery !== 'task'
    if (unsaved) heldPictures.set(outputId, { owner: folder.owner, turn, request })
    else heldPictures.delete(outputId)
  }

  /** 存进去了、或者说得清再也取不到了，回 true 并告诉界面。还存不进去的回 false，等下一次。 */
  async function saveHeld(account: CanvasAccount, outputId: string, { turn, request: before }: HeldPicture): Promise<boolean> {
    if (live.has(outputId)) return false
    const turns = await account.folder.read((root) => readTurns(root, turn.place, turn.projectId))
    const listed = turns.some(({ turnId }) => turnId === turn.turnId)
    if (!listed && before.recovery === 'disk') return false
    if (!listed && turn.place !== 'board') await regainHeld(account, turn.place, turns, { turnId: turn.turnId })
    const { request, message } = await recoverPicture(account, turn, outputId)
    const settled = !heldPictures.has(outputId)
    if (!settled && (!request || request.assets.length === before.assets.length)) return false
    if (listed || turn.place !== 'board') await announce(account, turn, message === null ? undefined : { outputId, message })
    else {
      // 画布留在原来那块盘上，图先进「我的素材」，画布接回来以后照样认得它。
      const shown = await showTurn(account, turn, await shownFacts(account, turn), false, stopRevision)
      if (account.isCurrent()) account.turnChanged(shown)
    }
    return settled
  }

  /**
   * 能写了就自己存回去，不用客户点：盘腾出地方了、拔掉的盘接回来了、换了新的素材文件夹、换回原来的账号。
   * 刚失败的先隔一会儿；登录好、连上网、电脑醒来是 `now`，马上试一次。
   */
  function keepSaving(account: CanvasAccount, now = false): void {
    if (savingPaused || ![...heldPictures.values()].some((held) => isOwner(account, held))) return
    if (saving) {
      saving.account = account
      if (now) {
        saving.nudged = true
        saving.nudge.abort()
      }
      return
    }
    const round = saving = { account, nudge: new AbortController(), nudged: now }
    void (async () => {
      const shortest = options.saveRetryMs ?? 15_000
      let pause = shortest
      while (saving === round) {
        if (!round.nudged) await delay(pause, undefined, { signal: round.nudge.signal, ref: false }).catch(() => undefined)
        round.nudge = new AbortController()
        round.nudged = false
        if (saving !== round) return
        if (!round.account.isCurrent()) {
          const renewed = options.renew?.(round.account)
          if (!renewed?.isCurrent()) return
          round.account = renewed
        }
        const { account: current } = round
        // 盘没接上时一直看着，接上了马上存，不算进越等越久里。
        if (await waitedForFolder(current, round.nudge.signal)) pause = shortest
        if (saving !== round) return
        let saved = 0
        for (const [outputId, held] of [...heldPictures]) {
          if (!isOwner(current, held)) continue
          if (saving !== round || !current.isCurrent()) break
          try {
            if (await saveHeld(current, outputId, held)) saved += 1
          } catch (error) {
            if (current.isCurrent()) options.log?.('canvas.picture.save-again-failed', error)
          }
        }
        if (![...heldPictures.values()].some((held) => isOwner(current, held))) return
        pause = saved ? shortest : Math.min(pause * 2, slowestSaveRetryMs)
      }
    })().finally(() => { if (saving === round) saving = null })
  }

  function pauseSaving(): void {
    savingPaused = true
    const round = saving
    saving = null
    round?.nudge.abort()
  }

  /** 一直取到有个说法：取到了、服务端说没做成、这次没取到。换了人、叫停了就悄悄停下，任务号都在扣费记录里，下次接着取。 */
  async function takeVideo(started: CanvasAccount, turn: StoredTurn, outputId: string, entry: Fetching, first: GenerationRequest | undefined): Promise<void> {
    const { signal } = entry.controller
    const { group } = turn.video!
    let account = started
    let order = first
    let message: string | null = null
    for (;;) {
      const { collectVideo, desk, folder, userId } = account
      /** 这一次收尾了就放手：已经做好、却没有地方存的那一段，不能一直挂着等人来取。 */
      const attempt = new AbortController()
      entry.again = false
      let asked = false
      try {
        signal.throwIfAborted()
        if (!collectVideo) return
        const facts = await known(account, turn.deskProjectId).catch((error: unknown) => {
          // 硬盘这时没接上：问服务端用不着它，任务号手上有就先问着。
          if (!order) throw error
          return null
        })
        const listed = facts?.requests.get(outputId)
        // 收下那一刻文件夹没写上任务号的，用手上记着的。
        if (listed && (listed.taskId || !order?.taskId)) order = listed
        let film: Promise<GenerationContent[]> | null = null
        let refusal: string | undefined
        if (order?.recovery === 'task' && order.taskId) {
          asked = true
          film = collectVideo({ userId, group, taskId: order.taskId }, AbortSignal.any([signal, attempt.signal]), folder.assertCurrent)
          // 服务端说没做成的也要往下记账。
          await film.catch((error: unknown) => {
            if (!(error instanceof GenerationTaskFailed)) throw error
            if (error instanceof CanvasVideoRejected) refusal = error.message
          })
        }
        // 等它做完的那几分钟不占着素材文件夹，要换、要搬都行；做好了才认现在用的是哪一个，存进那里。
        await waitedForFolder(account, signal)
        await keepTurn(account, turn)
        // 账本只管扣费。先和提交时被拒一样记下原因，重开时仍然引导客户改描述。
        if (refusal) {
          await changeTurns(account, turn.place, turn.projectId, (turns) =>
            updateOutput(turns, turn.turnId, outputId, () => ({ ending: 'rejected', message: refusal })),
          ).catch((error: unknown) => { if (account.isCurrent()) options.log?.('canvas.turn.note-failed', error) })
        }
        const { phase } = await desk.recover(userId, { projectId: turn.deskProjectId, requestId: outputId }, film ? {
          task(_taskId, expired) {
            expired.addEventListener('abort', () => attempt.abort(expired.reason), { once: true })
            return film
          },
        } : {}, order)
        // 存到一半硬盘断开的，接上再取一次。文件夹好好的还没存下（空间满了），等客户来点。
        if (phase === 'save_failed_after_charge' && await waitedForFolder(account, signal)) continue
        break
      } catch (error) {
        if (signal.aborted) return
        if (!account.isCurrent()) {
          // 同一个人重新登录过：换成现在这一份接着等。换来的照样用不了（程序自己的资料夹没了），就不再试：接着换会一直空转。
          const renewed = options.renew?.(account)
          if (!renewed?.isCurrent()) return
          account = renewed
          continue
        }
        if (await waitedForFolder(account, signal) || entry.again) continue
        options.log?.('canvas.video.not-fetched', error)
        message = error instanceof CanvasFailure ? error.message : asked ? outputMessages.videoNotReady : outputMessages.nothingFound
        break
      } finally {
        attempt.abort()
      }
    }
    // 存好了才被叫停的也一样：结果已经在盘上，下次登录补记进素材清单。
    if (signal.aborted) return
    if (fetching.get(outputId) === entry) fetching.delete(outputId)
    finishing += 1
    try {
      await announce(account, turn, message === null ? undefined : { outputId, message })
    } finally {
      finishing -= 1
    }
  }

  /** 等它做完、取回来。同一段叫几次都是同一份。 */
  function fetchVideo(account: CanvasAccount, turn: StoredTurn, { outputId, operationId }: StoredOutput, order?: GenerationRequest): void {
    if (videosPaused || !turn.video || !account.collectVideo) return
    const earlier = fetching.get(outputId)
    if (earlier && !earlier.controller.signal.aborted) {
      earlier.again = true
      return
    }
    let finish!: () => void
    const entry: Fetching = { turn, operationId, controller: new AbortController(), done: new Promise((resolve) => { finish = resolve }), again: false }
    fetching.set(outputId, entry)
    options.library.holdVideo(account.folder, outputId)
    void (async () => {
      try {
        // 刚叫停的那一份先松手：generation-desk 里同一段只认一份在取的。
        await earlier?.done
        await takeVideo(account, turn, outputId, entry, order)
      } catch (error) {
        options.log?.('canvas.video.fetch-failed', error)
      } finally {
        if (fetching.get(outputId) === entry) fetching.delete(outputId)
        if (!fetching.has(outputId)) await options.library.release(account.folder, [outputId], account.assetsChanged)
        finish()
      }
    })()
  }

  /**
   * 程序资料夹里还留着、这个素材文件夹却不认识的视频：原来的盘没了、换了新的，中间又重开过或者重新登录过。
   * 补记进来，接着取，只查只取。编号都是原来的，那块盘再接回来也还是同一段。
   */
  async function regain(account: CanvasAccount, turns: readonly StoredTurn[] | null): Promise<boolean> {
    const { collectVideo, desk, folder, userId } = account
    let added = false
    for (const video of collectVideo ? await accepted.list(folder) : []) {
      const [output] = video.turn.outputs
      const { outputId } = output
      const known = turns?.find(({ turnId }) => turnId === video.turn.turnId)
      if (live.has(outputId)) continue
      if (known?.outputs[0].settled) {
        await accepted.remove(folder, outputId)
        continue
      }
      // 正在取的那一份还记着描述，留的这份没有。
      const turn = known ?? fetching.get(outputId)?.turn ?? video.turn
      let order = buildAcceptedOrder(folder.owner, video)
      try {
        if (turns) {
          // 先让页面上有它：单子补不进去的（账本里也没有它了）照样要看得见，见 shownFacts。
          if (!known) {
            await keepTurn(account, turn)
            added = true
          }
          order = await desk.restore(userId, { projectId: turn.deskProjectId, requestId: outputId }, order)
        }
      } catch (error) {
        if (!account.isCurrent()) return added
        options.log?.('canvas.video.regain-failed', error)
      }
      // 素材文件夹这时用不了的也先问着服务端，等有地方存了再补记，见 takeVideo。
      if (!known) fetchVideo(account, turn, output, order)
    }
    return added
  }

  async function regainVideo(account: CanvasAccount, turns: readonly StoredTurn[], turnId: string): Promise<boolean> {
    if (!await regain(account, turns)) return false
    return (await account.folder.read((root) => readTurns(root, 'video', null))).some((turn) => turn.turnId === turnId)
  }

  function next(): void {
    while (running < maximumAtOnce && waiting.length) {
      running += 1
      waiting.shift()!.start()
    }
  }

  /** 轮到了才返回；排队时停掉就回 false。 */
  function takeTurn(entry: Live): Promise<boolean> {
    return new Promise((resolve) => {
      // 一拿到名额就不能再取消。等 await 以后才改，登记时交回的第一份状态会误报为排队中。
      const item = { outputId: entry.outputId, start() {
        entry.state = 'running'
        resolve(true)
      } }
      waiting.push(item)
      entry.controller.signal.addEventListener('abort', () => {
        const index = waiting.indexOf(item)
        if (index < 0) return
        waiting.splice(index, 1)
        resolve(false)
      }, { once: true })
      next()
    })
  }

  function whileOrdering<T>(turn: StoredTurn, order: Promise<T>): Promise<T> {
    if (!turn.video) return order
    const answered = order.then(() => undefined, () => undefined).finally(() => ordering.delete(answered))
    ordering.add(answered)
    return order
  }

  /** 任务号只写在素材文件夹里的话，那块盘没了、星芒又重开过，付过钱的这一段就找不回来了：一收下先在程序资料夹里留一份。 */
  function keepingTaskId(account: CanvasAccount, turn: StoredTurn, context: GenerationSendContext): GenerationSendContext {
    let gatewayRequestId: string | null = null
    return {
      ...context,
      async note(ids) {
        gatewayRequestId ??= ids.gatewayRequestId ?? null
        if (ids.taskId) await accepted.keep(account.folder, { turn, taskId: ids.taskId, gatewayRequestId })
        await context.note(ids)
      },
    }
  }

  /** 换盘补单要和账本核对登记时间。排队时建轮次比登记早，等图回来又可能已经换了人，只能在交单前留住原单。 */
  async function registeredPicture(account: CanvasAccount, { projectId, requestId }: GenerationSendContext, operationId: string): Promise<GenerationRequest> {
    const { requests } = await account.desk.list(account.userId, projectId)
    const request = requests.find((item) => item.requestId === requestId)
    if (!request || request.operationId !== operationId || request.phase !== 'unconfirmed') {
      throw new CanvasFailure('DAMAGED', '没有核对上这张图的生成记录，请稍后再试。')
    }
    return request
  }

  async function run(account: CanvasAccount, turn: StoredTurn, output: NewOutput, startNew: boolean): Promise<void> {
    const entry = live.get(output.outputId)!
    let ended: { readonly ending: OutputEnding; readonly message: string } | null = null
    const started = await takeTurn(entry)
    if (!started) ended = { ending: 'stopped', message: outputMessages.stopped }
    else if (!account.isCurrent()) {
      // 排队的时候换了账号：一次都没发，也没登记，下次登录看到的是「没有发出去」。
      running -= 1
      next()
    } else {
      void announce(account, turn)
      let latePicture: GenerationRequest | undefined
      try {
        const { request } = await whileOrdering(turn, account.desk.generate(account.userId, {
          projectId: turn.deskProjectId, requestId: output.outputId, operationId: output.operationId, trigger: 'manual', unitCount: 1, startNew,
        }, async (context) => {
          let registered: GenerationRequest | undefined
          // 排队后、真正交单前再核一次。只在还没有叫过发送器时才可以确定没有扣费。
          try {
            if (!turn.video) registered = await registeredPicture(account, context, output.operationId)
            await options.library.checkBeforeSend(account.folder, output.outputId)
            account.folder.assertCurrent()
            context.signal.throwIfAborted()
          } catch (error) {
            throw new GenerationNotSubmitted(error instanceof CanvasFailure ? error.message : canvasMessages.folderNotReady)
          }
          const { reply, failure } = await output.send(turn.video ? keepingTaskId(account, turn, context) : context)
          if (registered && (reply.kind === 'content' || reply.kind === 'link')) {
            // 同一份回话既有图片又有链接时，先存下图片，再接着取链接。
            latePicture = { ...registered, phase: 'save_failed_after_charge', recovery: reply.files?.length ? 'memory' : 'temp-url' }
          }
          if (failure) ended = { ending: failure.kind === 'other' ? 'failed' : failure.kind, message: customerReason(failure.message) }
          return reply
        }, { signal: entry.controller.signal }))
        if (!turn.video) {
          noteHeld(account, turn, output.outputId, request)
          keepSaving(account)
        }
        // 视频服务端收下就算这一步做完了，接着等它做好。先接上再告诉界面，免得中间闪一下「待核对」。
        if (request.recovery === 'task') fetchVideo(account, turn, turn.outputs.find(({ outputId }) => outputId === output.outputId)!, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (error instanceof GenerationNotSubmitted) {
          // 请求还没交出去，准备阶段的文字不能当成这次生成的钱包拒单。
          const reason = matchRelayQuotaFailureMessage(message) === 'balance' ? outputMessages.neverSent : customerReason(message, outputMessages.neverSent)
          ended = { ending: 'not-sent', message: reason }
        } else if (account.isCurrent()) options.log?.('canvas.generate.unconfirmed', error)
        // 退出登录后才到的图也由 generation-desk 保管，原账号回来后仍要核对原单和手上的内容。
        if (latePicture && account.desk.isHeld(latePicture)) {
          noteHeld(account, turn, output.outputId, latePicture)
          keepSaving(account)
        }
      } finally {
        running -= 1
        next()
      }
    }
    await conclude(account, turn, entry, ended, true)
  }

  async function begin(
    account: CanvasAccount, turn: NewTurn, startNew: boolean, earlierDesk: string | undefined, build: BuildOutputs,
  ): Promise<CanvasTurn> {
    const turns = await account.folder.read((root) => readTurns(root, turn.place, turn.projectId))
    // 同一次点击再交一遍（界面重发、双击）：交回第一次那一轮，不再发。
    if (turns.some(({ turnId }) => turnId === turn.turnId)) return refresh(account, turn.turnId, turn.place, turn.projectId)
    // 重做的跟上一次记在一起。另存过的画布，上一次记在原来那张下面，换了地方就查不出「还没查清」。
    const deskProjectId = earlierDesk ?? turn.projectId ?? await account.desk.standaloneProject(account.userId)
    const outputs = await build(deskProjectId)
    const operations = new Set(outputs.map(({ operationId }) => operationId))
    // 先占住再去读盘、存盘。两次点击同时到，都先看一眼再各发各的，就扣了两次费。
    if ([...operations].some((id) => reserved.has(id)) || [...live.values(), ...fetching.values()].some(({ operationId }) => operations.has(operationId))) {
      throw new CanvasFailure('STILL_RUNNING', turn.place === 'video' ? '这段视频还在做，做完再试。' : '这张还在做，做完再试。')
    }
    for (const id of operations) reserved.add(id)
    try {
      const unresolved = !startNew && (await isUnresolved(account, turn.place, deskProjectId, outputs, turns)
        || (outputs.some(({ kitItem }) => kitItem) && await isKitUnresolvedElsewhere(account, turn, deskProjectId, build)))
      if (unresolved) throw new CanvasFailure('PREVIOUS_UNRESOLVED', generationUnresolvedMessage)
      const slots = outputs.map(({ outputId }) => outputId)
      await options.library.reserve(account.folder, slots, account.assetsChanged)
      try {
        return await register(account, turn, startNew, deskProjectId, outputs)
      } catch (error) {
        await options.library.release(account.folder, slots, account.assetsChanged)
        throw error
      }
    } finally {
      for (const id of operations) reserved.delete(id)
    }
  }

  async function isUnresolved(account: CanvasAccount, place: CanvasTurnPlace, deskProjectId: string, outputs: readonly NewOutput[], turns: readonly StoredTurn[]): Promise<boolean> {
    const operations = new Set(outputs.map(({ operationId }) => operationId))
    const { requests, uncertain } = await shownFacts(account, { place, deskProjectId })
    // 图片和修改图片通常没有任务号。只有账本已确认未扣费或已退回，失败后才能直接重做。
    if (uncertain || [...requests.values()].some((request) => operations.has(request.operationId)
      && ['unconfirmed', 'pending_reconcile', 'save_failed_after_charge', 'failed_unverified'].includes(request.phase))) return true
    // 账单缺失时与页面采用同一判断。排队取消、确实没发出的仍可直接重做。
    return turns.some((turn) => turn.deskProjectId === deskProjectId && turn.outputs.some((output) => {
      if (!operations.has(output.operationId) || requests.has(output.outputId)) return false
      return describeOutput(output, undefined, undefined, false, place).charge !== 'not-charged'
    }))
  }

  /**
   * 套图不属于哪张画布，记在素材文件夹自己的编号下面。换过盘又搬回来的，两块盘各有一个编号，
   * 上一次没查清的可能在另一个下面。同一件商品图的操作编号跟着编号变，所以每个都重算一遍再查。
   * 扣过费、还拿在手上的也算：换了新盘还没补记进去时，列表里没有那一轮，只看列表就会不问再扣一次。
   */
  async function isKitUnresolvedElsewhere(account: CanvasAccount, { place, projectId }: NewTurn, deskProjectId: string, build: BuildOutputs): Promise<boolean> {
    const turns = await account.folder.read((root) => readTurns(root, place, projectId))
    for (const [heldId, held] of heldPictures) {
      if (held.turn.place !== place || !isOwner(account, held)) continue
      const paid = held.turn.outputs.find(({ outputId }) => outputId === heldId)?.operationId
      if ((await build(held.turn.deskProjectId)).some(({ operationId }) => operationId === paid)) return true
    }
    for (const earlier of new Set(turns.map((turn) => turn.deskProjectId))) {
      if (earlier !== deskProjectId && await isUnresolved(account, place, earlier, await build(earlier), turns)) return true
    }
    return false
  }

  /** 登记好就交给 `run`，`live` 里从这时起有它，占位才能放开。 */
  async function register(
    account: CanvasAccount, turn: NewTurn, startNew: boolean, deskProjectId: string, outputs: readonly NewOutput[],
  ): Promise<CanvasTurn> {
    const stored: StoredTurn = {
      ...turn, deskProjectId, createdAt: new Date(now()).toISOString(),
      outputs: outputs.map(({ outputId, operationId, kitItem }) => ({ outputId, operationId, kitItem: kitItem ?? null, settled: false, ending: null, message: null })),
    }
    // 先存这一条再发。存不上就停在这里，什么都没发。
    // 第一张图也要有独立的点击凭据，不能等到图回来才备份。视频另有接单记录。
    await changeTurns(account, turn.place, turn.projectId, (turns) => appendTurn(turns, stored), turn.video ? 'previous' : 'current')
    if (!account.isCurrent()) throw new CanvasFailure('WRITE_FAILED', canvasMessages.writeFailed)
    for (const output of outputs) {
      const entry: Live = { turnId: turn.turnId, outputId: output.outputId, operationId: output.operationId, controller: new AbortController(), state: 'queued' }
      live.set(output.outputId, entry)
      entry.done = run(account, stored, output, startNew).catch((error: unknown) => {
        live.delete(output.outputId)
        options.log?.('canvas.generate.failed', error)
      }).finally(() => {
        // 视频接单后由取回那一步接手。已写入的图在清单锁内换掉了占位。
        if (!fetching.has(output.outputId)) return options.library.release(account.folder, [output.outputId], account.assetsChanged)
      })
    }
    return view(stored, { requests: new Map(), uncertain: false })
  }

  function earlierOutput(turns: readonly StoredTurn[], outputId: string) {
    for (const { deskProjectId, outputs } of turns) {
      const output = outputs.find((item) => item.outputId === outputId)
      if (output) return { operationId: output.operationId, deskProjectId }
    }
    return null
  }

  /** 另存后两张画布共用原账。只有待查的格子在账上多出请求时，才去别的画布核对编号。 */
  async function boardGaps(
    account: CanvasAccount, projectId: string, deskProjectId: string, turns: readonly StoredTurn[], facts: Known,
  ): Promise<ReadonlySet<string>> {
    const outputs = turns.filter((turn) => turn.deskProjectId === deskProjectId).flatMap((turn) => turn.outputs)
    const listed = new Set(outputs.map(({ outputId }) => outputId))
    const operations = new Set(outputs.map(({ operationId }) => operationId))
    const missing = new Map<string, string>()
    for (const { requestId, operationId } of facts.requests.values()) {
      if (operations.has(operationId) && !listed.has(requestId)) missing.set(requestId, operationId)
    }
    if (!missing.size) return new Set()

    const pending = await options.pendingBoardTurns(account.folder, projectId)
    const gaps = new Set(missing.values())
    const waiting = pending?.filter(({ retryOutputId, turnId }) => retryOutputId
      && !turns.some((turn) => turn.turnId === turnId)
      && outputs.some((output) => output.outputId === retryOutputId && gaps.has(output.operationId)))
    if (!waiting?.length) return gaps

    // 只排除能对上同一本账、同一格、同一笔请求、另一次点击的记录。没找到的不能据此断言免费。
    await account.folder.read(async (root) => {
      for (const id of await options.boardIds(root)) {
        if (id === projectId) continue
        account.folder.assertCurrent()
        const other = await readKeptJson(turnsPath(root, 'board', id), recordFormat('board', id)).catch((error: unknown) => {
          account.folder.assertCurrent()
          options.log?.('canvas.turn.read-copy-failed', error)
          return null
        })
        if (other?.state !== 'ready' || other.fromBackup) continue
        for (const turn of other.value.turns) {
          if (turn.place !== 'board' || turn.projectId !== id || turn.deskProjectId !== deskProjectId
            || waiting.some((item) => item.turnId === turn.turnId)) continue
          for (const { outputId, operationId } of turn.outputs) {
            if (missing.get(outputId) === operationId) missing.delete(outputId)
          }
        }
        if (!missing.size) break
      }
    }).catch((error: unknown) => {
      // 查不到别的画布就留着待查编号，仍然展示当前画布已核实的结果。
      account.folder.assertCurrent()
      options.log?.('canvas.turn.list-copies-failed', error)
    })
    return new Set(missing.values())
  }

  /** 旧版另存时可能只抄到了原格。只补副本还在等的那次重试，不带过来原画布后来生成的其他图。 */
  async function restoreCopiedRetries(account: CanvasAccount, projectId: string, listed: readonly StoredTurn[]): Promise<boolean> {
    if (!listed.some((turn) => turn.deskProjectId !== projectId)) return false
    const pending = await options.pendingBoardTurns(account.folder, projectId)
    const missing = pending?.filter((item) => item.retryOutputId && !listed.some((turn) => turn.turnId === item.turnId))
    if (!missing?.length) return false
    return account.folder.change(async (root) => {
      const current = await readTurns(root, 'board', projectId, true)
      let next = current
      const sources = new Map<string, readonly StoredTurn[]>()
      for (const { turnId, retryOutputId } of missing) {
        if (!retryOutputId || next.some((turn) => turn.turnId === turnId)) continue
        const original = earlierOutput(current, retryOutputId)
        if (!original || original.deskProjectId === projectId) continue
        const from = original.deskProjectId
        let source = sources.get(from)
        if (!source) sources.set(from, source = await readTurns(root, 'board', from))
        const retry = source.find((turn) => turn.turnId === turnId && turn.place === 'board' && turn.projectId === from
          && turn.deskProjectId === from && turn.outputs.length === 1 && turn.outputs[0].operationId === original.operationId)
        if (!retry) continue
        const appended = appendTurn(next, { ...retry, projectId })
        if (!appended) throw new CanvasFailure('LIMIT_REACHED', '还没查清的生成太多了，请先点它们上面的「查询结果」。')
        next = appended
      }
      if (next === current) return false
      await writeKeptJson(turnsPath(root, 'board', projectId), { version: 1, turns: next }, recordFormat('board', projectId), account.folder.assertCurrent, 'current')
      return true
    })
  }

  /** 把还没拿到的视频重新扫一遍，接着取。登录好、换完账号、醒来、没退成都来叫，叫几次都不会开两份。 */
  async function resumeVideos(account: CanvasAccount): Promise<void> {
    videosPaused = false
    if (!account.collectVideo) return
    const readVideos = () => account.folder.read((root) => readTurns(root, 'video', null))
    folderWait?.abort()
    let unreadable: unknown
    const listed = await readVideos().catch((error: unknown) => {
      unreadable = error
      return null
    })
    await regain(account, listed)
    if (!listed) {
      // 素材盘还没接上：先走，接上了自己再来扫一遍，不用重开星芒。
      const wait = folderWait = new AbortController()
      void waitedForFolder(account, wait.signal).then(async (waited) => {
        if (wait.signal.aborted || !account.isCurrent()) return
        // 文件夹好好的、就是读不出来，再扫还是一样。
        if (!waited) throw unreadable
        await resumeVideos(account)
      }).catch((error: unknown) => { if (account.isCurrent()) options.log?.('canvas.video.resume-failed', error) })
      return
    }
    const turns = (await readVideos()).filter(({ outputs }) => outputs.some(({ settled }) => !settled))
    const byProject = new Map<string, Known>()
    for (const turn of turns) {
      let facts = byProject.get(turn.deskProjectId)
      if (!facts) byProject.set(turn.deskProjectId, facts = await known(account, turn.deskProjectId))
      let changed = false
      for (const output of turn.outputs) {
        const request = facts.requests.get(output.outputId)
        if (output.settled || live.has(output.outputId) || !request) continue
        if (request.phase === 'saved') changed = true
        else if (request.recovery === 'task' || request.recovery === 'disk') {
          changed = !fetching.has(output.outputId) || changed
          fetchVideo(account, turn, output, request)
        }
      }
      if (changed) await announce(account, turn)
    }
  }

  return {
    async list(account: CanvasAccount, place: CanvasTurnPlace, projectId: string | null, click?: StartingClick): Promise<readonly CanvasTurn[]> {
      const read = () => account.folder.read((root) => readHistory(root, place, projectId, click ? { beforeStart: account, click } : 'read'))
      const history = await read()
      const restored = (place === 'video' && await regain(account, history.turns))
        || (place !== 'video' && place !== 'board' && await regainHeld(account, place, history.turns, click))
        || (place === 'board' && projectId && !history.incomplete && await restoreCopiedRetries(account, projectId, history.turns))
      const { turns, incomplete, beforeStops } = restored ? await read() : history
      const byProject = new Map<string, Known>()
      const shown: CanvasTurn[] = []
      for (const turn of turns) {
        let facts = byProject.get(turn.deskProjectId)
        if (!facts) {
          facts = await shownFacts(account, turn)
          if (place === 'board' && projectId && !incomplete && !facts.uncertain) {
            facts = { ...facts, gaps: await boardGaps(account, projectId, turn.deskProjectId, turns, facts) }
          }
          byProject.set(turn.deskProjectId, facts)
        }
        shown.push(await showTurn(account, turn, facts, incomplete, beforeStops))
      }
      return shown
    },

    /** 登记好就返回，结果走事件。 */
    start(
      account: CanvasAccount, turn: NewTurn, startNew: boolean, earlierDesk: string | undefined, build: BuildOutputs,
    ): Promise<CanvasTurn> {
      const id = `${account.userId}/${turn.turnId}`
      const pending = starting.get(id)
      if (pending) return pending
      const work = begin(account, turn, startNew, earlierDesk, build).finally(() => starting.delete(id))
      starting.set(id, work)
      return work
    },

    /** 重做哪一格：认出它原来的操作编号，和扣费记在哪里。没有找到回 null。 */
    async findEarlier(
      account: CanvasAccount, place: CanvasTurnPlace, projectId: string | null, outputId: string,
    ): Promise<{ readonly operationId: string; readonly deskProjectId: string } | null> {
      const read = () => account.folder.read((root) => readTurns(root, place, projectId))
      const turns = await read()
      const held = place !== 'video' && place !== 'board' && heldPictures.get(outputId)
      if (held && await regainHeld(account, place, turns, { turnId: held.turn.turnId, outputId })) return earlierOutput(await read(), outputId)
      return earlierOutput(turns, outputId)
    },

    /** 画布另存了一张：原来那张的记录抄一份过去。扣费的事实不抄，`deskProjectId` 仍指着原来那份。 */
    async copyTurns(account: CanvasAccount, from: string, to: string): Promise<void> {
      await account.folder.change(async (root) => {
        const turns = (await readTurns(root, 'board', from)).map((turn) => ({ ...turn, projectId: to }))
        if (turns.length) await writeKeptJson(turnsPath(root, 'board', to), { version: 1, turns }, turnsFormat, account.folder.assertCurrent)
        for (const turn of turns) {
          for (const output of turn.outputs) {
            const entry = live.get(output.outputId)
            if (entry?.state !== 'queued' || entry.turnId !== turn.turnId || entry.operationId !== output.operationId || output.ending) continue
            entry.copies ??= new Set()
            entry.copies.add(to)
          }
        }
      })
    },

    /** 界面只报轮次编号；在画布里的另外带着画布编号。查一张时只补那一张，不能让同轮另一张的失败挡住它。 */
    async findPlace(account: CanvasAccount, turnId: string, projectId: string | null, outputId?: string): Promise<CanvasTurnPlace> {
      if (projectId) return 'board'
      for (const place of ['image', 'edit', 'kit', 'video'] as const) {
        const turns = await account.folder.read((root) => readTurns(root, place, null))
        // 换了新盘，页面上还是原来那一轮：先补记进来再认，不能说没有它。
        if (place !== 'video' && await regainHeld(account, place, turns, { turnId, outputId })) return place
        if (turns.some((turn) => turn.turnId === turnId)) return place
        if (place === 'video' && await regainVideo(account, turns, turnId)) return place
      }
      throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
    },

    /** 只停还没发出去的。发出去的钱已经扣了，照样收完。 */
    async stop(account: CanvasAccount, turnId: string, place: CanvasTurnPlace, projectId: string | null, targetId?: string): Promise<CanvasTurn> {
      const turns = await account.folder.read((root) => readTurns(root, place, projectId))
      const turn = turns.find((item) => item.turnId === turnId)
      if (!turn || (targetId !== undefined && !turn.outputs.some(({ outputId }) => outputId === targetId))) {
        throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
      }
      account.folder.assertCurrent()
      const stopped = []
      for (const { outputId } of turn.outputs) {
        if (targetId !== undefined && outputId !== targetId) continue
        const entry = live.get(outputId)
        if (entry?.state !== 'queued' || entry.turnId !== turnId) continue
        entry.controller.abort()
        stopped.push(entry.done)
      }
      // 只等刚撤出队列的这几张记下结果，不能拿取消前的旧快照盖回去，也不等已提交的图。
      await Promise.all(stopped)
      return refresh(account, turnId, place, projectId)
    },

    async check(
      account: CanvasAccount, turnId: string, outputId: string, place: CanvasTurnPlace, projectId: string | null, askedForCharge: boolean,
    ): Promise<CanvasTurn> {
      const turns = await account.folder.read((root) => readTurns(root, place, projectId))
      const turn = turns.find((entry) => entry.turnId === turnId)
      const stored = turn?.outputs.find((output) => output.outputId === outputId)
      if (!turn || !stored) throw new CanvasFailure('NOT_FOUND', '没有找到这一次的记录，请到用量明细里看有没有扣费。')
      if (turn.video) {
        await regain(account, turns)
        // 服务端可能还要做几分钟，不在这里等：接着取，取到没取到都走事件。
        if (!live.has(outputId)) fetchVideo(account, turn, stored)
        return refresh(account, turnId, place, projectId)
      }
      let message: string | null = null
      if (!live.has(outputId)) {
        ({ message } = await recoverPicture(account, turn, outputId))
        keepSaving(account)
        // 补存可能刚好碰到链接失效，甚至来自过期的按钮。只有点「查询结果」才读本人明细。
        if (askedForCharge && message === generationLostMessage) {
          const { requests, uncertain } = await known(account, turn.deskProjectId)
          const request = requests.get(outputId)
          if (!uncertain && request && request.operationId === stored.operationId && !request.assets.length) {
            message = await checkCharge(account, request, turn.modelId)
          }
        }
      }
      const shown = await refresh(account, turnId, place, projectId)
      return message === null ? shown : explain(shown, outputId, message)
    },

    resumeVideos,

    /** 还没存进素材文件夹的图，马上再试一次。登录好、换回原来的账号、连上网、醒来都来叫。 */
    resumeSaving(openAccount: () => CanvasAccount | null): void {
      savingPaused = false
      // 手上没有东西时不去动账号和素材盘。
      const account = heldPictures.size ? openAccount() : null
      if (account) keepSaving(account, true)
    },

    /** 交出去的视频单子都有回话了：任务号记下了，或者没有准信。 */
    async ordersAnswered(): Promise<void> {
      await Promise.all(ordering)
    },

    /** 正在等着取回来的视频。停下、关掉都不丢，下次接着取。 */
    fetchingCount: () => fetching.size,

    /** 任务号还只在手上、没能在程序资料夹里留一份的视频。关掉就只剩素材文件夹里那一份了。 */
    unwrittenCount: () => accepted.unwrittenCount(),

    /** 还在做的有几张。退出、换文件夹之前要问。 */
    activeCount: () => live.size + finishing,

    /** 换账号这件事有结果了，换成、没换成都算。 */
    async transitionSettled(): Promise<void> {
      for (const deliver of held.splice(0)) await deliver()
    },

    /**
     * 要换账号、要退出：排队的不发了。已经发出去的不掐：钱已经花了，等到了照样存；
     * 等不到的由 generation-desk 记着，下次登录接着查。服务端已经收下的视频停下不等，任务号都记着。
     */
    stopWaiting(): void {
      videosPaused = true
      folderWait?.abort()
      pauseSaving()
      for (const entry of fetching.values()) entry.controller.abort()
      for (const entry of live.values()) if (entry.state === 'queued') entry.controller.abort()
    },

    /** 程序要关了，一个都不留。 */
    stopAll(): void {
      videosPaused = true
      folderWait?.abort()
      pauseSaving()
      for (const entry of fetching.values()) entry.controller.abort()
      for (const entry of live.values()) entry.controller.abort()
    },
  }
}

export type CanvasGeneration = ReturnType<typeof createCanvasGeneration>
