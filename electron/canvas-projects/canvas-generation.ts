import path from 'node:path'
import { describeAiAssetDownloadFailure } from '../ai-asset-store'
import {
  GenerationNotSubmitted, generationLostMessage, generationUnresolvedMessage, type GenerationDesk, type GenerationSendContext,
} from '../generation-desk'
import type { GenerationRequest } from '../generation-records'
import type { RecoveryRoot } from '../recovery-media-root'
import { matchRelayQuotaFailureMessage } from '../relay-quota-failure'
import type { CanvasOutput, CanvasTurn, CanvasTurnPlace } from '../ui-bridge/core/canvas-contract'
import { CanvasFailure, canvasMessages } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import type { CanvasLibrary } from './canvas-library'
import type { CanvasPictureOutcome } from './canvas-picture-sender'
import {
  appendTurn, buildTurnView, customerReason, describeOutput, isOpenStatus, outputMessages, turnsFormat, updateOutput,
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
  readonly desk: Pick<GenerationDesk, 'generate' | 'recover' | 'list' | 'standaloneProject'>
  readonly download: (url: string) => Promise<Buffer>
  isCurrent(): boolean
  /** 有一轮变了。换了账号以后不会再叫。 */
  turnChanged(turn: CanvasTurn): void
  assetsChanged(): void
}

export type NewTurn = Omit<StoredTurn, 'deskProjectId' | 'createdAt' | 'outputs'>

export interface NewOutput {
  readonly outputId: string
  readonly operationId: string
  readonly kitItem?: StoredOutput['kitItem']
  send(context: GenerationSendContext): Promise<CanvasPictureOutcome>
}

export interface CanvasGenerationOptions {
  readonly library: CanvasLibrary
  /** 同一个人续期以后，原来那份不能再用了，换成现在这一份；换了人回 null。 */
  readonly renew?: (account: CanvasAccount) => CanvasAccount | null
  now?(): number
  /** 存不上这种不影响结果的小事，记一行日志。 */
  log?(event: string, error: unknown): void
}

interface Live {
  readonly outputId: string
  readonly operationId: string
  readonly controller: AbortController
  state: 'queued' | 'running'
}

/** 扣费记在哪个编号下面，要发的几张就怎么编号。只算编号，不读盘、不发请求。 */
export type BuildOutputs = (deskProjectId: string) => Promise<readonly NewOutput[]>

export function createCanvasGeneration(options: CanvasGenerationOptions) {
  const now = options.now ?? Date.now
  const live = new Map<string, Live>()
  const waiting: { readonly outputId: string; start(): void }[] = []
  const starting = new Map<string, Promise<CanvasTurn>>()
  /** 正在登记的操作编号：从核对到存好要读写几次盘，这中间就得算它已经占着了。 */
  const reserved = new Set<string>()
  let running = 0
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

  async function readTurns(root: RecoveryRoot, place: CanvasTurnPlace, projectId: string | null): Promise<readonly StoredTurn[]> {
    const kept = await readKeptJson(turnsPath(root, place, projectId), turnsFormat)
    if (kept.state === 'ready') return kept.value.turns
    if (kept.state === 'newer-version') throw new CanvasFailure('NEWER_VERSION', '生成记录是用更新的版本存的，请先更新星芒。')
    // 扣费的记录另有一份（requests/ 和账本），这里坏了只是少了几句描述；坏的那份改名留着。
    return []
  }

  async function changeTurns(
    account: CanvasAccount, place: CanvasTurnPlace, projectId: string | null,
    change: (turns: readonly StoredTurn[]) => readonly StoredTurn[] | null,
  ): Promise<void> {
    await account.folder.change(async (root) => {
      const next = change(await readTurns(root, place, projectId))
      if (!next) throw new CanvasFailure('LIMIT_REACHED', '还没查清的生成太多了，请先把它们核对完。')
      await writeKeptJson(turnsPath(root, place, projectId), { version: 1, turns: next }, turnsFormat, account.folder.assertCurrent)
    })
  }

  function liveState(outputId: string): LiveState | undefined {
    const entry = live.get(outputId)
    if (!entry) return undefined
    return entry.state === 'running' ? { status: 'running' }
      : { status: 'queued', ahead: running + waiting.findIndex((item) => item.outputId === outputId) }
  }

  interface Known { readonly requests: ReadonlyMap<string, GenerationRequest>; readonly uncertain: boolean }

  async function known(account: CanvasAccount, deskProjectId: string): Promise<Known> {
    const { requests, damaged } = await account.desk.list(account.userId, deskProjectId)
    return { requests: new Map(requests.map((request) => [request.requestId, request])), uncertain: damaged > 0 }
  }

  function view(turn: StoredTurn, { requests, uncertain }: Known): CanvasTurn {
    return buildTurnView(turn, turn.outputs.map((output) => (
      describeOutput(output, liveState(output.outputId), requests.get(output.outputId), uncertain)
    )))
  }

  /** 做好了、还没记进素材清单的补记一次，例如存完图就断电。记不上不影响图本身。 */
  async function settle(account: CanvasAccount, turn: StoredTurn, shown: CanvasTurn): Promise<void> {
    for (const [index, output] of shown.outputs.entries()) {
      if (turn.outputs[index].settled || isOpenStatus(output)) continue
      if (output.status === 'done' && output.assetId) {
        const picture = await options.library.read(account.folder, output.assetId)
        await options.library.register(account.folder, picture, {
          title: turn.prompt, origin: turn.place === 'edit' ? 'edited' : 'generated', modelName: turn.modelName,
        })
        if (account.isCurrent()) account.assetsChanged()
      }
      await changeTurns(account, turn.place, turn.projectId, (turns) => updateOutput(turns, turn.turnId, output.outputId, {
        settled: true,
        // 刚登记就断电、一次都没发出去的，把这句话记下来：以后记录不见了也还说得清。
        ...(output.charge === 'not-charged' && !turn.outputs[index].ending ? { ending: 'not-sent' as const } : {}),
      }))
    }
  }

  async function refresh(account: CanvasAccount, turnId: string, place: CanvasTurnPlace, projectId: string | null): Promise<CanvasTurn> {
    const turn = (await account.folder.read((root) => readTurns(root, place, projectId))).find((entry) => entry.turnId === turnId)
    if (!turn) throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
    const shown = view(turn, await known(account, turn.deskProjectId))
    await settle(account, turn, shown).catch((error: unknown) => {
      account.folder.assertCurrent()
      options.log?.('canvas.turn.settle-failed', error)
    })
    return shown
  }

  /** 交给界面了没有。中途换了账号的回 false。 */
  async function announce(account: CanvasAccount, turn: StoredTurn): Promise<boolean> {
    let shown: CanvasTurn
    try {
      shown = await refresh(account, turn.turnId, turn.place, turn.projectId)
    } catch (error) {
      if (!account.isCurrent()) return false
      options.log?.('canvas.turn.refresh-failed', error)
      // 素材文件夹这时读不了（硬盘拔了）：不能让客户一直看着「正在做」，按没查清显示，回头再核对。
      shown = view(turn, { requests: new Map(), uncertain: true })
    }
    if (!account.isCurrent()) return false
    account.turnChanged(shown)
    return true
  }

  /**
   * 一张做完了：记下原因、告诉界面。正在换账号时说不清是谁，先留着：换完还是他就接着交出去，
   * 换了人就不交，图和扣费记录都在他自己的文件夹里，下次登录看得到。
   */
  async function conclude(
    started: CanvasAccount, turn: StoredTurn, outputId: string, ended: { readonly ending: OutputEnding; readonly message: string } | null, keep: boolean,
  ): Promise<void> {
    const account = started.isCurrent() ? started : options.renew?.(started)
    if (!account) {
      live.delete(outputId)
      if (keep) held.push(() => conclude(started, turn, outputId, ended, false))
      return
    }
    if (ended) {
      await changeTurns(account, turn.place, turn.projectId, (turns) => updateOutput(turns, turn.turnId, outputId, ended))
        .catch((error: unknown) => { if (account.isCurrent()) options.log?.('canvas.turn.note-failed', error) })
    }
    live.delete(outputId)
    finishing += 1
    try {
      if (!await announce(account, turn) && keep) held.push(() => conclude(started, turn, outputId, ended, false))
    } finally {
      finishing -= 1
    }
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
      const item = { outputId: entry.outputId, start: () => resolve(true) }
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
      entry.state = 'running'
      void announce(account, turn)
      try {
        await account.desk.generate(account.userId, {
          projectId: turn.deskProjectId, requestId: output.outputId, operationId: output.operationId, trigger: 'manual', unitCount: 1, startNew,
        }, async (context) => {
          const { reply, failure } = await output.send(context)
          if (failure) ended = { ending: failure.kind === 'other' ? 'failed' : failure.kind, message: customerReason(failure.message) }
          return reply
        }, { signal: entry.controller.signal })
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (error instanceof GenerationNotSubmitted) {
          ended = matchRelayQuotaFailureMessage(message) === 'balance'
            ? { ending: 'insufficient-balance', message: customerReason(message) }
            : { ending: 'not-sent', message: customerReason(message, outputMessages.neverSent) }
        } else if (account.isCurrent()) options.log?.('canvas.generate.unconfirmed', error)
      } finally {
        running -= 1
        next()
      }
    }
    await conclude(account, turn, output.outputId, ended, true)
  }

  async function begin(
    account: CanvasAccount, turn: NewTurn, startNew: boolean, earlierDesk: string | undefined, build: BuildOutputs,
  ): Promise<CanvasTurn> {
    const existing = (await account.folder.read((root) => readTurns(root, turn.place, turn.projectId))).find(({ turnId }) => turnId === turn.turnId)
    // 同一次点击再交一遍（界面重发、双击）：交回第一次那一轮，不再发。
    if (existing) return refresh(account, turn.turnId, turn.place, turn.projectId)
    // 重做的跟上一次记在一起。另存过的画布，上一次记在原来那张下面，换了地方就查不出「还没查清」。
    const deskProjectId = earlierDesk ?? turn.projectId ?? await account.desk.standaloneProject(account.userId)
    const outputs = await build(deskProjectId)
    const operations = new Set(outputs.map(({ operationId }) => operationId))
    // 先占住再去读盘、存盘。两次点击同时到，都先看一眼再各发各的，就扣了两次费。
    if ([...operations].some((id) => reserved.has(id)) || [...live.values()].some(({ operationId }) => operations.has(operationId))) {
      throw new CanvasFailure('STILL_RUNNING', '这张还在做，做完再试。')
    }
    for (const id of operations) reserved.add(id)
    try {
      return await register(account, turn, startNew, deskProjectId, outputs, build)
    } finally {
      for (const id of operations) reserved.delete(id)
    }
  }

  async function isUnresolved(account: CanvasAccount, deskProjectId: string, outputs: readonly NewOutput[]): Promise<boolean> {
    const operations = new Set(outputs.map(({ operationId }) => operationId))
    const { requests, uncertain } = await known(account, deskProjectId)
    return uncertain || [...requests.values()].some((request) => operations.has(request.operationId)
      && ['unconfirmed', 'pending_reconcile', 'save_failed_after_charge'].includes(request.phase))
  }

  /**
   * 套图不属于哪张画布，记在素材文件夹自己的编号下面。换过盘又搬回来的，两块盘各有一个编号，
   * 上一次没查清的可能在另一个下面。同一件商品图的操作编号跟着编号变，所以每个都重算一遍再查。
   */
  async function isKitUnresolvedElsewhere(account: CanvasAccount, { place, projectId }: NewTurn, deskProjectId: string, build: BuildOutputs): Promise<boolean> {
    const turns = await account.folder.read((root) => readTurns(root, place, projectId))
    for (const earlier of new Set(turns.map((turn) => turn.deskProjectId))) {
      if (earlier !== deskProjectId && await isUnresolved(account, earlier, await build(earlier))) return true
    }
    return false
  }

  /** 登记好就交给 `run`，`live` 里从这时起有它，占位才能放开。 */
  async function register(
    account: CanvasAccount, turn: NewTurn, startNew: boolean, deskProjectId: string, outputs: readonly NewOutput[], build: BuildOutputs,
  ): Promise<CanvasTurn> {
    const unresolved = !startNew && (await isUnresolved(account, deskProjectId, outputs)
      || (outputs.some(({ kitItem }) => kitItem) && await isKitUnresolvedElsewhere(account, turn, deskProjectId, build)))
    if (unresolved) throw new CanvasFailure('PREVIOUS_UNRESOLVED', generationUnresolvedMessage)
    const stored: StoredTurn = {
      ...turn, deskProjectId, createdAt: new Date(now()).toISOString(),
      outputs: outputs.map(({ outputId, operationId, kitItem }) => ({ outputId, operationId, kitItem: kitItem ?? null, settled: false, ending: null, message: null })),
    }
    // 先存这一条再发。存不上就停在这里，什么都没发。
    await changeTurns(account, turn.place, turn.projectId, (turns) => appendTurn(turns, stored))
    if (!account.isCurrent()) throw new CanvasFailure('WRITE_FAILED', canvasMessages.writeFailed)
    for (const { outputId, operationId } of outputs) live.set(outputId, { outputId, operationId, controller: new AbortController(), state: 'queued' })
    for (const output of outputs) {
      void run(account, stored, output, startNew).catch((error: unknown) => {
        live.delete(output.outputId)
        options.log?.('canvas.generate.failed', error)
      })
    }
    return view(stored, { requests: new Map(), uncertain: false })
  }

  return {
    async list(account: CanvasAccount, place: CanvasTurnPlace, projectId: string | null): Promise<readonly CanvasTurn[]> {
      const turns = await account.folder.read((root) => readTurns(root, place, projectId))
      const byProject = new Map<string, Known>()
      const shown: CanvasTurn[] = []
      for (const turn of turns) {
        let facts = byProject.get(turn.deskProjectId)
        if (!facts) byProject.set(turn.deskProjectId, facts = await known(account, turn.deskProjectId))
        const current = view(turn, facts)
        shown.push(current)
        if (turn.outputs.some(({ settled }) => !settled)) {
          await settle(account, turn, current).catch((error: unknown) => {
            account.folder.assertCurrent()
            options.log?.('canvas.turn.settle-failed', error)
          })
        }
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
      for (const { deskProjectId, outputs } of await account.folder.read((root) => readTurns(root, place, projectId))) {
        const output = outputs.find((item) => item.outputId === outputId)
        if (output) return { operationId: output.operationId, deskProjectId }
      }
      return null
    },

    /** 画布另存了一张：原来那张的记录抄一份过去。扣费的事实不抄，`deskProjectId` 仍指着原来那份。 */
    async copyTurns(account: CanvasAccount, from: string, to: string): Promise<void> {
      await account.folder.change(async (root) => {
        const turns = (await readTurns(root, 'board', from)).map((turn) => ({ ...turn, projectId: to }))
        if (turns.length) await writeKeptJson(turnsPath(root, 'board', to), { version: 1, turns }, turnsFormat, account.folder.assertCurrent)
      })
    },

    /** 界面只报轮次编号；在画布里的另外带着画布编号。 */
    async findPlace(account: CanvasAccount, turnId: string, projectId: string | null): Promise<CanvasTurnPlace> {
      if (projectId) return 'board'
      for (const place of ['image', 'edit', 'kit'] as const) {
        const turns = await account.folder.read((root) => readTurns(root, place, null))
        if (turns.some((turn) => turn.turnId === turnId)) return place
      }
      throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
    },

    /** 只停还没发出去的。发出去的钱已经扣了，照样收完。 */
    async stop(account: CanvasAccount, turnId: string, place: CanvasTurnPlace, projectId: string | null): Promise<CanvasTurn> {
      const shown = await refresh(account, turnId, place, projectId)
      for (const { outputId } of shown.outputs) {
        const entry = live.get(outputId)
        if (entry?.state === 'queued') entry.controller.abort()
      }
      return shown
    },

    async check(account: CanvasAccount, turnId: string, outputId: string, place: CanvasTurnPlace, projectId: string | null): Promise<CanvasTurn> {
      const turn = (await account.folder.read((root) => readTurns(root, place, projectId))).find((entry) => entry.turnId === turnId)
      if (!turn?.outputs.some((output) => output.outputId === outputId)) throw new CanvasFailure('NOT_FOUND', '没有找到这一次的记录，请到用量明细里看有没有扣费。')
      let message: string | null = null
      if (!live.has(outputId)) {
        try {
          await account.desk.recover(account.userId, { projectId: turn.deskProjectId, requestId: outputId }, {
            download: async (url) => {
              try { return { status: 200, files: [await account.download(url)] } } catch (error) {
                return { status: describeAiAssetDownloadFailure(error)?.httpStatus ?? 0, files: [] }
              }
            },
          })
        } catch (error) {
          account.folder.assertCurrent()
          message = customerReason(error instanceof Error ? error.message : '', '还没有查到结果，请到用量明细里看这一次有没有扣费。')
        }
      }
      const shown = await refresh(account, turnId, place, projectId)
      if (message === null) return shown
      const reason = message
      return {
        ...shown, outputs: shown.outputs.map((output): CanvasOutput => {
          if (output.outputId !== outputId || !isOpenStatus(output)) return output
          // 已经做好、只是又没存上的，不能说成「还没有查到结果」。手上那份也没了、存不回来的才换一句。
          return output.status === 'unsaved' && reason !== generationLostMessage ? output : { ...output, customerMessage: reason }
        }),
      }
    },

    /** 还在做的有几张。退出、换文件夹之前要问。 */
    activeCount: () => live.size + finishing,

    /** 换账号这件事有结果了，换成、没换成都算。 */
    async transitionSettled(): Promise<void> {
      for (const deliver of held.splice(0)) await deliver()
    },

    /**
     * 要换账号、要退出：排队的不发了。已经发出去的不掐：钱已经花了，等到了照样存；
     * 等不到的由 generation-desk 记着，下次登录接着查。
     */
    stopWaiting(): void {
      for (const entry of live.values()) if (entry.state === 'queued') entry.controller.abort()
    },

    /** 程序要关了，一个都不留。 */
    stopAll(): void {
      for (const entry of live.values()) entry.controller.abort()
    },
  }
}

export type CanvasGeneration = ReturnType<typeof createCanvasGeneration>
