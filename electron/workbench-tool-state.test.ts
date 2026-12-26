import { expect, it } from 'vitest'
import { workbenchCliConfiguration } from './workbench-tool-state'

const local = { exists: true, hasApiKey: false, actualBaseUrl: '', matchesRelay: false }

it('requires evidence for the selected official provider and keeps pre-existing sources', () => {
  expect(workbenchCliConfiguration('claude', { ...local, officialLoginPresent: true })).toBe('official')
  expect(workbenchCliConfiguration('codex', { ...local, codexAuthMode: 'chatgpt' })).toBe('official')
  expect(workbenchCliConfiguration('grok', { ...local, grokLoginMode: 'oauth' })).toBe('official')
  expect(workbenchCliConfiguration('grok', { ...local, grokInstallerOnly: true })).toBe('missing')
  expect(workbenchCliConfiguration('codex', { ...local, codexDeepSeek: true, hasApiKey: true })).toBe('custom')
  expect(workbenchCliConfiguration('claude', { ...local, actualBaseUrl: 'https://example.net', officialLoginPresent: true })).toBe('custom')
  expect(workbenchCliConfiguration('claude', { ...local, officialLoginPresent: true, configBroken: true })).toBe('unknown')
})

it('does not mistake a relay URL or replaced key for an account connection', () => {
  const relay = { ...local, hasApiKey: true, matchesRelay: true, actualBaseUrl: 'https://relay.invalid' }
  for (const provider of ['codex', 'claude', 'grok'] as const) {
    expect(workbenchCliConfiguration(provider, relay)).not.toBe('xingmang')
    expect(workbenchCliConfiguration(provider, { ...relay, configurationAccountMatched: true })).toBe('xingmang')
    expect(workbenchCliConfiguration(provider, { ...relay, configurationOwnership: 'account', configurationKeyReplaced: true })).toBe('custom')
    expect(workbenchCliConfiguration(provider, { ...relay, configurationOwnership: 'manual', configurationAccountMatched: true })).toBe('custom')
  }
})
