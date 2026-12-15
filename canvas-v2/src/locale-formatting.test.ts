import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 桌面复查 C4-35：图层合并确认的「变化像素」、调色直方图的「N 个采样像素」原来不带语言，
// 德文、法文系统上会写成「1.234.567」「1 234 567」。界面是中文，数字和日期都按中文格式写。
const sourceRoot = fileURLToPath(new URL('./', import.meta.url))
const unnamedLocale = /\.toLocale(?:Date|Time)?String\(\s*\)|new Intl\.(?:NumberFormat|DateTimeFormat)\(\s*(?:\)|undefined\b)/

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(candidate)
    return /\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.[^.]+$/.test(entry.name) ? [candidate] : []
  })
}

describe('locale formatting', () => {
  it('names the locale whenever the canvas formats a number or a date for display', () => {
    const offenders = sourceFiles(sourceRoot).flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .flatMap((line, at) => (unnamedLocale.test(line) ? [`${relative(sourceRoot, file)}:${at + 1}`] : [])))
    expect(offenders).toEqual([])
  })

  it('catches the call shapes it is meant to catch', () => {
    for (const line of ['n.toLocaleString()', 'd.toLocaleDateString( )', 'd.toLocaleTimeString()', 'new Intl.NumberFormat()', 'new Intl.DateTimeFormat(undefined, { hour12: false })']) {
      expect(unnamedLocale.test(line), line).toBe(true)
    }
    for (const line of ["n.toLocaleString('zh-CN')", "d.toLocaleString('zh-CN', { hour12: false })", "new Intl.NumberFormat('zh-CN')"]) {
      expect(unnamedLocale.test(line), line).toBe(false)
    }
  })
})
