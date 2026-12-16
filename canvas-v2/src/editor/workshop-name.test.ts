import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 桌面把画布窗口统一叫「创作工坊」（yoyo 2026-12-15 回「创作工坊」，桌面发版前复查 J-3）：
// 没开项目时顶栏左上角那句跟着叫，不再一边「无限画布」一边「创作工坊」。
// 换号、退出时的提示两套账号共用，不写站名（yoyo 2026-12-15 回「画布两句去站名」）。
const appText = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')

describe('canvas product and account wording', () => {
  it('calls the canvas window the creation workshop when no project is open', () => {
    expect(appText).toContain('<strong>星芒创作工坊</strong>')
    expect(appText).not.toContain('无限画布')
  })

  it('tells an account change without naming the site', () => {
    expect(appText).toContain("'账号已退出，画布状态已清空。'")
    expect(appText).toContain("'账号已切换，画布已重新加载；未保存编辑未保留。'")
    expect(appText).not.toContain('星芒账号')
  })
})
