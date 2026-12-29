import type { MessageBoxOptions } from 'electron'
import { isManagedCliGroupName } from '../managed-cli-groups'
import type { ChooseDeepSeekGroup } from './service'

interface Parent {
  isVisible(): boolean
  isDestroyed(): boolean
  isFocused(): boolean
}

export function createDeepSeekGroupChoice<W extends Parent>(
  parent: () => W | null,
  show: (window: W, options: MessageBoxOptions) => Promise<{ response: number }>,
): ChooseDeepSeekGroup {
  // 一条回答只对应当前这一句。别让后台任务叠出几个同名窗口，或把回车当成同意扣费。
  let showing = false
  return async ({ groups, modelId, origin, signal }) => {
    const window = parent()
    if (showing || signal.aborted || !window || window.isDestroyed() || !window.isVisible() || !window.isFocused()) return null
    if (origin === 'remote' || groups.length < 2 || !groups.every(group => isManagedCliGroupName(group)
      && !/[\u0080-\u009f\u2028-\u202e\u2066-\u2069]/.test(group))) return null
    const model = modelId === 'deepseek-v4-pro' ? 'Pro'
      : modelId === 'deepseek-flash' || modelId === 'deepseek-v4-flash' ? 'Flash' : null
    if (!model) return null
    const source = { home: '对话', automation: '自动任务', group: '群聊', teamwork: '多 AI 分工' }[origin]
    const names = [...groups]
    const stop = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    let start = 0
    showing = true
    try {
      while (!stop.aborted && !window.isDestroyed() && window.isVisible() && parent() === window) {
        const page = names.slice(start, start + 2)
        const buttons = ['取消', ...page.map((_, index) => '选择 ' + (start + index + 1))]
        const back = start ? buttons.push('上一页') - 1 : -1
        const next = start + page.length < names.length ? buttons.push('下一页') - 1 : -1
        const { response } = await show(window, {
          type: 'question', title: '星芒 AI', message: source + ' · DeepSeek ' + model + ' 从哪个分组扣费？',
          detail: '这段旧对话没有记录付款分组。选好后会发送这次消息，之后沿用所选分组。取消就不发送。\n\n'
            + page.map((name, index) => (start + index + 1) + '. ' + name).join('\n'),
          buttons, cancelId: 0, defaultId: 0, noLink: true, signal: stop,
        })
        if (stop.aborted || window.isDestroyed() || !window.isVisible() || parent() !== window || response <= 0) return null
        if (response === next) start += 2
        else if (response === back) start -= 2
        else return page[response - 1] ?? null
      }
      return null
    } finally {
      showing = false
    }
  }
}
