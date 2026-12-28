import { describe, expect, it } from 'vitest'
import { firstVisit, goToPage, markPageFailed } from './page-visit'

describe('page visits', () => {
  it('keeps a partially answered question mounted when the same conversation is selected again', () => {
    const current = firstVisit('conversation:original')
    expect(goToPage(current, 'conversation:original')).toBe(current)
  })

  it('reopens the requested conversation even when that visit continued in a copy', () => {
    const original = firstVisit<string>('conversation:original')
    const copy = goToPage(original, 'conversation:copy')
    expect(copy.visit).toBe(original.visit + 1)
    expect(goToPage(copy, 'conversation:copy')).toBe(copy)
    expect(goToPage(copy, 'conversation:original')).toEqual({ ...original, visit: copy.visit + 1 })
    expect(goToPage(markPageFailed(copy, copy.visit), copy.pageId)).toEqual({ ...copy, visit: copy.visit + 1 })
    const team = firstVisit('teamwork:original')
    expect(goToPage(team, 'teamwork:original')).toBe(team)
  })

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
