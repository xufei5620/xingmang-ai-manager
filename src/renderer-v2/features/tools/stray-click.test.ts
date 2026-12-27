import { describe, expect, it } from 'vitest'
import { isStrayClick, strayClickWindowMs, type ClickSpot } from './stray-click'

const install: ClickSpot = { x: 100, y: 200, button: 'tool-claudeDesktop-primary', at: 1_000 }

describe('stray clicks after an install', () => {
  it('ignores another button that slid under a pointer that has not moved', () => {
    for (const gap of [600, 1_000, 2_000]) {
      expect(isStrayClick(install, { ...install, x: 102, button: 'tool-grok-primary', at: install.at + gap })).toBe(true)
    }
  })

  it('lets everything else through', () => {
    const next = { ...install, button: 'tool-grok-primary', at: install.at + 600 }
    expect(isStrayClick(null, next)).toBe(false)
    expect(isStrayClick(install, { ...next, button: install.button })).toBe(false)
    expect(isStrayClick(install, { ...next, y: 240 })).toBe(false)
    expect(isStrayClick(install, { ...next, at: install.at + strayClickWindowMs })).toBe(false)
  })
})
