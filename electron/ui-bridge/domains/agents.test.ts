import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { AGENT_TOOL_IDS } from '../core/agents-contract'
import { agentsDomain } from './agents'

const { methods } = agentsDomain
const toolMethods = ['cancelInstall', 'update', 'reinstall', 'uninstall', 'launch', 'listModels', 'openLocation'] as const

describe('agents domain input', () => {
  it('accepts no path, account or credential on the shared image skill switch', () => {
    expect(methods.switchImageSkillAccount).toEqual({ log: 'normal', input: 'none' })
  })

  it('takes exactly one known tool id for single-tool actions', () => {
    for (const name of toolMethods) {
      const { input } = methods[name]
      for (const toolId of AGENT_TOOL_IDS) expect(input({ toolId }), name).toEqual({ toolId })
      for (const value of [undefined, null, {}, { toolId: 'gemini' }, { toolId: '../../x' }, { toolId: ['codex'] }, { toolId: 'codex', path: 'C:\\' }]) {
        expect(() => input(value), `${name} ${JSON.stringify(value)}`).toThrow()
      }
    }
  })

  it('accepts only one opaque installation id on uninstall, never a path or an extra flag', () => {
    const { input } = methods.uninstall
    const targetId = '0123456789abcdef'.repeat(4)
    const request = { toolId: 'codex', targetId }
    expect(input(request)).toEqual(request)
    for (const name of toolMethods) {
      if (name !== 'uninstall') expect(() => methods[name].input(request)).toThrow()
    }
    for (const invalid of [undefined, null, 42, [targetId], {}, '', targetId.toUpperCase(), targetId.slice(1), targetId + '0', targetId + '\n', 'g'.repeat(64)]) {
      expect(() => input({ ...request, targetId: invalid })).toThrow()
    }
    expect(() => input({ ...request, external: true })).toThrow()
    expect(() => input({ ...request, path: 'C:\\tools' })).toThrow()
    fc.assert(fc.property(fc.string(), (path) => {
      expect(() => input({ ...request, targetId: '../' + path })).toThrow()
    }))
  })

  it('accepts the selected installation only on a Claude replacement update', () => {
    const targetId = 'abcdef01'.repeat(8)
    const request = { toolId: 'claude', targetId }
    expect(methods.update.input(request)).toEqual(request)
    for (const toolId of AGENT_TOOL_IDS) {
      if (toolId !== 'claude') expect(() => methods.update.input({ toolId, targetId })).toThrow()
    }
    for (const invalid of [null, undefined, [targetId], true, 1, targetId.slice(1), targetId.toUpperCase(), targetId + '\n']) {
      expect(() => methods.update.input({ ...request, targetId: invalid })).toThrow()
    }
    for (const extra of [{ reinstall: true }, { path: 'D:\\cli' }, { external: false }]) {
      expect(() => methods.update.input({ ...request, ...extra })).toThrow()
    }
  })

  it('accepts the clicked tool or the existing empty request for a recheck, never an installation target', () => {
    const { input } = methods.recheck
    expect(input(undefined)).toBeUndefined()
    expect(input({ toolId: 'claude' })).toEqual({ toolId: 'claude' })
    for (const invalid of [null, {}, { toolId: 'unknown' }, { toolId: 'claude', targetId: 'a'.repeat(64) }, { path: '/opt' }]) {
      expect(() => input(invalid)).toThrow()
    }
  })

  it('only accepts a conversation id for opening a matching native tool', () => {
    for (const toolId of AGENT_TOOL_IDS) {
      const request = { toolId, conversationId: 'talk-123' }
      if (['codex', 'claude', 'codex-desktop', 'deepseek', 'deepseek-desktop'].includes(toolId)) expect(methods.launch.input(request)).toEqual(request)
      else expect(() => methods.launch.input(request)).toThrow()
      for (const name of toolMethods) {
        if (name !== 'launch') expect(() => methods[name].input(request)).toThrow()
      }
    }
    for (const conversationId of [undefined, null, '', ' ', '/work/a', '..', 'talk/other', 'a'.repeat(129), 1, ['talk']]) {
      expect(() => methods.launch.input({ toolId: 'codex', conversationId })).toThrow()
    }
    fc.assert(fc.property(fc.string(), (workspace) => {
      const request = { toolId: 'claude', conversationId: 'talk-1' }
      expect(() => methods.launch.input({ ...request, workspace })).toThrow()
      expect(() => methods.launch.input({ ...request, conversationId: 'folder/' + workspace })).toThrow()
    }))
  })

  it('refuses empty, repeated, unknown, and oversized install lists', () => {
    const { input } = methods.install
    expect(input({ toolIds: ['codex', 'claude'] })).toEqual({ toolIds: ['codex', 'claude'] })
    for (const value of [{}, { toolIds: [] }, { toolIds: 'codex' }, { toolIds: ['codex', 'codex'] }, { toolIds: ['nope'] },
      { toolIds: Array(50).fill('codex') }, { toolIds: ['codex'], version: '1.0.0' }]) {
      expect(() => input(value), JSON.stringify(value)).toThrow()
    }
  })

  it('takes a customer key only on its own channel, which logs no success and no value', () => {
    const { input, log } = methods.saveOwnKey
    expect(log).toBe('secret')
    expect(input({ toolId: 'claude', ownApiKey: 'sk-abc' })).toEqual({ toolId: 'claude', ownApiKey: 'sk-abc' })
    for (const value of [null, { toolId: 'claude' }, { toolId: 'claude', ownApiKey: '' }, { toolId: 'claude', ownApiKey: ['sk-abc'] }, { toolId: 'gemini', ownApiKey: 'sk-abc' },
      { toolId: 'claude', ownApiKey: 'x'.repeat(4_097) }, { toolId: 'claude', ownApiKey: 'sk-abc', baseUrl: 'https://example.com' }]) {
      expect(() => input(value)).toThrow()
    }
    try {
      input({ toolId: 'claude', ownApiKey: 'sk-secret'.repeat(600) })
    } catch (error) {
      expect(String(error)).not.toContain('sk-secret')
    }
  })

  it('takes the other-account guard only for an explicit switch to the current account', () => {
    const request = { toolId: 'claude', source: 'account', onlyIfAnotherAccount: true }
    expect(methods.setSource.input(request)).toEqual(request)
    expect(() => methods.setSource.input({ ...request, source: 'official' })).toThrow()
    for (const value of [false, null, 1, 'true', {}, undefined]) {
      expect(() => methods.setSource.input({ ...request, onlyIfAnotherAccount: value })).toThrow()
    }
    expect(() => methods.launch.input({ toolId: 'claude', onlyIfAnotherAccount: true })).toThrow()
  })

  it('checks the account source and the model', () => {
    expect(methods.setSource.input({ toolId: 'claude', source: 'official' })).toEqual({ toolId: 'claude', source: 'official' })
    for (const value of [{ toolId: 'claude' }, { toolId: 'claude', source: 'customer-own-credential' }, { toolId: 'claude', source: 'account', apiKey: 'x' }]) {
      expect(() => methods.setSource.input(value)).toThrow()
    }
    expect(methods.setModel.input({ toolId: 'codex', modelId: ' gpt-x ' })).toEqual({ toolId: 'codex', modelId: 'gpt-x' })
    for (const value of [{ toolId: 'codex' }, { toolId: 'codex', modelId: '' }, { toolId: 'codex', modelId: 'x'.repeat(300) }, { toolId: 'codex', modelId: 'a', mode: 'reset' }]) {
      expect(() => methods.setModel.input(value)).toThrow()
    }
  })
})
