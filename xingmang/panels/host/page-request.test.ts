import { expect, it, vi } from 'vitest'
import { createPageRequest, resolveMenuRequest } from './page-request'

it('checks settings drafts for the two settings destinations only', () => {
  const settingsOpen = (except?: 'settings') => except !== 'settings'
  expect(resolveMenuRequest('updates', true, settingsOpen)).toBe('guard')
  expect(resolveMenuRequest('settings', true, settingsOpen)).toBe('guard')
  expect(resolveMenuRequest('recharge', true, () => false)).toBe('ignore')
  expect(resolveMenuRequest('updates', false, settingsOpen)).toBe('open')
  expect(resolveMenuRequest('settings', false, settingsOpen)).toBe('ignore')
  expect(resolveMenuRequest('settings', false, () => false)).toBe('open')
})

it('does not start another question behind a dialog above settings', () => {
  for (const page of ['settings', 'updates'] as const) {
    expect(resolveMenuRequest(page, true, () => true)).toBe('ignore')
    expect(resolveMenuRequest(page, false, () => true)).toBe('ignore')
  }
})

it('hands the place over once, to a page that is open or opens later', () => {
  const request = createPageRequest<string>()
  request.ask('g1')
  const opened = vi.fn(() => request.take())
  expect(request.take()).toBe('g1')
  expect(request.take()).toBeNull()
  const stop = request.watch(opened)
  request.ask('g2')
  expect(opened).toHaveReturnedWith('g2')
  stop()
  request.ask('g3')
  expect(opened).toHaveBeenCalledTimes(1)
})
