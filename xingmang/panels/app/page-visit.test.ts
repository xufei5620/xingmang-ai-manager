import { describe, expect, it } from 'vitest'
import { firstVisit, goToPage, markPageFailed } from './page-visit'

describe('page visits', () => {
  it('stays put when the customer clicks the page that is already open', () => {
    const home = firstVisit('home')
    expect(goToPage(home, 'home')).toBe(home)
  })

  it('starts the page over when the customer clicks it again after it failed', () => {
    const failed = markPageFailed(firstVisit('home'), 0)
    expect(failed.failed).toBe(true)
    expect(goToPage(failed, 'home')).toEqual({ pageId: 'home', visit: 1, failed: false })
  })

  it('leaves the failure behind on the way to another page and back', () => {
    const other = goToPage(markPageFailed(firstVisit('home'), 0), 'history')
    expect(other).toEqual({ pageId: 'history', visit: 1, failed: false })
    expect(goToPage(other, 'home').failed).toBe(false)
  })

  it('does not blame the page on screen for an error from the one before it', () => {
    const second = goToPage(firstVisit('home'), 'history')
    expect(markPageFailed(second, 0)).toBe(second)
  })
})
