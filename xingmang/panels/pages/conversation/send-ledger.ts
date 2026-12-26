/**
 * 每次发送的编号，防的是同一句话发出去两遍、扣两次钱。
 * 编号跟着草稿走：没收到“已接受”之前再点发送还用同一个；内容或选项改了，或者已经接受过，才换新的。
 * 只有普通字段，可以跟草稿一起存盘，界面重新加载以后照样认得。
 */
export interface SendLedger {
  clientRequestId: string
  fingerprint: string
}

export interface SendDraft {
  conversationId: string
  text: string
  attachmentIds: ReadonlyArray<string>
  skillIds?: ReadonlyArray<string>
  modelId?: string
  effortId?: string
  permissionId?: string
  fast?: boolean
  extraEffort?: boolean
  planMode?: boolean
}

export function fingerprintDraft(draft: SendDraft): string {
  return JSON.stringify([
    draft.conversationId, draft.text, draft.attachmentIds, draft.skillIds ?? [], draft.modelId ?? null, draft.effortId ?? null,
    draft.permissionId ?? null, Boolean(draft.fast), Boolean(draft.extraEffort), Boolean(draft.planMode),
  ])
}

/** 点发送时用。拿回来的这一份要先存好，再真的发出去。收到“已接受”以后把它清掉。 */
export function prepareSend(previous: SendLedger | null, draft: SendDraft, createId: () => string): SendLedger {
  const fingerprint = fingerprintDraft(draft)
  return previous?.fingerprint === fingerprint ? previous : { clientRequestId: createId(), fingerprint }
}
