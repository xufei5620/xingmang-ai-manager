import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchDownloadGuard, guardedWorkbenchFetch } from './workbench-download'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const url = 'https://example.invalid/file'

describe('workbench download guard', () => {
  it('leaves a classic fetch untouched', () => {
    const fetcher = vi.fn<typeof fetch>()
    expect(guardedWorkbenchFetch(fetcher, new AbortController().signal)).toBe(fetcher)
  })

  it('rechecks before every request and catches a change while waiting', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null))
    let allowed = true
    const check = vi.fn(async () => {})
    const send = guardedWorkbenchFetch(fetcher, new AbortController().signal, check, () => {
      if (!allowed) throw new Error('revoked')
    })
    await send(url)
    check.mockImplementationOnce(async () => { allowed = false })
    await expect(send(url)).rejects.toThrow('revoked')
    expect(check).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not wait for a stalled check after leaving the account', async () => {
    const owner = new AbortController()
    const fetcher = vi.fn<typeof fetch>()
    const started = deferred<void>()
    const pending = deferred<void>()
    const send = guardedWorkbenchFetch(fetcher, owner.signal, () => {
      started.resolve()
      return pending.promise
    })
    const request = send(url)
    await started.promise
    owner.abort(new Error('expired'))
    await expect(request).rejects.toThrow('expired')
    pending.resolve()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(['owner', 'timeout', 'input'] as const)('stops a pending transport on %s cancellation', async source => {
    const owner = new AbortController()
    const timeout = new AbortController()
    const started = deferred<AbortSignal>()
    const response = deferred<Response>()
    const send = guardedWorkbenchFetch(async (_input, init) => {
      started.resolve(init!.signal!)
      return response.promise
    }, owner.signal, () => {})
    const request = source === 'input' ? send(new Request(url, { signal: timeout.signal })) : send(url, { signal: timeout.signal })
    const signal = await started.promise
    const reason = new Error(source)
    const cancel = source === 'owner' ? owner : timeout
    cancel.abort(reason)
    await expect(request).rejects.toBe(reason)
    expect(signal.reason).toBe(reason)
    const discarded = deferred<void>()
    response.resolve(new Response(new ReadableStream({ cancel: () => discarded.resolve() })))
    await discarded.promise
  })

  it.each(['current', 'account'] as const)('keeps the first %s refusal across retries and simultaneous downloads', async kind => {
    const parent = new AbortController()
    let revoked = false
    const reason = new Error(kind)
    const check = vi.fn(async () => { if (revoked && kind === 'account') throw reason })
    const guard = createWorkbenchDownloadGuard(parent.signal, check, () => {
      if (revoked && kind === 'current') throw reason
    })
    const started = deferred<void>()
    const send = guardedWorkbenchFetch(async () => {
      started.resolve()
      return new Promise<Response>(() => {})
    }, guard.signal, guard.beforeDownload, guard.assertCurrent)
    const first = send(url)
    await started.promise
    revoked = true
    await expect(guard.beforeDownload()).rejects.toBe(reason)
    await expect(first).rejects.toBe(reason)
    parent.abort()
    expect(guard.signal.reason).toBe(reason)
    await expect(guard.beforeDownload()).rejects.toBe(reason)
    expect(check).toHaveBeenCalledTimes(kind === 'current' ? 1 : 2)
  })
})
