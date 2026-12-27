import { describe, expect, it, vi } from 'vitest'
import { askUntilAccepted, buildElevatedInstallPrompt, resolveSharedElevatedInstallPrompt } from './elevated-install-prompt'

describe('askUntilAccepted', () => {
  it('shares one open question, asks again after a refusal, and never again after a yes', async () => {
    const answers = [false, true]
    const ask = vi.fn(async () => answers.shift() ?? false)
    const confirm = askUntilAccepted(ask)
    expect(await Promise.all([confirm(), confirm()])).toEqual([false, false])
    expect(ask).toHaveBeenCalledTimes(1)
    expect([await confirm(), await confirm(), await confirm()]).toEqual([true, true, true])
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

describe('elevated install prompt', () => {
  it.each([
    ['win32', 'same-user'],
    ['win32', undefined],
    ['darwin', 'trusted-only'],
    ['linux', 'trusted-only'],
  ] as const)('has nothing to ask on %s in %s mode', (platform, windowsExecutionMode) => {
    expect(buildElevatedInstallPrompt({ platform, windowsExecutionMode, ask: vi.fn() })).toBeUndefined()
  })

  it('installs only after the customer chose to continue, and treats closing the prompt as a refusal', async () => {
    const ask = vi.fn(async () => 1).mockResolvedValueOnce(0)
    const prompt = buildElevatedInstallPrompt({ platform: 'win32', windowsExecutionMode: 'trusted-only', ask })!
    expect(await prompt()).toBe(false)
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['取消', '继续安装'], defaultId: 0, cancelId: 0 }))
    expect(await prompt()).toBe(true)
  })

  it('does not ask on a second page once the customer agreed on the first', async () => {
    const owner = {}
    const firstAsk = vi.fn(async () => 1)
    const secondAsk = vi.fn(async () => 0)
    const options = { platform: 'win32', windowsExecutionMode: 'trusted-only' } as const
    const first = resolveSharedElevatedInstallPrompt(owner, { ...options, ask: firstAsk })!
    const second = resolveSharedElevatedInstallPrompt(owner, { ...options, ask: secondAsk })!
    expect(await first()).toBe(true)
    expect(await second()).toBe(true)
    expect(firstAsk).toHaveBeenCalledTimes(1)
    expect(secondAsk).not.toHaveBeenCalled()
    expect(await resolveSharedElevatedInstallPrompt({}, { ...options, ask: secondAsk })!()).toBe(false)
  })
})
