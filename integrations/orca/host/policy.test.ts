import fc from 'fast-check'
import { expect, it } from 'vitest'
import { allowedChannels, commands } from '../contract'
import { panelOperationAllowed } from './policy'

it('keeps privileged actions outside the embedded panel', () => {
  expect(allowedChannels.size).toBe(commands.length)
  for (const channel of ['account:reveal-key', 'account:copy-key', 'config:save',
    'config:reveal-api-key', 'cli:launch', 'desktop:reset-codex', 'desktop:uninstall-codex',
    'antigravity:open-cli', 'cli:uninstall', 'cli:clean-uninstall-leftovers',
    'runtime:install-git', 'runtime:install-python', 'runtime:restart-windows', 'settings:save', 'account:get-remembered-login']) {
    expect(allowedChannels.has(channel)).toBe(false)
  }
  expect(panelOperationAllowed('desktop:launch-codex', ['restart'])).toBe(false)
  expect(panelOperationAllowed('external-clients:install', ['workbuddy'])).toBe(false)
  expect(panelOperationAllowed('desktop:install-codex', [{ update: true, closeRunning: true }])).toBe(false)
  expect(panelOperationAllowed('external-clients:install', ['claudeDesktop', { update: true, closeRunning: false }])).toBe(true)
})

it('accepts only one literal account target for local Antigravity setup', () => {
  const channel = 'antigravity:switch-source'
  expect(panelOperationAllowed(channel, ['account'])).toBe(true)
  for (const args of [[], ['official'], ['account', undefined], ['account', 'official'], [{ target: 'account' }]]) {
    expect(panelOperationAllowed(channel, args)).toBe(false)
  }
  fc.assert(fc.property(fc.jsonValue(), (value) => {
    expect(panelOperationAllowed(channel, [value])).toBe(value === 'account')
    expect(panelOperationAllowed(channel, ['account', value])).toBe(false)
  }))
})

it('limits installation and cancellation to one approved target with no version or options', () => {
  for (const channel of ['cli:install', 'cli:cancel-install', 'antigravity:install'] as const) {
    const targets = channel === 'antigravity:install' ? ['cli', 'desktop'] : ['claude', 'codex', 'grok']
    for (const target of targets) {
      expect(panelOperationAllowed(channel, [target])).toBe(true)
      for (const option of [undefined, null, '1.2.3', 'latest', { version: '1.2.3' }]) {
        expect(panelOperationAllowed(channel, [target, option])).toBe(false)
      }
    }
    expect(panelOperationAllowed(channel, [])).toBe(false)
    for (const target of ['gemini', 'opencode', 'codexDesktop', 'codex ', 'antigravity', 1, ['codex'], {}]) {
      expect(panelOperationAllowed(channel, [target])).toBe(false)
    }
    fc.assert(fc.property(fc.jsonValue(), (value) => {
      expect(panelOperationAllowed(channel, [value])).toBe(typeof value === 'string' && targets.includes(value))
      expect(panelOperationAllowed(channel, [targets[0], value])).toBe(false)
    }))
  }
})

it('permits only the ordinary argument-free Node.js installation', () => {
  expect(panelOperationAllowed('runtime:install-node', [])).toBe(true)
  for (const value of [undefined, null, {}, { reason: 'certificate' }, 'node']) {
    expect(panelOperationAllowed('runtime:install-node', [value])).toBe(false)
  }
})

it('prevents an automatic connection becoming a reset, a raw credential write or an explicit replacement', () => {
  for (const request of [{ intent: 'explicit' }, { mode: 'reset' }, { confirmExpiredReplacement: true }]) {
    expect(panelOperationAllowed('account:configure-managed-clis', [request])).toBe(false)
  }
  const auto = { automatic: true, credential: { kind: 'account' } }
  expect(panelOperationAllowed('config:configure-external-tool', ['claudeDesktop', auto])).toBe(true)
  for (const option of [{ automatic: false }, { credential: { kind: 'manual' } }]) {
    expect(panelOperationAllowed('config:configure-external-tool', ['workbuddy', { ...auto, ...option }])).toBe(false)
  }
})
