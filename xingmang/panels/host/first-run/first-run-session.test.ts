import { describe, expect, it, vi } from 'vitest'
import type { FirstRunDomainEvent, FirstRunSnapshot } from '../../../core/first-run-contract'
import { watchFirstRun } from './first-run-session'

const snapshot = { sessionRevision: 1, installState: { phase: 'checking' }, pendingSend: { phase: 'none' } } as unknown as FirstRunSnapshot
const ready = { type: 'install-state-changed', sessionRevision: 1, installState: { phase: 'ready' } } as unknown as FirstRunDomainEvent

function createDomain() {
  const listeners = new Set<(event: FirstRunDomainEvent) => void>()
  const answers: Array<(value: unknown) => void> = []
  return {
    listeners,
    answers,
    emit(event: FirstRunDomainEvent) { for (const listener of listeners) listener(event) },
    firstRun: {
      getState: vi.fn(() => new Promise<never>((resolve) => { answers.push(resolve as (value: unknown) => void) })),
      subscribe(listener: (event: FirstRunDomainEvent) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  }
}

describe('first run state on the page', () => {
  it('does not lose an event that arrived while the state was being read', async () => {
    const domain = createDomain()
    const onChange = vi.fn()
    watchFirstRun(domain.firstRun, onChange)
    domain.emit(ready)
    domain.answers[0]({ ok: true, data: snapshot })
    await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ installState: { phase: 'ready' } })))
  })

  it('drops everything and reads again on an account change, and stops once the page is gone', async () => {
    const domain = createDomain()
    const onChange = vi.fn()
    const stop = watchFirstRun(domain.firstRun, onChange)
    domain.answers[0]({ ok: true, data: snapshot })
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    domain.emit({ type: 'account-scope-reset', sessionRevision: 1, lease: null })
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(domain.firstRun.getState).toHaveBeenCalledTimes(2)
    stop()
    domain.emit(ready)
    expect(domain.firstRun.getState).toHaveBeenCalledTimes(2)
    expect(domain.listeners.size).toBe(0)
  })

  it('reads again when the first read failed and the main process has news', async () => {
    const domain = createDomain()
    const onChange = vi.fn()
    watchFirstRun(domain.firstRun, onChange)
    domain.answers[0]({ ok: false, error: { code: 'SERVER_ERROR', customerMessage: '', retryable: true } })
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(null))
    domain.emit(ready)
    expect(domain.firstRun.getState).toHaveBeenCalledTimes(2)
  })
})
