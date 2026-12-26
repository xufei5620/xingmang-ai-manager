import { describe, expect, it } from 'vitest'
import { AGENT_TOOL_IDS } from '../core/agents-contract'
import { agentsDomain } from './agents'

const { methods } = agentsDomain
const toolMethods = ['cancelInstall', 'update', 'reinstall', 'uninstall', 'launch', 'listModels', 'openLocation'] as const

describe('agents domain input', () => {
  it('takes exactly one known tool id for single-tool actions', () => {
    for (const name of toolMethods) {
      const { input } = methods[name]
      for (const toolId of AGENT_TOOL_IDS) expect(input({ toolId }), name).toEqual({ toolId })
      for (const value of [undefined, null, {}, { toolId: 'gemini' }, { toolId: '../../x' }, { toolId: ['codex'] }, { toolId: 'codex', path: 'C:\\' }]) {
        expect(() => input(value), `${name} ${JSON.stringify(value)}`).toThrow()
      }
    }
  })

  it('refuses empty, repeated, unknown, and oversized install lists', () => {
    const { input } = methods.install
    expect(input({ toolIds: ['codex', 'claude'] })).toEqual({ toolIds: ['codex', 'claude'] })
    for (const value of [{}, { toolIds: [] }, { toolIds: 'codex' }, { toolIds: ['codex', 'codex'] }, { toolIds: ['nope'] },
      { toolIds: Array(50).fill('codex') }, { toolIds: ['codex'], version: '1.0.0' }]) {
      expect(() => input(value), JSON.stringify(value)).toThrow()
    }
  })

  it('checks the account source and the model', () => {
    expect(methods.setSource.input({ toolId: 'claude', source: 'official' })).toEqual({ toolId: 'claude', source: 'official' })
    for (const value of [{ toolId: 'claude' }, { toolId: 'claude', source: 'own-key' }, { toolId: 'claude', source: 'account', apiKey: 'x' }]) {
      expect(() => methods.setSource.input(value)).toThrow()
    }
    expect(methods.setModel.input({ toolId: 'codex', modelId: ' gpt-x ' })).toEqual({ toolId: 'codex', modelId: 'gpt-x' })
    for (const value of [{ toolId: 'codex' }, { toolId: 'codex', modelId: '' }, { toolId: 'codex', modelId: 'x'.repeat(300) }, { toolId: 'codex', modelId: 'a', mode: 'reset' }]) {
      expect(() => methods.setModel.input(value)).toThrow()
    }
  })
})
