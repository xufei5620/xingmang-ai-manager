import type { ChatCatalogEntry } from './state'

// 模型菜单里谷歌的出图模型写谷歌官方的 Nano Banana 系列名，不写型号原名（yoyo 2026-12-10）。对照抄自 Gemini API 文档
// 「Nano Banana image generation」页 Model selection 一节和 AI Studio 的 Nano Banana 3 型号页（2026-12-10 核过：
// Nano Banana 3 是 12-08 新出的）。nano-banana-* 是站上「图片模型」分组用的名字，指的是同一个模型。
// 只认下面这几个名字（官方型号可以带 -preview），别的照原名显示：带画质、日期后缀的变体猜错了比不改更糟。
const nanoBananaNames: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:gemini-)?nano-banana-3$/i, 'Nano Banana 3'],
  [/^(?:gemini-)?nano-banana-2\.1$/i, 'Nano Banana 2.1'],
  [/^(?:gemini-3\.1-flash-lite-image(?:-preview)?|nano-banana-2-lite)$/i, 'Nano Banana 2 Lite'],
  [/^(?:gemini-3\.1-flash-image(?:-preview)?|nano-banana-2)$/i, 'Nano Banana 2'],
  [/^(?:gemini-3-pro-image(?:-preview)?|nano-banana-pro)$/i, 'Nano Banana Pro'],
  [/^(?:gemini-2\.5-flash-image(?:-preview)?|nano-banana)$/i, 'Nano Banana'],
]

/** 菜单、按钮上给客户看的模型名：谷歌出图模型换成 Nano Banana 系列名，别的照原名。 */
export function chatModelDisplayName(model: string): string {
  return nanoBananaNames.find(([pattern]) => pattern.test(model))?.[1] ?? model
}

// 同一个名字底下有好几个型号时先留哪个：站上「图片模型」分组配的是 nano-banana-* 这种名字（yoyo 2026-12-10：用这个分组时
// 发 nano-banana-pro，不发 gemini-3-pro-image），其次谷歌现在的正式型号，最后 -preview。
function nanoBananaRank(model: string): number {
  return /^nano-banana/i.test(model) ? 0 : /-preview$/i.test(model) ? 2 : 1
}

/**
 * 跟 entry 同一个名字的型号里该用哪一个（gemini-3-pro-image、gemini-3-pro-image-preview、nano-banana-pro 都叫
 * Nano Banana Pro）：图片分组里有的优先（yoyo 2026-12-10：图片分组有的不要用别的分组，正在用别的分组的对话也换过来），
 * 再按 nanoBananaRank，最后照菜单里的先后。没换名字的型号没有同名的，交回它自己。
 */
export function preferredChatModelEntry(catalog: readonly ChatCatalogEntry[], entry: ChatCatalogEntry, inImageGroup: (group: string) => boolean): ChatCatalogEntry {
  const name = chatModelDisplayName(entry.model)
  if (name === entry.model) return entry
  const score = (item: ChatCatalogEntry) => (item.groups.some(inImageGroup) ? 0 : 10) + nanoBananaRank(item.model)
  const same = catalog.filter((item) => chatModelDisplayName(item.model) === name)
  return same.length ? same.reduce((best, item) => score(item) < score(best) ? item : best) : entry
}

function nanoBananaOrder(model: string): number {
  return nanoBananaNames.findIndex(([pattern]) => pattern.test(model))
}

/**
 * 菜单里一个名字只列一行。同一个型号几个分组都有，buildChatCatalog 已经并成一行了；这里管的是不同型号换成同一个名字：
 * 留 preferredChatModelEntry 挑的那个。Nano Banana 那几行照上面那张表排（新的在前，跟谷歌文档一样），占着它们原来那几格；
 * 不然先后跟着站上分组的先后走，看着是乱的。别的照原来的先后。
 */
export function uniqueChatModelEntries(entries: readonly ChatCatalogEntry[], inImageGroup: (group: string) => boolean): ChatCatalogEntry[] {
  const kept = new Map<string, ChatCatalogEntry>()
  for (const entry of entries) {
    const name = chatModelDisplayName(entry.model)
    if (!kept.has(name)) kept.set(name, preferredChatModelEntry(entries, entry, inImageGroup))
  }
  const list = [...kept.values()]
  const slots = list.flatMap((entry, index) => nanoBananaOrder(entry.model) >= 0 ? [index] : [])
  const ordered = slots.map((index) => list[index]).sort((a, b) => nanoBananaOrder(a.model) - nanoBananaOrder(b.model))
  slots.forEach((slot, index) => { list[slot] = ordered[index] })
  return list
}
