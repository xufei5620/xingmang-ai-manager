import type { UiResult } from '../../core/common'
import type { RequestDraft } from '../pages/bots/types'
import type { UiDomainApis } from './bridge'

// 页面卸载后还要认得最后一笔，续期不换 scope，换人则彻底隔开。
const pendingRequests = new WeakMap<object, NonNullable<RequestDraft['pending']> & { inEditor: boolean }>()

export function pendingBotSave(scope: object) {
  const pending = pendingRequests.get(scope)
  if (!pending) return undefined
  return { label: pending.text === '' ? '清空 Bot 描述的操作' : 'Bot 的描述', done: pending.done, inEditor: pending.inEditor }
}

async function draftReply<T>(call: () => Promise<UiResult<T>>): Promise<UiResult<T>> {
  try {
    return await call()
  } catch {
    return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '请稍后重试。', retryable: true } }
  }
}

export function createRequestDraft(scope: object, service: () => UiDomainApis['bots']): RequestDraft {
  function handled(done: Promise<UiResult<null>>): void {
    if (pendingRequests.get(scope)?.done === done) pendingRequests.delete(scope)
  }
  return {
    read: () => draftReply(() => service().getRequestDraft()),
    save(text) {
      const done = draftReply(() => service().saveRequestDraft({ text }))
      pendingRequests.set(scope, { text, done, inEditor: false })
      void done.then((reply) => { if (reply.ok) handled(done) })
      return done
    },
    get pending() { return pendingRequests.get(scope) },
    handled,
    showFailure(done) {
      const pending = pendingRequests.get(scope)
      if (pending?.done === done) pending.inEditor = true
      return () => handled(done)
    },
  }
}
