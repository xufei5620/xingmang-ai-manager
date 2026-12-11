import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 顶栏「电商创作」「室内渲染」「室外创作」「故事板」「添加」原来跟只放图标的按钮一样固定 30px，
// 字被挤成两行竖排（桌面创作界面走查第 2 条「顶栏一行」）。现在带字的按钮一行横排、宽度随字，
// 窗口窄了先只留字、再窄只留图标；「室外创作」换一个跟「室内渲染」不一样的图标，只留图标时分得出来。
const appText = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')

function rule(selector: string, source = css): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = source.match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]+)\\}`))?.[1]
  if (body === undefined) throw new Error(`Missing CSS rule ${selector}`)
  return body
}

function block(prelude: string): string {
  const start = css.indexOf(prelude)
  if (start < 0) throw new Error(`Missing CSS block ${prelude}`)
  let depth = 0
  for (let index = css.indexOf('{', start); index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    if (css[index] === '}' && --depth === 0) return css.slice(start, index + 1)
  }
  throw new Error(`Unclosed CSS block ${prelude}`)
}

function button(label: string): string {
  const start = appText.indexOf(`aria-label="${label}"`)
  if (start < 0) throw new Error(`Missing toolbar button ${label}`)
  const open = appText.lastIndexOf('<button', start)
  const close = appText.indexOf('</button>', start)
  return appText.slice(open, close)
}

describe('canvas toolbar labelled commands', () => {
  it('marks every toolbar button that carries text, and none of the icon-only ones', () => {
    for (const label of ['电商创作', '室内渲染', '室外创作', '故事板', '快速创建', 'Canvas Agent']) {
      expect(button(label)).toContain('canvas-labeled-command')
      expect(button(label)).toMatch(/<span>[^<]+<\/span>/)
    }
    for (const label of ['撤销', '重做', '适配全部内容', '查找节点', '运行历史', '更多操作']) expect(button(label)).not.toContain('canvas-labeled-command')
  })

  it('gives the indoor and outdoor templates different icons', () => {
    const icon = (label: string) => button(label).match(/<([A-Z]\w*) size=\{15\} \/>/)?.[1]
    expect(icon('室内渲染')).toBe('Building2')
    expect(icon('室外创作')).toBe('Trees')
  })

  it('lays the text out on one line at its own width instead of a 30px square', () => {
    const labelled = rule('.canvas-toolbar .canvas-labeled-command')
    expect(labelled).toMatch(/display:\s*inline-flex\s*;/)
    expect(labelled).toMatch(/width:\s*auto\s*;/)
    expect(labelled).toMatch(/white-space:\s*nowrap\s*;/)
    // It must come after the 30px icon rule so it wins at the same specificity.
    expect(css.indexOf('.canvas-toolbar .canvas-labeled-command {')).toBeGreaterThan(css.indexOf('.canvas-toolbar .canvas-icon-command {'))
  })

  it('keeps only the text in a mid-width window and only the icon in a narrow one', () => {
    const medium = block('@media (max-width: 1320px)')
    expect(rule('.canvas-toolbar .canvas-labeled-command > svg', medium)).toMatch(/display:\s*none\s*;/)
    const narrow = block('@media (max-width: 1180px)')
    expect(rule('.canvas-toolbar .canvas-labeled-command', narrow)).toMatch(/width:\s*30px\s*;/)
    expect(rule('.canvas-toolbar .canvas-labeled-command > span', narrow)).toMatch(/display:\s*none\s*;/)
    expect(rule('.canvas-toolbar .canvas-labeled-command > svg', narrow)).toMatch(/display:\s*block\s*;/)
    // The narrow rules have to come after the mid-width ones, or the icon would stay hidden too.
    expect(css.indexOf('@media (max-width: 1180px)')).toBeGreaterThan(css.indexOf('@media (max-width: 1320px)'))
  })
})
