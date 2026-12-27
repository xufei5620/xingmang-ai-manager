import { expect, it, vi } from 'vitest'
import { requestGroup, takeRequestedGroup, watchRequestedGroup } from './requested-group'

it('hands the group over once, to a page that is open or opens later', () => {
  requestGroup('g1')
  const opened = vi.fn(() => takeRequestedGroup())
  expect(takeRequestedGroup()).toBe('g1')
  expect(takeRequestedGroup()).toBeNull()
  const stop = watchRequestedGroup(opened)
  requestGroup('g2')
  expect(opened).toHaveReturnedWith('g2')
  stop()
  requestGroup('g3')
  expect(opened).toHaveBeenCalledTimes(1)
})
