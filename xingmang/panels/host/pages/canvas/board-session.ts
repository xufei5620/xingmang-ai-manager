import type { CanvasBoardDocument, CanvasOutput, CanvasProjectSnapshot, CanvasTurn } from '../../../../core/canvas-contract'
import type { SaveProblem } from '../../../pages/canvas/board/BoardHeader'
import { addGenerated, applyResult, record, startHistory, type BoardHistory, type NodeResult } from '../../../pages/canvas/board/board-history'
import { countFitting, emptyBoard, maximumNodes, placePictures, savedDocument, savedNodeState, scaledHeight, type BoardNode, type NewPicture, type PicturePlacement } from '../../../pages/canvas/board/board-model'
import { ask, besideContent, findOperationNode, findOutput, isSameDocument, putTurn, toBoardDocument, toNodeResult, type CanvasApi } from './canvas-mapping'

const saveDelay = 800
const mostUnanswered = 20

interface Problem {
  readonly code: string
  readonly customerMessage: string
}
const changedElsewhere: Problem = { code: 'CHANGED_ELSEWHERE', customerMessage: '文件夹里已经有另一份，这次没有存。' }

/** 盘上有一份，手上的不能存进去。坏了的、更新版本存的也算：原文件要留着，手上的只能另存。 */
function isAnotherCopy({ code }: Problem): boolean {
  return code === 'CHANGED_ELSEWHERE' || code === 'DAMAGED' || code === 'NEWER_VERSION'
}

function isWaiting({ status }: CanvasOutput): boolean {
  return status === 'running' || status === 'queued'
}

type Placement = Omit<PicturePlacement, 'pictures'> & { readonly ratio?: string }
type PendingTurn = NonNullable<CanvasBoardDocument['pendingTurns']>[number]

export interface BoardSnapshot {
  /** 只给界面当 key 用：新画布第一次存上、有了编号，也不重新打开一遍。 */
  readonly key: string
  readonly projectId?: string
  readonly name: string
  readonly history: BoardHistory
  /** 格子删掉以后，仍可按这张画布的生成记录取回结果。 */
  readonly turns: readonly CanvasTurn[]
  readonly prompt: string
  readonly saveProblem?: SaveProblem
}

export interface BoardSessionOptions {
  /** 同一个人续期以后接口会换一份，每次都拿最新的。 */
  api(): CanvasApi
  changed(): void
  /** 再放就超过一张画布能存的数了，这一下没有算数。 */
  full(): void
  /** 生成已经登记，但画布里放不下的张数。 */
  left(count: number): void
  /** 没存成是因为素材文件夹用不了。 */
  folderLost(): void
  pictureSize(assetId: string): Promise<{ readonly width: number; readonly height: number } | null>
}

export interface BoardSession {
  read(): BoardSnapshot
  /** 有没有往里放过东西。空的新画布不建文件。 */
  isEmpty(): boolean
  /** 手上的样子还没到硬盘上，正在写的也算。关掉软件就没了。 */
  isUnsaved(): boolean
  /** 上一次没存成的原因。 */
  saveFailure(): string | undefined
  update(change: (history: BoardHistory) => BoardHistory): void
  setPrompt(prompt: string): void
  /** 点生成时认准手上这份草稿，真的要发了才记下这一轮。 */
  capturePrompt(prompt: string): (turnId: string) => void
  rename(name: string): Promise<string | null>
  /** 现在就存，等它存完。交回画布编号；没存上回 null。 */
  save(): Promise<string | null>
  /** 盘上那份跟手上的对不上：手上的另存成一张叫 `name` 的，盘上那份不动。没另存成回 null，手上的还是原来那样。 */
  saveApart(name: string): Promise<string | null>
  /** 有没存的才存。空的新画布不会因为它建出文件来。 */
  flush(): Promise<void>
  /** 跟盘上那份对一遍再接着存：没有它就另建一份；是别的样子、或者打不开，就不盖，算没存上。 */
  recheck(): Promise<void>
  /** 交回有几张放不下。 */
  place(placement: Omit<PicturePlacement, 'pictures'> & { readonly pictures: readonly NewPicture[] }): number
  /** 先把请求编号存上。回话、出图事件和重开后的记录，谁先到谁认领这一笔。 */
  prepareTurn(turnId: string, target: Placement | { turn: CanvasTurn; outputId: string }): Promise<string | null>
  cancelTurn(turnId: string): void
  acceptTurn(turn: CanvasTurn): void
  pendingTurns(): readonly PendingTurn[]
  applyTurn(turn: CanvasTurn): void
  /** 手上的几轮。 */
  turns(): readonly CanvasTurn[]
  /** 从记录里读回来的。`before` 是开始读的时候手上的样子：之后变过的是刚收到的，比读回来的新，不用它盖。 */
  applyTurns(loaded: readonly CanvasTurn[], before: readonly CanvasTurn[], checked?: readonly PendingTurn[]): void
  findTurn(nodeId: string): { readonly turn: CanvasTurn; readonly outputId: string } | null
  /** 删掉以后不再存，不然刚删的又写回去。 */
  close(): void
  /** 删掉又撤销：用手上这一份接着画。`onDisk` 是盘上那份拿回来了没有。 */
  reopen(onDisk: boolean): Promise<void>
}

/**
 * 打开着的一张画布。改动攒一小会儿存一次，一次一次排队存，后面的不会比前面的先落盘。
 * 切到别的页面、别的画布它都还在，晚到的图照样写进自己这一张。
 * 还没存过的先叫 `draftName`，存的时候由主进程取一个不重的名字。
 */
export function createBoardSession(options: BoardSessionOptions, draftName: string, opened?: CanvasProjectSnapshot): BoardSession {
  let promptDraft = opened?.document.promptDraft
  let pending = opened?.document.pendingTurns ?? []
  // 位置只在窗口里用。重开时按画布当前的空位放，不能盖掉后来画的东西。
  const placements = new Map<string, Placement>()
  let snapshot: BoardSnapshot = {
    key: crypto.randomUUID(), projectId: opened?.projectId, name: opened?.name ?? draftName, prompt: promptDraft?.text ?? '',
    history: startHistory(opened ? toBoardDocument(opened.document) : emptyBoard), turns: [],
  }
  let revision = opened?.revision ?? 0
  /** 盘上那份应该是什么样：上次读到、或者上次存成的。 */
  let lastStored = opened?.document
  /** 交出去了、没等到说存成了的那几份：可能已经写进去了，只是回话没收到，或者写完那一刻盘被拔了。 */
  let unanswered: readonly CanvasBoardDocument[] = []
  let folderGone = false
  let dirty = false
  let writing = false
  let failure: string | undefined
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<unknown> = Promise.resolve()

  function isEmpty(): boolean {
    return snapshot.projectId === undefined && snapshot.history.present.nodes.length === 0 && !promptDraft && !pending.length
  }

  function set(change: Partial<BoardSnapshot>): void {
    snapshot = { ...snapshot, ...change }
    options.changed()
  }

  function schedule(): void {
    dirty = true
    if (timer === undefined && !closed) timer = setTimeout(() => void save(), saveDelay)
  }

  function setPrompt(text: string): void {
    if (text === snapshot.prompt) return
    promptDraft = text ? { text } : undefined
    // 在空白新画布上打了几个字又删掉，别为它建空文件。
    if (isEmpty()) {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      dirty = false
    } else schedule()
    set({ prompt: text })
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work, work)
    queue = next.catch(() => undefined)
    return next
  }

  function noteFailure(problem: Problem): null {
    failure = problem.customerMessage
    set({ saveProblem: isAnotherCopy(problem) ? 'changed-elsewhere' : 'failed' })
    if (problem.code === 'FOLDER_NOT_READY') options.folderLost()
    return null
  }

  /** 刚新建的那一张是空的，接下来往里存；以后对的也是它，不是换编号以前那一份。 */
  function startFrom(created: CanvasProjectSnapshot): void {
    revision = created.revision
    lastStored = created.document
    unanswered = []
    folderGone = false
  }

  /** 盘拔着的时候一直存不进去，只记刚拔的那一次：接着画的每一笔都记，会把真写进去的那一份挤掉。 */
  function noteUnanswered(document: CanvasBoardDocument, code: string): void {
    const gone = code === 'FOLDER_NOT_READY'
    if (code !== 'CHANGED_ELSEWHERE' && !(gone && folderGone)) unanswered = [...unanswered, document].slice(-mostUnanswered)
    folderGone = gone
  }

  /** `turnsFrom` 是换编号以前那一张：没查清的生成跟着走，再做之前才认得出来、先问客户。 */
  async function writeOnce(again = false, turnsFrom?: string): Promise<string | null> {
    if (closed) return null
    if (!snapshot.projectId) {
      const created = await ask(() => options.api().createProject({ ...(snapshot.name === draftName ? {} : { name: snapshot.name }), ...(turnsFrom ? { turnsFrom } : {}) }))
      if (!created.ok) return noteFailure(created.error)
      startFrom(created.data)
      set({ projectId: created.data.projectId, name: created.data.name })
    }
    const { projectId } = snapshot
    if (!projectId) return null
    if (!dirty) return projectId
    // 直接交出去，不先读一遍：窗口说没就没的时候，只有当场交出去的这一笔还能存上。盘上是不是另一份，
    // 主进程写之前那一刻按内容对。
    dirty = false
    writing = true
    const document = { ...savedDocument(snapshot.history.present), ...(promptDraft ? { promptDraft } : {}), ...(pending.length ? { pendingTurns: pending } : {}) }
    const saved = await ask(() => options.api().saveProject({ projectId, baseRevision: revision, document }))
    writing = false
    if (saved.ok) {
      revision = saved.data.revision
      lastStored = document
      unanswered = []
      folderGone = false
      failure = undefined
      // 没有要改的也说一声：外面数着还有几个没存上的。
      set({ saveProblem: undefined })
      return projectId
    }
    dirty = true
    // 原来的盘不在了、换了一个新的素材文件夹：新的里面没有这个画布，东西还在手上，不能一直存不上。
    if (saved.error.code === 'NOT_FOUND' && !again && !closed) {
      set({ projectId: undefined })
      return writeOnce(true, projectId)
    }
    noteUnanswered(document, saved.error.code)
    // 盘上其实就是上次交出去的那一份：接着存，不算两份，也不用多出一张。
    if (saved.error.code === 'CHANGED_ELSEWHERE' && !again && await compare(projectId) === 'same') return writeOnce(true)
    return noteFailure(saved.error)
  }

  /**
   * 盘上那份还是不是上次存的那一份。编号一样、内容不一样的是以前的备份，或者别处改过的。
   * 不是、或者读不出来，交回为什么不能存。一时读不出来跟没有它是两回事，不能因为这个多建一份。
   */
  async function compare(projectId: string): Promise<'same' | 'missing' | Problem> {
    const read = await ask(() => options.api().openProject({ projectId }))
    if (!read.ok) return read.error.code === 'NOT_FOUND' ? 'missing' : read.error
    const { document } = read.data
    if (![lastStored, ...unanswered].some((ours) => isSameDocument(document, ours))) return changedElsewhere
    // 没等到回话的那一份其实存上了的，接着它往下存。
    revision = read.data.revision
    lastStored = document
    unanswered = []
    return 'same'
  }

  async function recheck(): Promise<void> {
    const { projectId } = snapshot
    if (closed || !projectId) return
    // 有没存的直接存，盘上是另一份主进程会说。
    if (dirty) return void await writeOnce()
    const found = await compare(projectId)
    if (found !== 'same' && found !== 'missing' && isAnotherCopy(found)) {
      dirty = true
      noteFailure(found)
      return
    }
    if (found === 'missing' && (snapshot.history.present.nodes.length > 0 || promptDraft)) dirty = true
    if (dirty) await writeOnce()
  }

  /** 排到自己时要是已经存上了（文件夹又换回来了），就不用再多一张。 */
  async function writeApart(name: string): Promise<string | null> {
    if (closed || snapshot.saveProblem !== 'changed-elsewhere') return writeOnce()
    const { projectId: turnsFrom } = snapshot
    let created = await ask(() => options.api().createProject({ name, ...(turnsFrom ? { turnsFrom } : {}) }))
    // 原来那份的生成记录也是更新版本存的，抄不过来：先把画的存下来。没查清的几格找不到记录，再做之前照样先问。
    if (!created.ok && turnsFrom && isAnotherCopy(created.error)) created = await ask(() => options.api().createProject({ name }))
    if (!created.ok) {
      failure = created.error.customerMessage
      if (created.error.code === 'FOLDER_NOT_READY') options.folderLost()
      return null
    }
    startFrom(created.data)
    dirty = true
    set({ projectId: created.data.projectId, name: created.data.name, saveProblem: undefined })
    return writeOnce()
  }

  function enqueueWrite(write: () => Promise<string | null>): Promise<string | null> {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    return enqueue(write)
  }

  function save(): Promise<string | null> {
    return enqueueWrite(() => writeOnce())
  }

  function update(change: (history: BoardHistory) => BoardHistory, stored = true): void {
    const history = change(snapshot.history)
    if (history === snapshot.history) return
    // 撤销、把删掉的拿回来也会变多。超过一格，主进程就整份不收，后面改的全都存不上。
    if (history.present.nodes.length > Math.max(maximumNodes, snapshot.history.present.nodes.length)) return options.full()
    const edited = history.present !== snapshot.history.present
    // 先记下有没存的，再告诉外面变了：外面数着还有几个没存上。
    if (edited && stored) schedule()
    set({ history })
  }

  /** 出来的图多半不是占位的那个形状，按图本来的比例改高，不裁掉一截。 */
  async function fitPicture(nodeId: string, assetId: string): Promise<void> {
    const size = await options.pictureSize(assetId)
    const node = snapshot.history.present.nodes.find(({ id }) => id === nodeId)
    if (!size || node?.assetId !== assetId) return
    const height = scaledHeight(node.width, size.width, size.height)
    if (Math.abs(height - node.height) > 2) update((history) => applyResult(history, nodeId, { height }))
  }

  function applyTo(node: BoardNode, result: NodeResult): void {
    if (node.awaitingTurn) result = { ...result, awaitingTurn: undefined }
    const changed = (Object.keys(result) as (keyof NodeResult)[]).filter((key) => node[key] !== result[key])
    if (changed.length === 0) return
    // 扣没扣费、是不是只差存盘不进画布文件，重新打开时从生成记录里补回来。光补它不算改过，不能只看了一眼就变成「刚刚编辑」。
    const stored = changed.some((key) => {
      if (key === 'state') return savedNodeState(node.state) !== savedNodeState(result.state)
      return key !== 'charge' && key !== 'failureMessage' && key !== 'unsaved' && key !== 'awaitingTurn'
    })
    update((history) => applyResult(history, node.id, result), stored)
    if (result.assetId !== undefined) void fitPicture(node.id, result.assetId)
  }

  function cancelTurn(turnId: string): void {
    if (!pending.some((item) => item.turnId === turnId)) return
    pending = pending.filter((item) => item.turnId !== turnId)
    placements.delete(turnId)
    schedule()
  }

  function placeRegistered(turn: CanvasTurn, { retryOutputId }: PendingTurn): void {
    const placement = placements.get(turn.turnId) ?? { center: besideContent(snapshot.history.present, turn.outputs.length), ratio: turn.ratio }
    cancelTurn(turn.turnId)
    if (retryOutputId) {
      const { outputId } = turn.outputs[0]
      if (promptDraft?.remainingOutputIds?.includes(retryOutputId)) {
        promptDraft = { text: promptDraft.text, remainingOutputIds: promptDraft.remainingOutputIds.map((id) => id === retryOutputId ? outputId : id) }
      }
      const node = findOperationNode(snapshot.history, retryOutputId)
      if (node) {
        update((history) => applyResult(history, node.id, { state: 'running', charge: undefined, unsaved: undefined, operationId: outputId }))
        return
      }
    }
    const pictures = turn.outputs.map(({ outputId }): NewPicture => ({ id: crypto.randomUUID(), state: 'running', operationId: outputId, ratio: placement.ratio }))
    const left = pictures.length - countFitting(snapshot.history.present, { ...placement, pictures })
    update((history) => addGenerated(history, { ...placement, pictures }, () => crypto.randomUUID()))
    if (left) options.left(left)
  }

  function settlePrompt(turn: CanvasTurn): void {
    if (!promptDraft) return
    if (promptDraft.turnId === turn.turnId && turn.outputs.length > 0 && turn.outputs.every((output) => output.status === 'done')) return setPrompt('')
    const waiting = promptDraft.remainingOutputIds
    if (!waiting) return
    const remaining = waiting.filter((id) => !turn.outputs.some((output) => output.outputId === id && output.status === 'done'))
    if (!remaining.length) return setPrompt('')
    if (remaining.length < waiting.length) {
      promptDraft = { text: promptDraft.text, remainingOutputIds: remaining }
      schedule()
    }
  }

  function waitingForRetry(outputId: string): boolean {
    return pending.some((item) => item.retryOutputId === outputId)
  }

  function applyTurn(turn: CanvasTurn, batch = false): void {
    // 读整份记录时只在最后通知一次。没有对应格子时也得刷新「生成记录」。
    snapshot = { ...snapshot, turns: putTurn(snapshot.turns, turn) }
    const registered = pending.find((item) => item.turnId === turn.turnId)
    if (registered && turn.outputs.length > 0) placeRegistered(turn, registered)
    for (const output of turn.outputs) {
      const node = findOperationNode(snapshot.history, output.outputId)
      if (node && !waitingForRetry(output.outputId)) applyTo(node, toNodeResult(output))
    }
    settlePrompt(turn)
    if (registered) void save()
    if (!batch) options.changed()
  }

  return {
    read: () => snapshot,
    isEmpty,
    isUnsaved: () => !closed && !isEmpty() && (dirty || writing),
    saveFailure: () => failure,
    update: (change) => update(change),
    setPrompt,
    capturePrompt(prompt) {
      // 等确认时可能已经改过，删了再写成同一句也算新稿。确认重新生成时会换一个编号。
      let submitted = promptDraft
      return (turnId) => {
        if (!submitted || submitted !== promptDraft || !prompt || submitted.text.trim() !== prompt) return
        promptDraft = { text: submitted.text, turnId }
        submitted = promptDraft
        schedule()
      }
    },
    async rename(name) {
      if (!await save()) return failure ? `名字没有改。${failure}` : '没有存上，名字没有改，请稍后再试。'
      return enqueue(async () => {
        const { projectId } = snapshot
        if (!projectId || closed) return null
        const result = await ask(() => options.api().renameProject({ projectId, name }))
        if (!result.ok) return result.error.customerMessage
        // 改的只是名字。回来的 revision 不能接过来：万一盘上是另一份，下一次存就把它盖掉了。
        set({ name })
        return null
      })
    },
    save,
    saveApart: (name) => enqueueWrite(() => writeApart(name)),
    async flush() {
      if (dirty) await save()
      else await queue
    },
    recheck: () => enqueue(recheck),
    place(placement) {
      const left = placement.pictures.length - countFitting(snapshot.history.present, placement)
      update((history) => record(history, placePictures(history.present, placement, () => crypto.randomUUID())))
      return left
    },
    async prepareTurn(turnId, target) {
      if ('outputId' in target) {
        // 重试只接替一张。先留下整批尚未完成的编号，重开时不用猜哪几轮属于同一稿。
        if (promptDraft?.turnId === target.turn.turnId) {
          const remainingOutputIds = target.turn.outputs.filter((output) => output.status !== 'done').map((output) => output.outputId)
          promptDraft = { text: promptDraft.text, remainingOutputIds }
        }
        pending = [...pending, { turnId, retryOutputId: target.outputId }]
      } else {
        placements.set(turnId, target)
        pending = [...pending, { turnId }]
      }
      schedule()
      const id = await save()
      if (!id) cancelTurn(turnId)
      return id
    },
    cancelTurn,
    pendingTurns: () => pending,
    acceptTurn(turn) {
      // 迟到的受理回话可能还写着排队，不能再放一遍，也不能盖掉已经收到的结果。
      if (pending.some((item) => item.turnId === turn.turnId)) applyTurn(turn)
    },
    applyTurn,
    turns: () => snapshot.turns,
    applyTurns(loaded, before, checked = []) {
      // 先核对重试，再回放原格。只认查询前已交出去、原记录还在而重试没有登记的那一笔。
      // 读失败、整份记录找不到、查询期间才发出的重试都不能据此断定没扣费。
      for (const item of checked) {
        if (!item.retryOutputId || !pending.includes(item) || loaded.some((turn) => turn.turnId === item.turnId)) continue
        const original = findOutput(loaded, item.retryOutputId)
        if (!original) continue
        const incomplete = original.turn.historyIncomplete
        if (incomplete === true || incomplete?.includes(item.retryOutputId)) continue
        cancelTurn(item.turnId)
        const waiting = promptDraft?.remainingOutputIds
        if (promptDraft && waiting?.includes(item.retryOutputId)
          && original.turn.outputs.every((output) => output.status === 'done' || waiting.includes(output.outputId))
          && waiting.every((id) => !waitingForRetry(id) && original.turn.outputs.some((output) => output.outputId === id))) {
          promptDraft = { text: promptDraft.text, turnId: original.turn.turnId }
        }
      }
      const previous = snapshot.turns
      for (const turn of loaded) {
        const held = snapshot.turns.find(({ turnId }) => turnId === turn.turnId)
        if (!held || before.includes(held)) applyTurn(turn, true)
      }
      // 早就登记过、现在读不到的：结果不会再来了，按没查清算，不能让它一直转圈。其实还在做的，做好了照样收。
      for (const turn of before) {
        if (!snapshot.turns.includes(turn) || loaded.some(({ turnId }) => turnId === turn.turnId)) continue
        if (turn.outputs.some(isWaiting)) applyTurn({ ...turn, outputs: turn.outputs.map((output) => isWaiting(output) ? { outputId: output.outputId, status: 'unconfirmed' } : output) }, true)
      }
      if (snapshot.turns !== previous) options.changed()
      // 写着正在做、记录里却没有的：不知道扣没扣，不能让它一直转圈。也按没查清算，再做之前会先问客户。
      for (const node of snapshot.history.present.nodes) {
        const retrying = node.operationId && waitingForRetry(node.operationId)
        if (retrying || (savedNodeState(node.state) === 'running' && (node.operationId === undefined || !findOutput(snapshot.turns, node.operationId)))) {
          applyTo(node, { state: 'unconfirmed', charge: undefined, unsaved: undefined })
        }
      }
    },
    findTurn(nodeId) {
      const operationId = snapshot.history.present.nodes.find(({ id }) => id === nodeId)?.operationId
      const found = operationId === undefined || waitingForRetry(operationId) ? undefined : findOutput(snapshot.turns, operationId)
      // 另存过的换了编号，正在做的那几轮发回来的还是原来的编号：查、重做都用现在这张的。
      return found ? { turn: { ...found.turn, projectId: snapshot.projectId }, outputId: found.output.outputId } : null
    },
    close() {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
    reopen(onDisk) {
      closed = false
      if (!onDisk) dirty = true
      return enqueue(recheck)
    },
  }
}
