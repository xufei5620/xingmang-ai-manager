import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ChatBridgeService } from '../../../core/index'
import { createToolColumnViews, type ToolColumnViews } from './column-views'
import { createProjectFolders, type ProjectFolders } from './project-folders'
import { createToolLists, type ToolLists } from './tool-lists'

/** 各个工具那一栏要用的，只属于一个账号。 */
export interface ToolColumns {
  readonly lists: ToolLists
  readonly folders: ProjectFolders
  readonly views: ToolColumnViews
}

/** 登录以后就先读好，第一次点进去不用等，那一栏也不会先展开再收起来。没登录时是 null。 */
export function useToolColumns(chat: ChatBridgeService | undefined, owner: string | null, toolIds: ReadonlyArray<string>): ToolColumns | null {
  const columns = useMemo(() => chat && owner !== null ? { lists: createToolLists(chat), folders: createProjectFolders(chat), views: createToolColumnViews(chat) } : null, [chat, owner])
  useEffect(() => columns?.lists.connect(), [columns])
  useEffect(() => {
    for (const id of toolIds) {
      columns?.lists.load(id)
      void columns?.views.load(id)
    }
  }, [columns, toolIds.join('\n')])
  return columns
}

const nothingChecked: ReadonlyMap<string, boolean> = new Map()

function getNothingChecked() {
  return nothingChecked
}

function subscribeNothing() {
  return () => undefined
}

/** 查过的项目，现在的文件夹用不用得了。 */
export function useProjectFolderStates(columns: ToolColumns | null): ReadonlyMap<string, boolean> {
  const { subscribe, getState } = columns?.folders ?? { subscribe: subscribeNothing, getState: getNothingChecked }
  return useSyncExternalStore(subscribe, getState, getState)
}
