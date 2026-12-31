/**
 * 首页和「AI 智能体」各装各的工具，这里是两边都看的一份：谁在装、装到哪了、上次有哪几个没装完。
 *
 * 只记「安装」。装完、没装成、客户取消了都算有结果，当场就告诉他了；退出软件时还没有结果的，下次打开写明
 * 「上次没装完」，等客户点「继续安装」，不自己接着装。星芒自己给新客户装的 DeepSeek 例外：首页照旧接着装，
 * 但客户明确点过取消的，等他自己再次点安装（first-run-service.ts 的 resolveTool）。
 */
import path from 'node:path'
import { isRecord } from './input-guards'
import type { InstallCancellationOutcome } from './install-cancellation'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from './safe-local-data'
import { AGENT_TOOL_IDS, type AgentInstallStep, type AgentToolFailure, type AgentToolId } from './ui-bridge/core/agents-contract'

const label = '工具安装记录'
const maxBytes = 4 * 1024

export type ToolInstallPage = 'home' | 'agents'

export interface ToolInstallProgress {
  /** 排着队，前面还有别的在装。 */
  readonly kind: 'waiting' | 'running'
  readonly step: AgentInstallStep
  /** 报不出百分比时是 null，不编数字。 */
  readonly percent: number | null
  readonly cancellable: boolean
}

/** 首页想装、还没真的开始装：正在核对磁盘和要不要授权，或者等客户同意授权。 */
export type ToolInstallPreparation = 'checking' | 'authorization'

export interface ToolInstallEntry extends ToolInstallProgress {
  /** 在哪一页点的。 */
  readonly page: ToolInstallPage
}

export interface ToolInstallRun {
  report(change: Partial<ToolInstallProgress>): void
  /** 有结果了：装好、没装成、取消都算。叫几次都行。不给 `installed` 就当是装好了。 */
  finish(installed?: boolean, failure?: AgentToolFailure): void
}

/** 两页上一次没装成的原因。只留在内存里，重开软件就没有了。 */
export type ToolInstallFailure = Pick<AgentToolFailure, 'reason' | 'detail' | 'diskSpace' | 'networkTimeout' | 'downloadIssue' | 'actionHint'> & {
  readonly fromHome?: boolean
}

/** 停没停下来照实说；停不下来时带着能给客户看的原因。 */
export type ToolInstallCancel = () => InstallCancellationOutcome | Promise<InstallCancellationOutcome>

export interface ToolInstallBoard {
  current(id: AgentToolId): ToolInstallEntry | null
  /** `cancel` 给另一页用：客户在那边点了取消。 */
  start(id: AgentToolId, page: ToolInstallPage, cancel: ToolInstallCancel): ToolInstallRun
  /** 没在装、或者说好了停不下来的，不去问那一页，原因是 null。 */
  cancel(id: AgentToolId): Promise<InstallCancellationOutcome>
  /** 不在准备时给 null。不进记录：没开始装的，退出就算了。 */
  preparing(id: AgentToolId): ToolInstallPreparation | null
  prepare(id: AgentToolId, state: ToolInstallPreparation | null): void
  /** 首页还没进安装队列就发现装不了，不记成上次没装完。 */
  failPreparation(id: AgentToolId, failure: AgentToolFailure): void
  /** 上次退出软件时还没装完，这次也还没再装过。 */
  interrupted(id: AgentToolId): boolean
  /** 客户明确点过取消。和退出时没装完分开记。 */
  deepSeekCancelled(): boolean
  /** 只跟随另一页的失败，自己发起的仍由原页面决定重试入口。取消的不算。 */
  failure(id: AgentToolId, from?: ToolInstallPage): AgentToolFailure | null
  /** 那一页把那句失败收掉了（客户点了「重新检测」）。 */
  clearFailure(id: AgentToolId): void
  /** 已经装着了，或者又开始装了：不用再提上次。 */
  forget(id: AgentToolId): void
  /** `stopped`：刚有结果，没装成或者取消了。 */
  subscribe(listener: (id: AgentToolId, stopped: boolean) => void): () => void
  /** 软件要退出了：之后停下来的都算没装完，记录不再改。 */
  close(): void
  /** 没退成（装更新时没给授权）：接着记、接着说，中间变过的补说一次。 */
  reopen(): void
  whenSaved(): Promise<void>
}

export interface ToolInstallBoardOptions {
  readonly filePath: string
  readonly onWriteFailure?: (error: unknown) => void
}

function readInstalls(filePath: string): { tools: AgentToolId[]; deepSeekCancelled: boolean } {
  const empty = { tools: [], deepSeekCancelled: false }
  try {
    const content = readSafeUtf8FileSync(filePath, label, maxBytes)
    if (content === null) return empty
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.tools)) return empty
    const listed = value.tools
    const deepSeekCancelled = value.deepSeekCancelled === true
    const tools = AGENT_TOOL_IDS.filter(id => listed.includes(id) && !(deepSeekCancelled && id === 'deepseek'))
    return { tools, deepSeekCancelled }
  } catch {
    // 读不出来就当没有这回事，客户照样能点「安装」。
    return empty
  }
}

export function createToolInstallBoard(options: ToolInstallBoardOptions): ToolInstallBoard {
  if (!path.isAbsolute(options.filePath)) throw new Error('工具安装记录必须使用绝对路径。')
  const running = new Map<AgentToolId, { entry: ToolInstallEntry; readonly cancel: ToolInstallCancel }>()
  const preparations = new Map<AgentToolId, ToolInstallPreparation>()
  const initial = readInstalls(options.filePath)
  const leftovers = new Set(initial.tools)
  const failures = new Map<AgentToolId, { page: ToolInstallPage; failure: AgentToolFailure }>()
  let deepSeekCancelled = initial.deepSeekCancelled
  let deepSeekRun = 0
  const listeners = new Set<(id: AgentToolId, stopped: boolean) => void>()
  const missed = new Set<AgentToolId>()
  let saved = JSON.stringify({ version: 1, ...initial })
  let writing: Promise<void> = Promise.resolve()
  let closed = false

  function save(): void {
    if (closed) return
    const tools = AGENT_TOOL_IDS.filter(id => (running.has(id) || leftovers.has(id)) && !(deepSeekCancelled && id === 'deepseek'))
    const next = JSON.stringify({ version: 1, tools, deepSeekCancelled })
    if (next === saved) return
    saved = next
    writing = writing.then(async () => {
      try {
        ensureSafeDataDirectory(path.dirname(options.filePath), label)
        await writeAtomicSafeUtf8File(options.filePath, `${next}\n`, label)
      } catch (error) {
        // 记不下来只是下次不提「上次没装完」，不能挡着安装。
        options.onWriteFailure?.(error)
      }
    })
  }

  function announce(id: AgentToolId, stopped = false): void {
    if (closed) {
      missed.add(id)
      return
    }
    for (const listener of [...listeners]) listener(id, stopped)
  }

  return {
    current: (id) => running.get(id)?.entry ?? null,
    start(id, page, cancel) {
      const held = { entry: { page, kind: 'waiting', step: 'runtime', percent: null, cancellable: true } as ToolInstallEntry, cancel }
      if (id === 'deepseek') {
        deepSeekRun += 1
        deepSeekCancelled = false
      }
      running.set(id, held)
      leftovers.delete(id)
      failures.delete(id)
      save()
      announce(id)
      return {
        report(change) {
          // 换过一次的，前一次晚到的进度不认。
          if (running.get(id) !== held) return
          const next = { ...held.entry, ...change }
          if (JSON.stringify(next) === JSON.stringify(held.entry)) return
          held.entry = next
          announce(id)
        },
        finish(installed = true, failure) {
          if (running.get(id) !== held) return
          running.delete(id)
          if (!installed && failure) failures.set(id, { page, failure })
          if (installed && id === 'deepseek') {
            deepSeekRun += 1
            deepSeekCancelled = false
          }
          save()
          announce(id, !installed)
        },
      }
    },
    async cancel(id) {
      const held = running.get(id)
      if (!held?.entry.cancellable) return { cancelled: false, reason: null }
      const run = deepSeekRun
      const outcome = await held.cancel()
      // 取消回执可能比本次停止还晚，也可能已经另开了一次或装好了。
      if (id === 'deepseek' && outcome.cancelled && run === deepSeekRun) {
        deepSeekCancelled = true
        save()
      }
      return outcome
    },
    preparing: (id) => preparations.get(id) ?? null,
    prepare(id, state) {
      if ((preparations.get(id) ?? null) === state) return
      if (state) preparations.set(id, state)
      else preparations.delete(id)
      announce(id)
    },
    failPreparation(id, failure) {
      if (running.has(id) || !preparations.delete(id)) return
      failures.set(id, { page: 'home', failure })
      announce(id, true)
    },
    interrupted: (id) => leftovers.has(id) && !running.has(id),
    deepSeekCancelled: () => deepSeekCancelled,
    failure(id, from) {
      const last = failures.get(id)
      return last && (!from || last.page === from) ? last.failure : null
    },
    clearFailure(id) {
      if (failures.delete(id)) announce(id)
    },
    forget(id) {
      const clear = id === 'deepseek' && deepSeekCancelled
      const failed = failures.delete(id)
      if (!leftovers.delete(id) && !clear && !failed) return
      if (clear) deepSeekCancelled = false
      save()
      announce(id)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close() {
      closed = true
    },
    reopen() {
      if (!closed) return
      closed = false
      save()
      const changed = [...missed]
      missed.clear()
      for (const id of changed) announce(id)
    },
    whenSaved: () => writing,
  }
}

// 首页和「AI 智能体」各建各的领域，跟着系统服务共用一份。
const sharedBoards = new WeakMap<object, ToolInstallBoard>()

export function resolveSharedToolInstallBoard(owner: object, options: ToolInstallBoardOptions): ToolInstallBoard {
  const known = sharedBoards.get(owner)
  if (known) return known
  const board = createToolInstallBoard(options)
  sharedBoards.set(owner, board)
  return board
}
