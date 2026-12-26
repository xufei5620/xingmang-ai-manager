import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const tokens = readFileSync(resolve(import.meta.dirname, '../styles/tokens.css'), 'utf8')

function readColors(selector: string): Record<string, string> {
  const start = tokens.indexOf(`\n${selector} {`)
  if (start < 0) throw new Error(`tokens.css 里没有 ${selector}`)
  const block = tokens.slice(start, tokens.indexOf('}', start))
  return Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{3,8});/g)].map(([, name, value]) => [name, value]))
}

function readChannels(color: string): number[] {
  const hex = color.length < 6 ? [...color.slice(1)].map((digit) => digit + digit).join('') : color.slice(1)
  const [red, green, blue, alpha = 255] = (hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16))
  return [red, green, blue, alpha / 255]
}

function layer(color: string, background: number[]): number[] {
  const [red, green, blue, alpha] = readChannels(color)
  return [red, green, blue].map((value, index) => value * alpha + background[index] * (1 - alpha))
}

function luminance(channels: number[]): number {
  const [red, green, blue] = channels.map((value) => value / 255).map((value) => value <= .03928 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
  return .2126 * red + .7152 * green + .0722 * blue
}

function contrast(color: string, background: string): number {
  const under = readChannels(background)
  const [bright, dark] = [luminance(layer(color, under)), luminance(under)].sort((left, right) => right - left)
  return (bright + .05) / (dark + .05)
}

const light = readColors('.xm-app')
const dark = { ...light, ...readColors(".xm-app[data-theme='dark']") }
const themes = [
  { name: 'light', usual: light, strong: { ...light, ...readColors("[data-high-contrast='true'] .xm-app") } },
  { name: 'dark', usual: dark, strong: { ...dark, ...readColors("[data-high-contrast='true'] .xm-app[data-theme='dark']") } },
]
const surfaces = ['card', 'panel', 'popover', 'fill', 'fill-2']
const texts = ['ink', 'ink-2', 'ink-3', 'blue', 'gold', 'success', 'danger']

describe.each(themes)('$name colors', ({ usual, strong }) => {
  it('keeps small text readable on every surface', () => {
    const weak = surfaces.flatMap((surface) => texts.filter((text) => contrast(usual[text], usual[surface]) < 4.5).map((text) => `${text} / ${surface}`))
    expect(weak).toEqual([])
  })

  it('raises text to 7 and the outlines of controls to 3 when more contrast is asked for', () => {
    const weak = surfaces.flatMap((surface) => [
      ...texts.filter((text) => contrast(strong[text], strong[surface]) < 7).map((text) => `${text} / ${surface}`),
      ...['line', 'line-2', 'track', 'ring-track'].filter((line) => contrast(strong[line], strong[surface]) < 3).map((line) => `${line} / ${surface}`),
    ])
    expect(weak).toEqual([])
  })
})
