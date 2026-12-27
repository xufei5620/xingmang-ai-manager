import { resolve } from 'node:path'
import { preprocessCSS, resolveConfig } from 'vite'
import { describe, expect, it } from 'vitest'
import { scaleFontSize } from './large-text'

describe('large text', () => {
  it('lets every small size grow and leaves the line height alone', () => {
    expect(scaleFontSize('14px')).toBe('calc(14px + var(--text-extra, 0px))')
    expect(scaleFontSize('13.5px')).toBe('calc(13.5px + var(--text-extra, 0px))')
    expect(scaleFontSize('600 12px/20px var(--font)')).toBe('600 calc(12px + var(--text-extra, 0px))/20px var(--font)')
    expect(scaleFontSize('20px')).toContain('--text-extra')
  })

  it('leaves headings, fluid sizes and relative sizes as they are', () => {
    for (const value of ['24px', '600 24px Inter', 'clamp(26px, 3cqi, 44px)', 'min(12px, 2cqi)', '1em', 'inherit']) expect(scaleFontSize(value)).toBe(value)
  })

  it.each(['vite.config.ts', 'vite.preview.config.ts'])('is applied to the styles built with %s', async (name) => {
    const config = await resolveConfig({ configFile: resolve(import.meta.dirname, '..', name), logLevel: 'silent' }, 'build')
    const { code } = await preprocessCSS('.row { font-size: 14px; height: 42px }', resolve(config.root, 'row.css'), config)
    expect(code).toContain('font-size: calc(14px + var(--text-extra, 0px)); height: 42px')
  })
})
