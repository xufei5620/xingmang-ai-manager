import type { CanvasPromptSummary } from '../../../../core/canvas-contract'
import { maximumPrompt } from '../../../pages/canvas/generation-options'
import type { PromptListProps } from '../../../pages/canvas/prompt-list'
import type { PromptSample } from '../../../pages/canvas/types'
import type { ToastMessage } from '../../../ui/Toast'
import { ask, type CanvasApi } from './canvas-mapping'
import { promptCovers } from './prompt-covers'

const ownCategory = '我的'
const maximumTitle = 16

/** 自己存的没有名字，取第一行开头那几个字。 */
export function namePrompt(text: string): string {
  const line = [...text.trim().split('\n')[0].replace(/[\x00-\x1f\x7f]+/g, ' ').trim()]
  return line.length > maximumTitle ? `${line.slice(0, maximumTitle).join('')}…` : line.join('') || '提示词'
}

export function toPromptSample({ promptId, category, title, text, favorite }: CanvasPromptSummary): PromptSample {
  return { id: promptId, category, title, text, url: promptCovers[promptId], favorite }
}

export interface PromptShelfState {
  readonly prompts: readonly CanvasPromptSummary[]
  readonly status?: PromptListProps['status']
}

interface PromptShelfOptions {
  api(): CanvasApi | undefined
  canUndo(): boolean
  changed(state: PromptShelfState): void
  notify(message: ToastMessage): void
}

/** 提示词和收藏。点爱心先在画面上变，没存上再变回来，说明原因。 */
export function createPromptShelf({ api, canUndo, changed, notify }: PromptShelfOptions) {
  let state: PromptShelfState = { prompts: [], status: 'loading' }
  let reads = 0
  /** 一个一个存：同一条连着点几下，最后存下的就是最后看见的样子。 */
  let queue: Promise<unknown> = Promise.resolve()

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

  function enqueue(work: () => Promise<void>): Promise<void> {
    const done = queue.then(work)
    queue = done.catch(() => undefined)
    return done
  }

  /** 等前面的都存完再读，不把旧样子读回来盖上。 */
  function load(): Promise<void> {
    reads += 1
    const ticket = reads
    if (state.status === 'failed') set({ ...state, status: 'loading' })
    return enqueue(async () => {
      const current = api()
      if (!current || ticket !== reads) return
      const result = await ask(() => current.listPrompts())
      if (ticket !== reads || current !== api()) return
      if (result.ok) return set({ prompts: result.data })
      // 手上已经有的照样能用，下次打开再读。
      if (state.prompts.length === 0) set({ prompts: [], status: 'failed' })
      notify({ text: result.error.customerMessage })
    })
  }

  function previousOwnId(promptId: string): string | undefined {
    let previous: string | undefined
    for (const item of state.prompts) {
      if (item.promptId === promptId) break
      if (item.origin === 'mine' && item.favorite) previous = item.promptId
    }
    return previous
  }

  function putOwn(saved: CanvasPromptSummary, afterPromptId?: string): void {
    const prompts = state.prompts.filter((item) => item.promptId !== saved.promptId && (item.origin !== 'mine' || item.text !== saved.text))
    const index = prompts.findIndex((item) => item.promptId === afterPromptId) + 1
    prompts.splice(index, 0, saved)
    set({ ...state, prompts })
  }

  function keepOwn(prompt: CanvasPromptSummary, favorite: boolean, afterPromptId: string | undefined): Promise<void> {
    return enqueue(async () => {
      const current = api()
      if (!current) return
      const { title, text, category } = prompt
      // 重新收藏会换编号。旧编号即使刚被一次慢读取带回来，也不能证明已经存回去了。
      if (favorite && state.prompts.some((item) => item.origin === 'mine' && item.text === text && item.favorite && item.promptId !== prompt.promptId)) return
      const result = favorite
        ? await ask(() => current.savePrompt({ title, text, category, ...(afterPromptId ? { afterPromptId } : {}) }))
        : await ask(() => current.deletePrompt({ promptId: prompt.promptId }))
      if (current !== api()) return
      if (!result.ok) {
        replace(prompt.promptId, { ...prompt, favorite: !favorite })
        return notify({ text: result.error.customerMessage })
      }
      if (result.data) return putOwn(result.data, afterPromptId)
      if (!canUndo()) return
      // 重新打开提示词库会读掉空心占位。撤销用删除时的内容和位置，不能再靠旧编号找。
      let used = false
      notify({
        text: '已从我的收藏删除', actionLabel: '撤销',
        onAction() {
          if (used || !canUndo()) return
          used = true
          void keepOwn(prompt, true, afterPromptId)
        },
      })
    })
  }

  async function setFavorite(promptId: string, favorite: boolean): Promise<void> {
    const prompt = find(promptId)
    if (!prompt || prompt.favorite === favorite) return
    replace(promptId, { ...prompt, favorite })
    if (prompt.origin === 'mine') return keepOwn(prompt, favorite, previousOwnId(promptId))
    return enqueue(async () => {
      const current = api()
      if (!current) return
      const result = await ask(() => current.setPromptFavorite({ promptId, favorite }))
      if (result.ok || current !== api()) return
      const now = find(promptId)
      if (now) replace(promptId, { ...now, favorite: !favorite })
      notify({ text: result.error.customerMessage })
    })
  }

  return {
    load,
    setFavorite,
    /** 把画布上的一段文字存进来。 */
    async save(text: string): Promise<void> {
      if (text.length > maximumPrompt) return notify({ text: `这段文字太长，最多能收藏 ${maximumPrompt} 字。` })
      if (state.prompts.some((prompt) => prompt.origin === 'mine' && prompt.favorite && prompt.text === text)) return notify({ text: '这段文字已经在我的收藏里' })
      await enqueue(async () => {
        const current = api()
        if (!current) return
        const result = await ask(() => current.savePrompt({ title: namePrompt(text), text, category: ownCategory }))
        if (current !== api()) return
        if (!result.ok) return notify({ text: result.error.customerMessage })
        putOwn(result.data)
        notify({ text: '已存进我的收藏' })
      })
    },
  }
}
