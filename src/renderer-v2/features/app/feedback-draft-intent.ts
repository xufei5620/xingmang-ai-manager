let pendingDraft: string | null = null
const draftListeners = new Set<() => void>()

/**
 * Store a plain-Chinese problem summary generated from the Health check page so
 * switching to the Feedback page pre-fills the message draft without overwriting
 * existing user input.
 */
export function setFeedbackDraftIntent(draft: string): void {
  const normalized = draft.trim()
  if (!normalized) return
  pendingDraft = normalized
  for (const listener of draftListeners) listener()
}

export function takeFeedbackDraftIntent(): string | null {
  const draft = pendingDraft
  pendingDraft = null
  return draft
}

export function subscribeFeedbackDraftIntent(listener: () => void): () => void {
  draftListeners.add(listener)
  return () => {
    draftListeners.delete(listener)
  }
}
