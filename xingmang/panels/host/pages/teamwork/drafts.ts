export interface TeamworkDraft {
  readonly text: string
  /** 没发成的那一句再发还用原来的编号，不会让主 AI 收到两遍。 */
  readonly requestId: string
}

export interface TeamworkDrafts {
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
    read,
    change: (conversationId, text) => void drafts.set(conversationId, { text, requestId: createId() }),
    sent(conversationId, requestId) {
      if (read(conversationId).requestId === requestId) drafts.delete(conversationId)
    },
  }
}

// 跟着这一次登录的那份接口走：换了人就是另一份，看不到上一个人没发出去的字。
const kept = new WeakMap<object, TeamworkDrafts>()

export function teamworkDraftsOf(session: object, createId = () => crypto.randomUUID() as string): TeamworkDrafts {
  const known = kept.get(session)
  if (known) return known
  const drafts = createTeamworkDrafts(createId)
  kept.set(session, drafts)
  return drafts
}
