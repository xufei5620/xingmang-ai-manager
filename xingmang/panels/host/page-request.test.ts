import { expect, it, vi } from 'vitest'
import { createPageRequest } from './page-request'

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
