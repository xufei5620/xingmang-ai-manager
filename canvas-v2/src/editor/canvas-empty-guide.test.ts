import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 新建的空画布中间原来只有「从模板开始」「新建生成节点」两个按钮，没有一句说明怎么用
// （桌面创作界面走查第 5 条「空画布引导」）。网页版那块有自己的一套说明，这里只管桌面和本地版。
const appText = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')

function emptyState(): string {
  const start = appText.indexOf("<div className={`canvas-empty-state")
  if (start < 0) throw new Error('Missing empty canvas state')
  return appText.slice(start, appText.indexOf('canvas-empty-actions', start))
}

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = css.match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]+)\\}`))?.[1]
  if (body === undefined) throw new Error(`Missing CSS rule ${selector}`)
  return body
}

describe('empty canvas guide', () => {
  it('puts a title and one line on how to start above the two buttons outside the web build', () => {
    const state = emptyState()
    expect(state).toContain("storageMode === 'cloud' ? ' canvas-web-empty' : ' canvas-empty-guided'")
    const guide = state.slice(state.indexOf("{storageMode !== 'cloud' && <>"), state.indexOf("{storageMode === 'cloud' && <>"))
    expect(guide).toContain('<h2 className="canvas-empty-title">开始创作</h2>')
    expect(guide).toContain('<p className="canvas-empty-hint">选择模板并填写画面描述即可生成；也可以新建生成节点，自行连接提示词和素材。</p>')
  })

  it('stacks the title, the line and the buttons in a centred column', () => {
    expect(rule('.canvas-empty-state.canvas-empty-guided')).toMatch(/flex-direction:\s*column\s*;/)
    expect(rule('.canvas-empty-state.canvas-empty-guided')).toMatch(/text-align:\s*center\s*;/)
    expect(rule('.canvas-empty-guided .canvas-empty-actions')).toMatch(/display:\s*flex\s*;/)
    expect(rule('.canvas-empty-hint')).toMatch(/max-width:\s*\d+px\s*;/)
  })
})
