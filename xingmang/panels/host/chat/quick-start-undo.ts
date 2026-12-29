export interface QuickStartChange {
  readonly prompt: string
  readonly draft?: string
}

export function buildQuickStart(text: string, prompt: string, previous?: QuickStartChange): QuickStartChange {
  // 连着换卡片，已有的撤销仍指向客户写的字，不能让上一张卡片顶掉它。
  const draft = text === previous?.prompt ? previous.draft : text
  return draft?.trim() && draft !== prompt ? { prompt, draft } : { prompt }
}
