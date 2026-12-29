import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configRepairAttention } from './account-tool-setup-plan'
import { ConfigBackupStore } from './backups'
import { providerBaseUrls } from './catalog'
import { inspectProviderConfig, providerConfigPaths, saveProviderConfig, switchProviderToOfficialAccount, toNativeConfigSummary, type NativeConfigWriteHooks } from './config-files'
import { providerRoots, removeTemporaryHomes, temporaryHome, testModels } from './config-files.test-support'
import { setPageNamesUi } from './ui-page-names'

afterEach(() => {
  setPageNamesUi('classic')
  vi.restoreAllMocks()
  removeTemporaryHomes()
})

const broken = '[models\ndefault = "grok"\n'
const custom = '[preferences]\ncolor = "keep"\n'

function grok(content: string | Buffer) {
  const roots = providerRoots(temporaryHome())
  const [file] = providerConfigPaths('grok', roots)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return {
    roots, file,
    inspect: () => inspectProviderConfig('grok', roots),
    merge: () => saveProviderConfig('grok', 'fixture-key', testModels.grok, 'merge', roots, {}, providerBaseUrls),
    repair: (target: 'account' | 'official', hooks: NativeConfigWriteHooks = {}) => target === 'account'
      ? saveProviderConfig('grok', 'fixture-key', testModels.grok, 'repair', roots, hooks, providerBaseUrls)
      : switchProviderToOfficialAccount('grok', roots, hooks, providerBaseUrls, 'repair'),
  }
}

describe('Grok config repair on source changes', () => {
  it('keeps a partial Grok read out of callers requiring complete configuration', () => {
    const { file, roots, inspect } = grok(custom)
    const auth = path.join(path.dirname(file), 'auth.json')
    fs.writeFileSync(auth, '{}')
    const strictRead = () => inspectProviderConfig('grok', roots, undefined, { requireCompleteRead: true })
    const open = fs.openSync
    const blocked = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (String(target) === auth) throw Object.assign(new Error('unavailable'), { code: 'EBUSY' })
      return open(target, flags, mode)
    })
    expect(inspect().configReadFailed).toBe(true)
    expect(strictRead).toThrow('未能完整核对工具配置')
    blocked.mockRestore()
    expect(strictRead().configReadFailed).toBeUndefined()
  })

  it('recognizes definite TOML damage and invalid encoding, without treating custom syntax as damage', () => {
    const { file, inspect } = grok(broken)
    for (const content of [broken, 'model = "a"\nmodel = "b"\n', Buffer.from([0xff]), Buffer.alloc(20)]) {
      fs.writeFileSync(file, content)
      expect(inspect().configBroken).toBe(true)
    }
    for (const content of ['', '# just a comment\n', '\uFEFF' + custom, 'mixed = [1, "a"]\n', 'x = {\n  b = 1,\n}\n', '[models]\ndefault = "missing"\n']) {
      fs.writeFileSync(file, content)
      expect(inspect().configBroken).toBeUndefined()
    }
  })

  it('suggests rebuilding in 1.0 only when the damage is confirmed', () => {
    setPageNamesUi('1.0')
    const config = grok(broken)
    expect(config.merge).toThrow(/账号来源.*先备份.*重新生成/)
    for (const content of ['mixed = [1, "a"]\n', '[models]\ndefault = "missing"\n']) {
      fs.writeFileSync(config.file, content)
      expect(config.merge).toThrow(/还原出错前的备份/)
      expect(fs.readFileSync(config.file, 'utf8')).toBe(content)
    }
  })

  it.each(['account', 'official'] as const)('keeps a recoverable byte-for-byte backup before rebuilding for %s', (target) => {
    const { roots, file, inspect, repair } = grok(broken)
    const backups = new ConfigBackupStore({ userDataDirectory: temporaryHome(), providerRoots: roots })
    const saved = backups.create('grok', 'pre-save')
    const result = repair(target)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(broken)
    expect(inspect().configBroken).toBeUndefined()
    expect(inspect().hasApiKey).toBe(target === 'account')
    expect(TOML.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ cli: { auto_update: false } })
    backups.restore(saved.id)
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)
  })

  it.each(['account', 'official'] as const)('preserves custom settings when the file was fixed before the %s repair', (target) => {
    const { file, repair } = grok(broken)
    fs.writeFileSync(file, '[models]\ndefault = "user"\n[model.user]\nbase_url = "' + providerBaseUrls.grok + '"\napi_key = "fixture"\n' + custom)
    repair(target)
    expect(TOML.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ preferences: { color: 'keep' } })
  })

  it.each(['account', 'official'] as const)('distinguishes a missing default table and keeps a backup on explicit %s repair', (target) => {
    const original = '[models]\ndefault = "missing"\n' + custom
    const config = grok(original)
    expect(config.inspect().configBroken).toBeUndefined()
    expect(config.inspect().grokModelIncomplete).toBe(true)
    expect(config.merge).toThrow()
    expect(fs.readFileSync(config.file, 'utf8')).toBe(original)
    const result = config.repair(target)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
    expect(config.inspect().grokModelIncomplete).toBeUndefined()
    expect(config.inspect().hasApiKey).toBe(target === 'account')
    expect(TOML.parse(fs.readFileSync(config.file, 'utf8'))).toMatchObject({ preferences: { color: 'keep' } })
  })

  it.each(['account', 'official'] as const)('requires confirmation and backs up a whitespace-only default before %s repair', (target) => {
    for (const blank of ['   ', '\u3000', '\t']) {
      const original = '[models]\ndefault = ' + JSON.stringify(blank) + '\n' + custom
      const config = grok(original)
      const inspection = config.inspect()
      expect(inspection.configBroken).toBeUndefined()
      expect.soft(inspection.grokModelIncomplete).toBe(true)
      expect.soft(configRepairAttention(toNativeConfigSummary(inspection))).toMatchObject({
        action: 'switch-source', reason: expect.stringMatching(/账号来源.*先备份再修复/),
      })
      expect(config.merge).toThrow(/默认模型/)
      expect.soft(() => switchProviderToOfficialAccount('grok', config.roots)).toThrow(/默认模型/)
      expect(fs.readFileSync(config.file, 'utf8')).toBe(original)
      let filesBeforeReplace: string[] = []
      const result = config.repair(target, { beforeReplace: (file) => {
        if (file === config.file) filesBeforeReplace = fs.readdirSync(path.dirname(file))
      } })
      expect(filesBeforeReplace).toContain(path.basename(result.backups[0]))
      expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
      expect(config.inspect().grokModelIncomplete).toBeUndefined()
      expect(config.inspect().hasApiKey).toBe(target === 'account')
      const value = TOML.parse(fs.readFileSync(config.file, 'utf8'))
      expect(value.preferences).toEqual({ color: 'keep' })
      if (target === 'official') {
        expect(value.models).toBeUndefined()
        expect(value.model).toBeUndefined()
      } else {
        expect(value.models).toMatchObject({ default: 'grok', allowed_models: ['grok'] })
        expect(value.model).toMatchObject({ grok: { model: testModels.grok, base_url: providerBaseUrls.grok } })
        expect(value.model).not.toHaveProperty(blank)
      }
    }
  })

  it('checks the allowed list against the model actually chosen for a blank default', () => {
    const config = grok('[models]\ndefault = "  "\nallowed_models = ["personal", "grok"]\n' + custom)
    config.repair('account')
    expect(TOML.parse(fs.readFileSync(config.file, 'utf8'))).toMatchObject({
      models: { default: 'grok', allowed_models: ['personal', 'grok'] }, preferences: { color: 'keep' },
    })
    const restricted = grok('[models]\ndefault = "  "\nallowed_models = ["  "]\n' + custom)
    expect(() => restricted.repair('account')).toThrow(/冲突/)
  })

  it('preserves exact aliases with surrounding spaces and existing quoted model tables', () => {
    const named = grok('[models]\ndefault = " user "\nallowed_models = [" user "]\n' + custom)
    named.repair('account')
    expect(TOML.parse(fs.readFileSync(named.file, 'utf8'))).toMatchObject({
      models: { default: ' user ' }, model: { ' user ': { model: testModels.grok } },
    })
    const existing = grok('[models]\ndefault = "  "\nallowed_models = ["  "]\n[model."  "]\nmodel = "existing"\n')
    expect(existing.inspect().grokModelIncomplete).toBeUndefined()
    existing.merge()
    expect(TOML.parse(fs.readFileSync(existing.file, 'utf8'))).toMatchObject({
      models: { default: '  ' }, model: { '  ': { model: testModels.grok } },
    })
  })

  it.each(['account', 'official'] as const)('repairs only the malformed Grok model entry for %s', (target) => {
    const original = '[models]\ndefault = "chosen"\n[model]\nchosen = false\n[model.other]\nmodel = "keep"\n' + custom
    const config = grok(original)
    expect(config.inspect().grokModelIncomplete).toBe(true)
    expect(config.merge).toThrow()
    const result = config.repair(target)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
    expect(config.inspect().grokModelIncomplete).toBeUndefined()
    const value = TOML.parse(fs.readFileSync(config.file, 'utf8'))
    expect(value).toMatchObject({ model: { other: { model: 'keep' } }, preferences: { color: 'keep' } })
    if (target === 'official') expect(value.model).not.toHaveProperty('chosen')
    else expect(value.model).toMatchObject({ chosen: { model: testModels.grok } })
  })

  it.each(['account', 'official'] as const)('keeps unknown model settings with the same value as a missing alias on %s repair', (target) => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z0-9_]{1,12}$/), (suffix) => {
      const other = { custom_title: 'missing', ['other_' + suffix]: 'missing', image_description: 'personal' }
      const references = { default: 'missing', web_search: 'missing', session_summary: 'missing', allowed_models: ['missing', 'personal'] }
      const original = TOML.stringify({ models: { ...references, ...other }, model: { personal: { model: 'keep' } } })
      const config = grok(original)
      const result = config.repair(target)
      expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
      const value = TOML.parse(fs.readFileSync(config.file, 'utf8'))
      expect(value.models).toEqual(target === 'official'
        ? { ...other, allowed_models: ['personal'] }
        : { ...other, ...references })
      expect(value.model).toMatchObject({ personal: { model: 'keep' } })
    }), { numRuns: 8 })
  })

  it.each(['account', 'official'] as const)('repairs a non-table Grok model collection only on explicit %s repair', (target) => {
    for (const invalid of ['"custom"', '["custom"]', 'false', '2026-01-01']) {
      const original = 'model = ' + invalid + '\n[models]\ndefault = "chosen"\ncustom_title = "keep"\n' + custom
      const config = grok(original)
      expect(config.inspect().configBroken).toBeUndefined()
      expect(config.inspect().grokModelIncomplete).toBe(true)
      expect(config.merge).toThrow()
      expect(fs.readFileSync(config.file, 'utf8')).toBe(original)
      let filesBeforeReplace: string[] = []
      const result = config.repair(target, { beforeReplace: (file) => {
        if (file === config.file) filesBeforeReplace = fs.readdirSync(path.dirname(file))
      } })
      expect(filesBeforeReplace).toContain(path.basename(result.backups[0]))
      expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
      expect(config.inspect().grokModelIncomplete).toBeUndefined()
      expect(config.inspect().hasApiKey).toBe(target === 'account')
      const value = TOML.parse(fs.readFileSync(config.file, 'utf8'))
      expect(value).toMatchObject({ models: { custom_title: 'keep' }, preferences: { color: 'keep' } })
      if (target === 'official') {
        expect(value.model).toBeUndefined()
        expect(value.models).not.toHaveProperty('default')
      } else {
        expect(value.models).toMatchObject({ default: 'chosen' })
        expect(value.model).toMatchObject({ chosen: { model: testModels.grok, base_url: providerBaseUrls.grok } })
      }
    }
  })

  it('does not infer a missing model from a custom value without a named default', () => {
    const original = 'model = "custom"\n' + custom
    const config = grok(original)
    expect(config.inspect().grokModelIncomplete).toBeUndefined()
    expect(config.merge).toThrow()
    expect(() => config.repair('account')).toThrow()
    expect(() => config.repair('official')).toThrow()
    expect(fs.readFileSync(config.file, 'utf8')).toBe(original)
  })

  it('still adds a missing default on merge without replacing unrelated settings', () => {
    const config = grok(custom)
    expect(config.inspect().configBroken).toBeUndefined()
    config.merge()
    expect(TOML.parse(fs.readFileSync(config.file, 'utf8'))).toMatchObject({ models: { default: 'grok' }, preferences: { color: 'keep' } })
  })

  it.each(['EACCES', 'EBUSY'])('does not classify or overwrite a file that cannot be opened (%s)', (code) => {
    const { file, inspect, repair } = grok(broken)
    const open = fs.openSync
    const blocked = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (String(target) === file) throw Object.assign(new Error('unavailable'), { code })
      return open(target, flags, mode)
    })
    expect(inspect().configBroken).toBeUndefined()
    expect(() => repair('account')).toThrow()
    expect(() => repair('official')).toThrow()
    blocked.mockRestore()
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)
  })

  it('rejects a directory in place of the file', () => {
    const { file, inspect, repair } = grok(broken)
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    expect(inspect).toThrow(/普通文件/)
    expect(() => repair('account')).toThrow(/普通文件/)
    expect(() => repair('official')).toThrow(/普通文件/)
    expect(fs.readdirSync(file)).toEqual([])
  })

  it('rolls back the first replacement when the second one fails', () => {
    const { file, repair } = grok(broken)
    let replaced = false
    expect(() => repair('account', { beforeReplace: (_path, index) => {
      if (index === 1) {
        replaced = fs.readFileSync(file, 'utf8') !== broken
        throw new Error('second write failed')
      }
    } })).toThrow(/second write failed/)
    expect(replaced).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)
    expect(fs.existsSync(path.join(path.dirname(file), 'AGENTS.md'))).toBe(false)
  })
})
