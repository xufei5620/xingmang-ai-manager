import type { ChatBridgeService } from '../../../core/index'
import { createObservable } from '../observable'

/** 查过的项目，现在的文件夹用不用得了。没查过、没查出来的不在里面，不猜。 */
export type ProjectFolders = ReturnType<typeof createProjectFolders>

/**
 * 项目现在用着的文件夹还在不在，点开、要用到时才查一次。移动硬盘拔了又插上也会变，所以每次都重新查；
 * 查的结果只管显示，真要用时主程序另外核对。只属于一个账号，换了人整份另建。
 */
export function createProjectFolders(chat: Pick<ChatBridgeService, 'getProjectFolderStatus'>) {
  const store = createObservable<ReadonlyMap<string, boolean>>(new Map())
  const turns = new Map<string, number>()

  function begin(projectId: string): number {
    const turn = (turns.get(projectId) ?? 0) + 1
    turns.set(projectId, turn)
    return turn
  }

  function setAvailable(projectId: string, available: boolean) {
    store.setState((current) => current.get(projectId) === available ? current : new Map([...current, [projectId, available]]))
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    async check(projectId: string): Promise<void> {
      const turn = begin(projectId)
      const result = await chat.getProjectFolderStatus({ projectId }).catch(() => undefined)
      // 没问出来的照上一次的写，不能因为没回话就说它不可用。
      if (result?.ok && turns.get(projectId) === turn) setAvailable(projectId, result.data.available)
    },

    /** 刚重新选好的，主程序已经核对过了；正在路上的那一次问的还是旧文件夹。 */
    accept(projectId: string) {
      begin(projectId)
      setAvailable(projectId, true)
    },
  }
}
