import type { ChatCatalogEntry } from './state'

// 模型菜单里谷歌的出图模型写谷歌官方的 Nano Banana 系列名，不写型号原名（yoyo 2026-12-10）。对照抄自 Gemini API 文档
// 「Nano Banana image generation」页 Model selection 一节和 AI Studio 的 Nano Banana 3 型号页（2026-12-10 核过：
// Nano Banana 3 是 12-08 新出的）。nano-banana-* 是中转站常见的别名，指的是同一个模型。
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

// 同一个 Nano Banana 账号里列了好几个型号（正式版、-preview、中转别名）时菜单只留一行：先留谷歌现在的正式型号，
// 其次 -preview，最后别名。
function nanoBananaRank(model: string): number {
  return /^gemini-/i.test(model) ? /-preview$/i.test(model) ? 1 : 0 : 2
}

/**
 * 菜单里一个名字只列一行。同一个型号几个分组都有，buildChatCatalog 已经并成一行了；这里管的是不同型号换成同一个名字
 * （gemini-3-pro-image 和 gemini-3-pro-image-preview 都叫 Nano Banana Pro）。这段对话正在用其中一个就留它，
 * 打勾的那行跟按钮上写的对得上；不然按 nanoBananaRank 挑。位置照这个名字第一次出现的地方。
 */
export function uniqueChatModelEntries(entries: readonly ChatCatalogEntry[], current: string): ChatCatalogEntry[] {
  const kept = new Map<string, ChatCatalogEntry>()
  for (const entry of entries) {
    const name = chatModelDisplayName(entry.model)
    const held = kept.get(name)
    if (!held) { kept.set(name, entry); continue }
    if (held.model === current) continue
    if (entry.model === current || nanoBananaRank(entry.model) < nanoBananaRank(held.model)) kept.set(name, entry)
  }
  return [...kept.values()]
}
