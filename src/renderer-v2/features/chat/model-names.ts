import { imageModelAliasOrder, imageModelAliasRank, imageModelDisplayName } from '../../../../electron/ai-image-model-catalog'
import type { ChatCatalogEntry } from './state'

/** 菜单、按钮上给客户看的模型名：谷歌出图模型换成 Nano Banana 系列名，别的照原名。 */
export function chatModelDisplayName(model: string): string {
  return imageModelDisplayName(model)
}

/**
 * 跟 entry 同一个名字的型号里该用哪一个（gemini-3-pro-image、gemini-3-pro-image-preview、nano-banana-pro 都叫
 * Nano Banana Pro）：图片分组里有的优先（yoyo 2026-12-10：图片分组有的不要用别的分组，正在用别的分组的对话也换过来），
 * 再按 imageModelAliasRank，最后照菜单里的先后。没换名字的型号没有同名的，交回它自己。
 */
export function preferredChatModelEntry(catalog: readonly ChatCatalogEntry[], entry: ChatCatalogEntry, inImageGroup: (group: string) => boolean): ChatCatalogEntry {
  const name = chatModelDisplayName(entry.model)
  if (name === entry.model) return entry
  const score = (item: ChatCatalogEntry) => (item.groups.some(inImageGroup) ? 0 : 10) + imageModelAliasRank(item.model)
  const same = catalog.filter((item) => chatModelDisplayName(item.model) === name)
  return same.length ? same.reduce((best, item) => score(item) < score(best) ? item : best) : entry
}

/**
 * 菜单里一个名字只列一行。同一个型号几个分组都有，buildChatCatalog 已经并成一行了；这里管的是不同型号换成同一个名字：
 * 留 preferredChatModelEntry 挑的那个。Nano Banana 那几行照统一别名表排（新的在前，跟谷歌文档一样），占着它们原来那几格；
 * 不然先后跟着站上分组的先后走，看着是乱的。别的照原来的先后。
 */
export function uniqueChatModelEntries(entries: readonly ChatCatalogEntry[], inImageGroup: (group: string) => boolean): ChatCatalogEntry[] {
  const kept = new Map<string, ChatCatalogEntry>()
  for (const entry of entries) {
    const name = chatModelDisplayName(entry.model)
    if (!kept.has(name)) kept.set(name, preferredChatModelEntry(entries, entry, inImageGroup))
  }
  const list = [...kept.values()]
  const slots = list.flatMap((entry, index) => imageModelAliasOrder(entry.model) >= 0 ? [index] : [])
  const ordered = slots.map((index) => list[index]).sort((a, b) => imageModelAliasOrder(a.model) - imageModelAliasOrder(b.model))
  slots.forEach((slot, index) => { list[slot] = ordered[index] })
  return list
}
