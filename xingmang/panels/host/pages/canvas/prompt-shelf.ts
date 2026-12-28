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
  changed(state: PromptShelfState): void
  notify(message: ToastMessage): void
}

/** 提示词和收藏。点爱心先在画面上变，没存上再变回来，说明原因。 */
export function createPromptShelf({ api, changed, notify }: PromptShelfOptions) {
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

  function keepOwn(prompt: CanvasPromptSummary, favorite: boolean): Promise<void> {
    return enqueue(async () => {
      const current = api()
      const now = find(prompt.promptId)
      if (!current || !now) return
      const result = favorite
        ? await ask(() => current.savePrompt({ title: prompt.title, text: prompt.text, category: prompt.category }))
        : await ask(() => current.deletePrompt({ promptId: prompt.promptId }))
      if (current !== api()) return
      if (!result.ok) {
        replace(prompt.promptId, { ...now, favorite: !favorite })
        return notify({ text: result.error.customerMessage })
      }
      // 重新存回去的换了编号。
      if (favorite && result.data) replace(prompt.promptId, result.data)
      if (!favorite) notify({ text: '已从我的收藏删除', actionLabel: '撤销', onAction: () => void setFavorite(prompt.promptId, true) })
    })
  }

  async function setFavorite(promptId: string, favorite: boolean): Promise<void> {
    const prompt = find(promptId)
    if (!prompt || prompt.favorite === favorite) return
    // 爱心立即变，写盘却排在读盘后面。此前排队或还没读完的列表都不能再盖回来。
    reads += 1
    replace(promptId, { ...prompt, favorite })
    if (prompt.origin === 'mine') return keepOwn(prompt, favorite)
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
        const saved = result.data
        set({ ...state, prompts: [saved, ...state.prompts.filter(({ promptId, origin, text: known }) => promptId !== saved.promptId && (origin !== 'mine' || known !== saved.text))] })
        notify({ text: '已存进我的收藏' })
      })
    },
  }
}
