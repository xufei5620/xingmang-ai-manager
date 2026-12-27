import { randomUUID } from 'node:crypto'
import { networkFailureMessages } from '../network-failure'
import type { ChatDomainEvent, ChatErrorCode } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiDomainError, UiResult } from '../ui-bridge/core/common'
import { NativeChatIndexError } from './service-index-codec'
import { mapErrorToNativeChatError, toChatUiError } from './types'

export type ChatResult<T> = UiResult<T, ChatErrorCode>
export type ChatFailure = UiDomainError<ChatErrorCode>

export function failure(code: ChatErrorCode, message?: string): ChatFailure {
  const error = toChatUiError(mapErrorToNativeChatError({ code }))
  return message ? { ...error, customerMessage: message } : error
}

/** Only for a message that has provably not been handed to a tool, or a conversation that could not be opened for one. */
export function describeUnsent(error: ChatFailure): ChatFailure {
  return error.customerMessage === networkFailureMessages.offline
    ? { ...error, customerMessage: '网络断了，没有发出去。连上网后再试。' } : error
}

export class ServiceFault extends Error {
  constructor(readonly detail: ChatFailure) {
    super(detail.code)
  }
}

export function reject(code: ChatErrorCode, message?: string): never {
  throw new ServiceFault(failure(code, message))
}

export function take<T>(result: ChatResult<T>): T {
  if (!result.ok) throw new ServiceFault(result.error)
  return result.data
}

export function sameOwner(a: UiAccountLease | null, b: UiAccountLease | null): boolean {
  return !!a && a.siteId === b?.siteId && a.userId === b.userId
}

export function validId(input: unknown): input is string {
  return typeof input === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(input) && !input.includes('..')
}

export function checkFields(value: unknown, allow: readonly string[]): void {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allow.includes(key)
        || !('value' in (Object.getOwnPropertyDescriptor(value, key) ?? {})))) reject('INVALID_INPUT')
}

export function createChatScope(currentLease: () => UiAccountLease | null, clock?: () => string) {
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  let paused = false
  let closed = false
  let owner = readOwner()

  function readOwner(): UiAccountLease | null {
    try {
      const lease = currentLease()
      if (!lease || (lease.siteId !== 'xm' && lease.siteId !== 'api') ||
        !Number.isSafeInteger(lease.userId) || lease.userId < 1 ||
        !Number.isSafeInteger(lease.sessionRevision) || lease.sessionRevision < 0) return null
      return Object.freeze({ siteId: lease.siteId, userId: lease.userId, sessionRevision: lease.sessionRevision })
    } catch {
      return null
    }
  }

  // A fresh identity on every settle also invalidates in-flight reads when a
  // failed login returns to the original account with the same revision.
  function isCurrent(lease: UiAccountLease): boolean {
    if (closed || paused || owner !== lease) return false
    const live = readOwner()
    return sameOwner(lease, live) && lease.sessionRevision === live?.sessionRevision
  }
  function getLease(): UiAccountLease | null {
    return owner && isCurrent(owner) ? owner : null
  }
  function check(lease: UiAccountLease): void {
    if (!isCurrent(lease)) reject('ACCOUNT_SWITCHED')
  }
  function emit(event: ChatDomainEvent): void {
    if (closed || paused) return
    const snapshot = owner
    for (const listener of [...listeners]) {
      if (paused || closed || owner !== snapshot) break
      if (event.type !== 'account-scope-reset' && (!snapshot || snapshot.sessionRevision !== event.sessionRevision || !isCurrent(snapshot))) break
      try { listener(structuredClone(event)) } catch { /* One renderer cannot stop a turn or another subscriber. */ }
    }
  }
  async function scoped<T>(work: (lease: UiAccountLease) => Promise<T>): Promise<ChatResult<T>> {
    const lease = getLease()
    if (!lease) return { ok: false, error: failure(paused || owner ? 'ACCOUNT_SWITCHED' : 'UNAUTHENTICATED') }
    try {
      const data = await work(lease)
      check(lease)
      return { ok: true, data: structuredClone(data) }
    } catch (error) {
      if (!isCurrent(lease)) return { ok: false, error: failure('ACCOUNT_SWITCHED') }
      if (error instanceof ServiceFault) return { ok: false, error: error.detail }
      if (error instanceof NativeChatIndexError) {
        return { ok: false, error: error.code === 'invalid' ? failure('CONVERSATION_RECORDS_UNREADABLE') : failure('BACKEND_GUARD_BLOCKED', error.message) }
      }
      return { ok: false, error: failure('BACKEND_GUARD_BLOCKED') }
    }
  }
  return {
    getLease, isCurrent, check, scoped, emit,
    /** Whose conversations are still here, also after their login has run out. Null once everything is closed. */
    getOwner: () => owner,
    now: clock ?? (() => new Date().toISOString()),
    nextId: (): string => randomUUID(),
    subscribe(listener: (event: ChatDomainEvent) => void) {
      if (!closed) listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    pause() { paused = true },
    settle(reset: (next: UiAccountLease | null, same: boolean) => void) {
      if (closed) return
      const next = readOwner()
      const revision = next?.sessionRevision ?? (owner?.sessionRevision ?? 0) + 1
      reset(next, sameOwner(owner, next))
      owner = next
      paused = false
      emit({ type: 'account-scope-reset', lease: next, sessionRevision: revision })
    },
    close() { closed = true; owner = null; listeners.clear() },
  }
}

export type ChatScope = ReturnType<typeof createChatScope>
