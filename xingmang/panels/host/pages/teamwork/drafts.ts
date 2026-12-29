export interface TeamworkDraft {
  readonly text: string
  /** 没发成的那一句再发还用原来的编号，不会让主 AI 收到两遍。 */
  readonly requestId: string
}

export interface TeamworkDrafts {
  hasUnsent(): boolean
  read(conversationId: string): TeamworkDraft
  change(conversationId: string, text: string): void
  /** 发出去了。发的时候客户又改了的，留着改过的那一句。 */
  sent(conversationId: string, requestId: string): void
}

function createTeamworkDrafts(createId: () => string): TeamworkDrafts {
  const drafts = new Map<string, TeamworkDraft>()

  function read(conversationId: string): TeamworkDraft {
    const known = drafts.get(conversationId)
    if (known) return known
    const draft = { text: '', requestId: createId() }
    drafts.set(conversationId, draft)
    return draft
  }

  return {
    hasUnsent() {
      for (const draft of drafts.values()) if (draft.text.trim()) return true
      return false
    },
    read,
    change: (conversationId, text) => void drafts.set(conversationId, { text, requestId: createId() }),
    sent(conversationId, requestId) {
      if (read(conversationId).requestId === requestId) drafts.delete(conversationId)
    },
  }
}

// 接口在续登时会换，认人用的 accountScope 直到退出或换号才换。
const kept = new WeakMap<object, TeamworkDrafts>()

export function hasTeamworkDraft(accountScope: object): boolean {
  return kept.get(accountScope)?.hasUnsent() ?? false
}

export function teamworkDraftsOf(accountScope: object, createId = () => crypto.randomUUID() as string): TeamworkDrafts {
  const known = kept.get(accountScope)
  if (known) return known
  const drafts = createTeamworkDrafts(createId)
  kept.set(accountScope, drafts)
  return drafts
}
