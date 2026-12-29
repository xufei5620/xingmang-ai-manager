import type { ChatBridgeService, ChatToolColumnPreferences } from '../../../core/index'
import { createObservable } from '../observable'

/** 一个工具的那一栏收没收起、按什么排。每个工具各记各的。 */
export type ToolColumnView = ChatToolColumnPreferences

export type ToolColumnViews = ReturnType<typeof createToolColumnViews>

export const defaultColumnView: ToolColumnView = { collapsed: false, order: 'project' }

/** 只属于一个账号，换了人整份另建。 */
export function createToolColumnViews(chat: Pick<ChatBridgeService, 'getToolColumnPreferences' | 'updateToolColumnPreferences'>) {
  const store = createObservable<Readonly<Record<string, ToolColumnView>>>({})
  const asked = new Set<string>()
  /** 还没读回来时客户就改了的，读回来的不能盖掉它。 */
  const touched = new Map<string, Partial<ToolColumnView>>()

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /** 读过、正在读的不重来。没读成就照平常的样子，下次进来再读。 */
    async load(toolId: string): Promise<void> {
      if (asked.has(toolId)) return
      asked.add(toolId)
      const result = await chat.getToolColumnPreferences({ providerId: toolId }).catch(() => undefined)
      if (!result?.ok) {
        asked.delete(toolId)
        return
      }
      store.setState((current) => ({ ...current, [toolId]: { ...result.data, ...touched.get(toolId) } }))
    },

    /** 点了马上就变。没存下来只是下次打开不记得，不用为它打断客户。 */
    change(toolId: string, change: Partial<ToolColumnView>): void {
      touched.set(toolId, { ...touched.get(toolId), ...change })
      store.setState((current) => ({ ...current, [toolId]: { ...(current[toolId] ?? defaultColumnView), ...change } }))
      void chat.updateToolColumnPreferences({ providerId: toolId, ...change }).catch(() => undefined)
    },
  }
}
