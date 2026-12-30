import type { CanvasPromptSummary } from '../../../../core/canvas-contract'
import { maximumPrompt } from '../../../pages/canvas/generation-options'
import type { PromptListProps } from '../../../pages/canvas/prompt-list'
import type { PromptSample } from '../../../pages/canvas/types'
import { readingMilliseconds, type ToastMessage } from '../../../ui/Toast'
import { readXingmangUiBridge } from '../../bridge'
import { ask, type CanvasApi } from './canvas-mapping'
import { promptCovers } from './prompt-covers'

const ownCategory = '我的'
const maximumTitle = 16

/** 自己存的没有名字，取第一行开头那几个字。 */
export function namePrompt(text: string): string {
  const line = [...text.trim().split('\n')[0].replace(/[\x00-\x1f\x7f]+/g, ' ').trim()]
  return line.length > maximumTitle ? `${line.slice(0, maximumTitle).join('')}…` : line.join('') || '提示词'
}

export function toPromptSample({ promptId, origin, category, title, text, favorite }: CanvasPromptSummary): PromptSample {
  return { id: promptId, origin, category, title, text, url: promptCovers[promptId], favorite }
}

export interface PromptShelfState {
  readonly prompts: readonly CanvasPromptSummary[]
  readonly status?: PromptListProps['status']
}

interface PromptShelfOptions {
  api(): CanvasApi | undefined
  changed(state: PromptShelfState): void
  notify(message: ToastMessage): void
}

interface PromptUndo {
  readonly prompts: readonly CanvasPromptSummary[]
  /** 同一次撤销里可能连相邻的几条都删了，只记第一回删除前自己的编号顺序。 */
  readonly order: readonly string[]
  readonly problem?: string
}

interface PromptWork {
  queue: Promise<void>
  readonly undoGroup: symbol
  undo?: PromptUndo
  dismissUndo?: () => void
  shelf?: {
    findOwn(text: string): CanvasPromptSummary | undefined
    putSaved(saved: CanvasPromptSummary, afterPromptId?: string): void
    offerUndo(owner: CanvasApi, undo: PromptUndo): void
  } | null
  expired?: boolean
}

// 同一次登录的读写接着排队。离开画布后只短暂保留撤销所需的原文和顺序，
// 不为等一次撤销留住整张画布。续登、换人拿到的都是另一份接口。
const workByLogin = new WeakMap<CanvasApi, PromptWork>()

function workFor(owner: CanvasApi): PromptWork {
  const work = workByLogin.get(owner) ?? { queue: Promise.resolve(), undoGroup: Symbol() }
  workByLogin.set(owner, work)
  return work
}

function watchLogin(work: PromptWork, dismiss?: () => void) {
  return readXingmangUiBridge()?.account.subscribe((event) => {
    if (event.type !== 'account-scope-reset' && event.type !== 'session-expired') return
    work.expired = true
    dismiss?.()
  })
}

function undoMessage({ prompts, problem }: PromptUndo) {
  return {
    text: problem ?? (prompts.length === 1 ? '已删除提示词' : `已删除 ${prompts.length} 条提示词`),
    actionLabel: problem ? '重试' : '撤销',
  }
}

function releaseUndo(work: PromptWork, undo: PromptUndo): void {
  if (work.undo !== undo) return
  work.undo = undefined
  work.dismissUndo = undefined
}

// 回首页再进来仍能撤销，但不能在别的页上出现按钮，包括这时才到的保存失败。
function waitForReturn(work: PromptWork, undo: PromptUndo): void {
  work.dismissUndo?.()
  work.undo = undo
  const timer = setTimeout(forget, readingMilliseconds(undoMessage(undo)))
  const stop = watchLogin(work, forget)
  work.dismissUndo = forget
  function forget() {
    clearTimeout(timer)
    stop?.()
    releaseUndo(work, undo)
  }
}

/** 提示词和收藏。点爱心先在画面上变，没存上再变回来，说明原因。 */
export function createPromptShelf({ api, changed, notify }: PromptShelfOptions) {
  let state: PromptShelfState = { prompts: [], status: 'loading' }
  let reads = 0

  function set(next: PromptShelfState): void {
    state = next
    changed(state)
  }

  function replace(promptId: string, prompt: CanvasPromptSummary): void {
    set({ ...state, prompts: state.prompts.map((item) => item.promptId === promptId ? prompt : item) })
  }

  function find(promptId: string): CanvasPromptSummary | undefined {
    return state.prompts.find((item) => item.promptId === promptId)
  }

  function enqueue(run: (owner: CanvasApi, current: () => boolean) => Promise<void>): Promise<void> {
    const owner = api()
    if (!owner) return Promise.resolve()
    const work = workFor(owner)
    const current = () => owner === api() && !work.expired
    const stop = watchLogin(work)
    const done = work.queue.then(() => current() ? run(owner, current) : undefined).finally(stop)
    work.queue = done.catch(() => undefined)
    return done
  }

  /** 等前面的都存完再读，不把旧样子读回来盖上。 */
  function load(): Promise<void> {
    reads += 1
    const ticket = reads
    if (state.status === 'failed') set({ ...state, status: 'loading' })
    return enqueue(async (owner, current) => {
      if (ticket !== reads) return
      const result = await ask(() => owner.listPrompts())
      if (ticket !== reads || !current()) return
      if (result.ok) {
        const { prompts, recovery } = result.data
        set({ prompts })
        if (recovery === 'backup') notify({ text: '已从备份读取提示词收藏，可能缺少最近的改动。' })
        if (recovery === 'damaged') notify({ text: '提示词收藏已损坏，没有可用的备份。已保留损坏的文件。' })
        return
      }
      // 手上已经有的照样能用，下次打开再读。
      if (state.prompts.length === 0) set({ prompts: [], status: 'failed' })
      notify({ text: result.error.customerMessage })
    })
  }

  function findOwn(text: string): CanvasPromptSummary | undefined {
    return state.prompts.find((item) => item.origin === 'mine' && item.text === text)
  }

  function putSaved(saved: CanvasPromptSummary, afterPromptId?: string): void {
    const prompts = state.prompts.filter((item) => item.promptId !== saved.promptId && (item.origin !== 'mine' || item.text !== saved.text))
    const index = prompts.findIndex((item) => item.promptId === afterPromptId) + 1
    prompts.splice(index, 0, saved)
    set({ ...state, prompts })
  }

  const shelf = { findOwn, putSaved, offerUndo }

  // 重开助手会重新读列表，不能再靠旧编号找回原文。连删时合在同一个按钮里一起存回去。
  function offerUndo(owner: CanvasApi, undo: PromptUndo): void {
    const work = workFor(owner)
    if (work.shelf === null) return waitForReturn(work, undo)
    if (work.shelf && work.shelf !== shelf) return work.shelf.offerUndo(owner, undo)
    const { prompts } = undo
    work.undo = undo
    let used = false
    notify({
      ...undoMessage(undo),
      actionGroup: work.undoGroup,
      until(dismiss) {
        work.dismissUndo = () => {
          used = true
          dismiss()
        }
        const stop = watchLogin(work, dismiss)
        return () => {
          stop?.()
          releaseUndo(work, undo)
        }
      },
      onAction() {
        if (used || api() !== owner || work.expired) return
        used = true
        releaseUndo(work, undo)
        void enqueue(async (_, current) => {
          const order = [...undo.order]
          const missing = new Set(prompts.map(({ promptId }) => promptId))
          for (const [index, { promptId, title, text, category }] of prompts.entries()) {
            if (!current()) return
            // 连删时按原顺序找还在的上一条。存回去会换编号，后续恢复和重试都跟着换。
            const position = order.indexOf(promptId)
            const known = (work.shelf ?? shelf).findOwn(text)
            if (known && known.promptId !== promptId) {
              order[position] = known.promptId
              continue
            }
            let previous = position - 1
            while (previous >= 0 && missing.has(order[previous])) previous -= 1
            const afterPromptId = order[previous]
            const result = await ask(() => owner.savePrompt({ title, text, category, ...(afterPromptId ? { afterPromptId } : {}) }))
            if (!current()) return
            if (!result.ok) return offerUndo(owner, { prompts: prompts.slice(index), order, problem: result.error.customerMessage })
            missing.delete(promptId)
            order[position] = result.data.promptId
            const target = work.shelf ?? shelf
            target.putSaved(result.data, afterPromptId)
          }
        })
      },
    })
  }

  function remove(promptId: string): Promise<void> {
    return enqueue(async (owner, current) => {
      const prompt = find(promptId)
      if (prompt?.origin !== 'mine') return
      const result = await ask(() => owner.deletePrompt({ promptId }))
      if (!current()) return
      if (!result.ok) return notify({ text: result.error.customerMessage })
      const pending = workFor(owner).undo
      const earlier = pending?.order ?? []
      const added = state.prompts.filter((item) => item.origin === 'mine' && !earlier.includes(item.promptId))
      set({ ...state, prompts: state.prompts.filter((item) => item.promptId !== promptId) })
      offerUndo(owner, { prompts: [...(pending?.prompts ?? []), prompt], order: [...added.map((item) => item.promptId), ...earlier] })
    })
  }

  async function setFavorite(promptId: string, favorite: boolean): Promise<void> {
    const prompt = find(promptId)
    if (prompt?.origin !== 'official' || prompt.favorite === favorite) return
    // 爱心立即变，写盘却排在读盘后面。此前排队或还没读完的列表都不能再盖回来。
    reads += 1
    replace(promptId, { ...prompt, favorite })
    return enqueue(async (owner, current) => {
      const result = await ask(() => owner.setPromptFavorite({ promptId, favorite }))
      if (result.ok || !current()) return
      const now = find(promptId)
      if (now) replace(promptId, { ...now, favorite: !favorite })
      notify({ text: result.error.customerMessage })
    })
  }

  return {
    connect(owner: CanvasApi) {
      const work = workFor(owner)
      const pending = work.undo
      work.shelf = shelf
      if (pending && !work.expired) {
        work.dismissUndo?.()
        offerUndo(owner, pending)
      }
      return () => {
        if (work.shelf !== shelf) return
        work.shelf = null
        if (work.undo) waitForReturn(work, work.undo)
      }
    },
    load,
    setFavorite,
    remove,
    /** 把画布上的一段文字存进来。 */
    async save(text: string): Promise<void> {
      if (text.length > maximumPrompt) return notify({ text: `这段文字太长，最多能收藏 ${maximumPrompt} 字。` })
      if (state.prompts.some((prompt) => prompt.origin === 'mine' && prompt.favorite && prompt.text === text)) return notify({ text: '这段文字已经在我的收藏里' })
      await enqueue(async (owner, current) => {
        const result = await ask(() => owner.savePrompt({ title: namePrompt(text), text, category: ownCategory }))
        if (!current()) return
        if (!result.ok) return notify({ text: result.error.customerMessage })
        putSaved(result.data)
        notify({ text: '已存进我的收藏' })
      })
    },
  }
}
