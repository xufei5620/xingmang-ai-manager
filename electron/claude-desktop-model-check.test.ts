import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { parseClaudeDesktopModelRecord, planClaudeDesktopModelCheck, readClaudeDesktopModelRecord, writeClaudeDesktopModelRecord } from './claude-desktop-model-check'

const temporaryDirectories: string[] = []
const configId = '6f1c2e8a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const apiKey = 'sk-claude-desktop-model-check'

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function dataDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-claude-desktop-model-check-'))
  temporaryDirectories.push(directory)
  return directory
}

function recordPath(directory: string): string {
  return path.join(directory, 'external-clients', 'claude-desktop-models', `${configId}.json`)
}

// 0.2.27 复查 L1：开机只读型号列表，一条消息都不发。停用的拿掉，有新上的催客户保存一次。
describe('Claude Desktop startup model check plan', () => {
  it('asks for a save when the account lists a model a save would put in the menu', () => {
    expect(planClaudeDesktopModelCheck(['claude-opus-5'], ['claude-opus-5', 'claude-opus-5-5', 'gpt-6-astra'], ['claude-opus-5'])).toEqual({
      stale: [], fresh: ['claude-opus-5-5'], outdated: true,
    })
  })

  it('does not ask again about models the last save already saw, tried or left out', () => {
    // 上次保存时 Sonnet 5 就列着：没进菜单是没试通，或者客户自己拿掉的，不再催。
    expect(planClaudeDesktopModelCheck(['claude-opus-5'], ['claude-opus-5', 'claude-sonnet-5'], ['claude-opus-5', 'claude-sonnet-5'])).toEqual({
      stale: [], fresh: [], outdated: false,
    })
  })

  it('treats every model a save would pick as new when there is no record yet', () => {
    expect(planClaudeDesktopModelCheck(['claude-opus-5', 'claude-sonnet-5'], ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5'], null)).toEqual({
      stale: [], fresh: ['claude-haiku-5'], outdated: true,
    })
    expect(planClaudeDesktopModelCheck(['claude-opus-5', 'claude-sonnet-5'], ['claude-opus-5', 'claude-sonnet-5'], null)).toEqual({
      stale: [], fresh: [], outdated: false,
    })
  })

  it('never calls the default new and leaves models outside the newest picks a save would try alone', () => {
    const many = ['claude-opus-5-5', ...Array.from({ length: 9 }, (_value, index) => `claude-sonnet-4-${index}`)]
    const plan = planClaudeDesktopModelCheck(['claude-opus-5-5'], many, null)
    expect(plan.fresh).toHaveLength(7)
    expect(plan.fresh).not.toContain('claude-opus-5-5')
    expect(plan.fresh).not.toContain('claude-sonnet-4-0')
  })

  it('takes out the models the account no longer lists, the default included, without asking', () => {
    expect(planClaudeDesktopModelCheck(['claude-opus-5', 'claude-sonnet-4', 'claude-haiku-5'], ['claude-opus-5', 'claude-haiku-5'], ['claude-opus-5', 'claude-sonnet-4', 'claude-haiku-5'])).toEqual({
      stale: ['claude-sonnet-4'], fresh: [], outdated: false,
    })
    // 默认那个停了：下一个顶上，按它算新上的。
    expect(planClaudeDesktopModelCheck(['claude-opus-4', 'claude-sonnet-5'], ['claude-sonnet-5', 'claude-opus-5'], ['claude-opus-4', 'claude-sonnet-5'])).toEqual({
      stale: ['claude-opus-4'], fresh: ['claude-opus-5'], outdated: true,
    })
  })

  it('asks for a save instead of emptying the menu when none of it is listed any more', () => {
    expect(planClaudeDesktopModelCheck(['claude-opus-4', 'claude-sonnet-4'], ['claude-opus-5'], ['claude-opus-4', 'claude-sonnet-4'])).toEqual({
      stale: [], fresh: [], outdated: true,
    })
  })

  it('neither takes anything out nor asks when the list has no Claude model or the menu is left to Claude Desktop', () => {
    expect(planClaudeDesktopModelCheck(['claude-opus-5'], [], null)).toEqual({ stale: [], fresh: [], outdated: false })
    expect(planClaudeDesktopModelCheck(['claude-opus-5'], ['gpt-6-astra'], null)).toEqual({ stale: [], fresh: [], outdated: false })
    expect(planClaudeDesktopModelCheck([], ['claude-opus-5'], null)).toEqual({ stale: [], fresh: [], outdated: false })
  })

  // 不管列表长什么样：拿掉的只会是菜单里、列表里没有的；菜单至少留一个；新上的不在菜单里也不在记录里。
  it('only ever takes out unlisted menu entries, keeps one, and calls new only what is neither in the menu nor recorded, with random inputs', () => {
    const name = fc.constantFrom<string>('claude-opus-4', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4', 'claude-sonnet-5', 'claude-haiku-5', 'claude-fable-5', 'gpt-6-astra')
    fc.assert(fc.property(fc.uniqueArray(name, { maxLength: 6 }), fc.uniqueArray(name, { maxLength: 8 }), fc.option(fc.uniqueArray(name, { maxLength: 8 }), { nil: null }), (menu, offered, known) => {
      const plan = planClaudeDesktopModelCheck(menu, offered, known)
      for (const model of plan.stale) expect(menu.includes(model) && !offered.includes(model)).toBe(true)
      expect(plan.stale.length).toBeLessThan(Math.max(menu.length, 1))
      for (const model of plan.fresh) {
        expect(offered).toContain(model)
        expect(menu).not.toContain(model)
        expect(known ?? []).not.toContain(model)
      }
      if (plan.fresh.length) expect(plan.outdated).toBe(true)
    }))
  })
})

describe('Claude Desktop model record', () => {
  it('keeps the Claude models a save saw, per key and only as a digest', async () => {
    const directory = dataDirectory()
    await writeClaudeDesktopModelRecord(directory, { id: configId, apiKey }, ['claude-opus-5', 'gpt-6-astra', 'claude-sonnet-5', 'claude-opus-5'])
    const record = fs.readFileSync(recordPath(directory), 'utf8')
    expect(record).not.toContain(apiKey)
    expect(await readClaudeDesktopModelRecord(directory, { id: configId, apiKey })).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    // 换了一把 Key，上一把的记录不算。
    expect(await readClaudeDesktopModelRecord(directory, { id: configId, apiKey: 'sk-another-key' })).toBeNull()
  })

  it('reads the record the 0.2.24 to 0.2.26 startup top-up wrote in the same place', async () => {
    const directory = dataDirectory()
    await writeClaudeDesktopModelRecord(directory, { id: configId, apiKey }, ['claude-opus-5'])
    const written = JSON.parse(fs.readFileSync(recordPath(directory), 'utf8')) as Record<string, unknown>
    expect(Object.keys(written).sort()).toEqual(['key', 'models', 'version'])
    expect(written.version).toBe(1)
  })

  it('treats a missing, damaged or foreign record as missing', async () => {
    expect(await readClaudeDesktopModelRecord(dataDirectory(), { id: configId, apiKey })).toBeNull()
    expect(parseClaudeDesktopModelRecord(null, apiKey)).toBeNull()
    expect(parseClaudeDesktopModelRecord('{', apiKey)).toBeNull()
    expect(parseClaudeDesktopModelRecord('[]', apiKey)).toBeNull()
    expect(parseClaudeDesktopModelRecord(JSON.stringify({ version: 2, models: [] }), apiKey)).toBeNull()
    const directory = dataDirectory()
    await writeClaudeDesktopModelRecord(directory, { id: configId, apiKey }, ['claude-opus-5'])
    const record = JSON.parse(fs.readFileSync(recordPath(directory), 'utf8')) as Record<string, unknown>
    expect(parseClaudeDesktopModelRecord(JSON.stringify({ ...record, models: ['claude sonnet "5"'] }), apiKey)).toBeNull()
    expect(parseClaudeDesktopModelRecord(JSON.stringify({ ...record, models: 'claude-opus-5' }), apiKey)).toBeNull()
  })

  it('refuses a config id that is not a library UUID before touching the disk', async () => {
    const directory = dataDirectory()
    await expect(writeClaudeDesktopModelRecord(directory, { id: '../../escape', apiKey }, ['claude-opus-5'])).rejects.toThrow('配置编号无效')
    await expect(readClaudeDesktopModelRecord(directory, { id: '../../escape', apiKey })).rejects.toThrow('配置编号无效')
    expect(fs.readdirSync(directory)).toEqual([])
  })
})
