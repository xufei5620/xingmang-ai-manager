import { describe, expect, it } from 'vitest'
import { prepareSend, type SendDraft } from './send-ledger'

const draft: SendDraft = { conversationId: 'c1', text: '合并订单', attachmentIds: ['a'], modelId: 'm', permissionId: 'ask' }

function counter() {
  let next = 0
  return () => `id-${next += 1}`
}

describe('the number each send carries', () => {
  it('stays the same while the same draft is sent again', () => {
    const createId = counter()
    const first = prepareSend(null, draft, createId)
    expect(prepareSend(first, { ...draft }, createId)).toBe(first)
  })

  it('survives being stored and read back', () => {
    const createId = counter()
    const first = prepareSend(null, draft, createId)
    expect(prepareSend(JSON.parse(JSON.stringify(first)), draft, createId).clientRequestId).toBe('id-1')
  })

  it('changes when anything that would be sent changes', () => {
    const createId = counter()
    const first = prepareSend(null, draft, createId)
    const changes: ReadonlyArray<Partial<SendDraft>> = [{ text: '别的' }, { attachmentIds: [] }, { modelId: 'n' }, { effortId: 'high' }, { permissionId: 'full-access' }, { fast: true }, { planMode: true }, { skillIds: ['s'] }, { conversationId: 'c2' }]
    const ids = changes.map((change) => prepareSend(first, { ...draft, ...change }, createId).clientRequestId)
    expect(new Set([first.clientRequestId, ...ids]).size).toBe(changes.length + 1)
  })

  it('starts over once the previous one was accepted and cleared', () => {
    const createId = counter()
    prepareSend(null, draft, createId)
    expect(prepareSend(null, draft, createId).clientRequestId).toBe('id-2')
  })
})
