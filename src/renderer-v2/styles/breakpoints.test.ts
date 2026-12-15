import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// UI v4 只有两个断点（ui-spec/03-layout-window.md §1、.claude/rules/renderer-v2.md）：逻辑宽不到 1280 时
// 侧栏收成窄条（Shell.tsx 按窗口宽在脚本里判），逻辑高不到 660 时侧栏导航行变矮（shell.css 的 659px）。
// 页面里再按窗口宽、高另切一档，窗口在 970（110% 缩放的最小窗口）到 1280 之间来回拖时版面会多跳几次，
// 960 以下那几档在 960 宽以上的屏上根本到不了（C4-38：#2349 一次加了 1120/1080/1060/960/860/760 六档）。
const rendererRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const allowed = new Map<string, string>([
  ['styles/shell.css (max-height: 659px)', '两个断点里管高度的那个'],
  // 下面两档是以前留下的，这次没动，别照着加新的：
  // business.css 那块早于 v4，窗口工作区本身不到 960 宽（如 1280×720 开 150%）时还会用到，删了那时个人中心几块会挤；
  // feedback.css 那档让 1366×768 这类矮屏上「复制给客服」留在第一屏，换成 659 会让一批常见笔记本看不到它。
  ['business.css (max-width: 860px)', '早于 v4 的窄屏兜底'],
  ['features/feedback/feedback.css (max-height: 800px)', '反馈页矮屏收紧'],
])

function cssFiles(directory: string, collected: string[] = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name)
    if (entry.isDirectory()) cssFiles(candidate, collected)
    else if (entry.name.endsWith('.css')) collected.push(candidate)
  }
  return collected
}

function sizeQueries() {
  const found: string[] = []
  for (const file of cssFiles(rendererRoot)) {
    const id = path.relative(rendererRoot, file).replaceAll('\\', '/')
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/@media\s+([^{]+)\{/g)) {
      const query = match[1].trim().replace(/\s+/g, ' ')
      if (/\b(min|max)-(width|height)\b|\b(width|height)\s*[<>]/.test(query)) found.push(`${id} ${query}`)
    }
  }
  return found.sort()
}

describe('renderer-v2 breakpoints', () => {
  it('keeps page styles off window-size breakpoints other than the two the shell owns', () => {
    expect(sizeQueries()).toEqual([...allowed.keys()].sort())
  })
})
