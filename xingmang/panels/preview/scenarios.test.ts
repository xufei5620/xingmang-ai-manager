import { describe, expect, it } from 'vitest'
import mockupStates from '../testing/mockup-states.json'
import { definePreviewPage } from './preview-page'
import { collectScenarios, previewPages, scenarios } from './scenarios'

describe('preview pages', () => {
  it('collects every file in pages/ without being told about it', () => {
    expect(Object.keys(previewPages)).toEqual(expect.arrayContaining(['./pages/home.ts', './pages/login.tsx', './pages/shell.ts']))
    for (const page of Object.values(previewPages)) for (const name of Object.keys(page.scenarios)) expect(scenarios[name]).toBe(page.scenarios[name])
  })

  it('only registers pictures that the mock-up has, so the comparison can find the other half', () => {
    expect(Object.keys(scenarios).filter((name) => !(name in mockupStates))).toEqual([])
  })

  it('gives every page its own id', () => {
    const ids = Object.values(previewPages).flatMap(({ id }) => id ?? [])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('refuses the same picture in two files instead of letting the later one win', () => {
    expect(() => collectScenarios({ 'a.ts': { scenarios: { 首页: {} } }, 'b.ts': { scenarios: { 首页: {} } } })).toThrow('「首页」在 a.ts 和 b.ts 里都登记了')
  })

  it('draws each picture with its own data and falls back to the usual data', () => {
    const page = definePreviewPage<string>({ id: 'notes', place: 'main', data: '平时', scenarios: { 一: { data: '自己的', theme: 'dark' }, 二: {} }, draw: (data) => data })
    const context = {} as Parameters<NonNullable<typeof page.enter>>[0]
    expect(page.enter?.(context)).toBe('平时')
    expect(page.scenarios.一).toMatchObject({ pageId: 'notes', place: 'main', theme: 'dark' })
    expect(page.scenarios.一?.draw?.(context)).toBe('自己的')
    expect(page.scenarios.二?.draw?.(context)).toBe('平时')
  })
})
