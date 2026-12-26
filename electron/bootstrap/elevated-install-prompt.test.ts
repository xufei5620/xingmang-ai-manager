import { describe, expect, it, vi } from 'vitest'
import { buildElevatedInstallPrompt } from './elevated-install-prompt'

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
    const ask = vi.fn(async () => 1)
    const prompt = buildElevatedInstallPrompt({ platform: 'win32', windowsExecutionMode: 'trusted-only', ask })!
    expect(await prompt()).toBe(true)
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['取消', '继续安装'], defaultId: 0, cancelId: 0 }))
    ask.mockResolvedValueOnce(0)
    expect(await prompt()).toBe(false)
  })
})
