import { useEffect, useMemo } from 'react'
import { createToolLists, type ToolLists, type ToolListsChat } from './tool-lists'

/** 登录以后就先读好，第一次点进去也不用等。没登录时是 null。 */
export function useToolLists(chat: ToolListsChat | undefined, owner: string | null, toolIds: ReadonlyArray<string>): ToolLists | null {
  const lists = useMemo(() => chat && owner !== null ? createToolLists(chat) : null, [chat, owner])
  useEffect(() => lists?.connect(), [lists])
  useEffect(() => {
    for (const id of toolIds) lists?.load(id)
  }, [lists, toolIds.join('\n')])
  return lists
}
