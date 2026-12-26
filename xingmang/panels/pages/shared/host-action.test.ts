import { describe, expect, it, vi } from 'vitest'
import { createHostActionRunner, type HostActionResult } from './host-action'
import { joinName } from './text'

function deferred() {
  let resolve: (result: HostActionResult) => void = () => undefined
  const promise = new Promise<HostActionResult>((settle) => { resolve = settle })
  return { promise, resolve }
}

describe('createHostActionRunner', () => {
  it('marks a key busy only while its action runs', async () => {
    const busy = vi.fn()
    const runner = createHostActionRunner(busy)
    const action = deferred()
    const pending = runner.run('fix', () => action.promise, '修复失败')
    expect([...busy.mock.lastCall?.[0] ?? []]).toEqual(['fix'])
    action.resolve({ ok: true })
    await expect(pending).resolves.toEqual({ ok: true })
    expect([...busy.mock.lastCall?.[0] ?? []]).toEqual([])
  })

  it('does not run the same key twice at once but keeps different keys independent', async () => {
    const runner = createHostActionRunner(() => undefined)
    const action = deferred()
    const first = runner.run('export', () => action.promise, '导出失败')
    const again = vi.fn(() => ({ ok: true }) as const)
    await expect(runner.run('export', again, '导出失败')).resolves.toBeUndefined()
    expect(again).not.toHaveBeenCalled()
    await expect(runner.run('copy', again, '复制失败')).resolves.toEqual({ ok: true })
    action.resolve({ ok: true })
    await first
  })

  it('drops a result that arrives after a reset and lets the key run again', async () => {
    const busy = vi.fn()
    const runner = createHostActionRunner(busy)
    const old = deferred()
    const late = runner.run('fix', () => old.promise, '修复失败')
    runner.reset()
    const next = deferred()
    const current = runner.run('fix', () => next.promise, '修复失败')
    const calls = busy.mock.calls.length
    old.resolve({ ok: false, message: '旧账号的结果' })
    await expect(late).resolves.toBeUndefined()
    expect(busy.mock.calls.length).toBe(calls)
    next.resolve({ ok: true })
    await expect(current).resolves.toEqual({ ok: true })
  })

  it('uses the page wording when the host gives none and never shows a thrown error', async () => {
    const runner = createHostActionRunner(() => undefined)
    await expect(runner.run('a', () => ({ ok: false }), '保存失败，请重试')).resolves.toEqual({ ok: false, message: '保存失败，请重试' })
    await expect(runner.run('a', () => ({ ok: false, message: '磁盘空间不足' }), '保存失败，请重试')).resolves.toEqual({ ok: false, message: '磁盘空间不足' })
    await expect(runner.run('a', () => { throw new Error('ENOENT C:\\secret') }, '保存失败，请重试')).resolves.toEqual({ ok: false, message: '保存失败，请重试' })
    await expect(runner.run('a', () => Promise.reject(new Error('EACCES')), '保存失败，请重试')).resolves.toEqual({ ok: false, message: '保存失败，请重试' })
  })

  it('stays silent when the customer cancels in a system window', async () => {
    const runner = createHostActionRunner(() => undefined)
    await expect(runner.run('export', () => ({ ok: false, canceled: true }), '导出失败')).resolves.toBeUndefined()
  })
})

describe('joinName', () => {
  it('puts a space only between Chinese and a latin name', () => {
    expect(joinName('正在检测', 'Git')).toBe('正在检测 Git')
    expect(joinName('正在检测', '域名解析')).toBe('正在检测域名解析')
  })
})
