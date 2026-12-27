import { describe, expect, it } from 'vitest'
import { agentLooks, blankSnapshot, isAgentToolId, toAgentStatus, toAgentTools } from './agents-view'

describe('agents page view', () => {
  it('shows every tool as unread instead of checking forever when the first read fails', () => {
    const unread = blankSnapshot('unknown').tools
    expect(unread.map(({ id }) => id)).toEqual(Object.keys(agentLooks))
    expect(unread.every(({ status }) => status.kind === 'unknown')).toBe(true)
  })

  it('names the sources in customer words and keeps the model in use even when it is not listed', () => {
    const [base] = blankSnapshot('checking').tools.filter(({ id }) => id === 'codex')
    const [tool] = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{ ...base, status: { kind: 'installed', version: '1.2.0', updateVersion: null }, sources: ['account', 'official', 'customer-own-credential'], source: 'account', modelId: 'model-b' }],
    }, { codex: ['model-a'] })
    expect(tool.sources).toEqual([
      { id: 'account', label: '星芒账号', detail: '使用账号余额或订阅' },
      { id: 'official', label: '官方账号', detail: 'ChatGPT 账号' },
      { id: 'own-key', label: '自有 API Key', detail: '使用指定的密钥' },
    ])
    expect(tool.models?.map(({ id }) => id)).toEqual(['model-b', 'model-a'])
    expect(tool.status).toEqual({ kind: 'installed', version: '1.2.0', updateVersion: undefined })
    expect(toAgentTools({ accountLabel: '星芒账号', tools: [{ ...base, source: 'customer-own-credential' }] }, {})[0].sourceId).toBe('own-key')
  })

  it('tells an update or an uninstall apart from an install', () => {
    const running = { kind: 'running', step: 'install', percent: null, cancellable: false } as const
    expect(toAgentStatus({ ...running, task: 'uninstall' })).toMatchObject({ uninstalling: true, updating: false, uncancellable: true })
    expect(toAgentStatus({ ...running, task: 'update' })).toMatchObject({ uninstalling: false, updating: true })
  })

  it('hands on that an install was cut off by quitting', () => {
    expect(toAgentStatus({ kind: 'not-installed', interrupted: true })).toEqual({ kind: 'not-installed', interrupted: true })
    expect(toAgentStatus({ kind: 'not-installed' })).toEqual({ kind: 'not-installed' })
    expect(toAgentStatus({ kind: 'not-installed', needsAuthorization: true })).toEqual({ kind: 'not-installed', needsAuthorization: true })
  })

  it('offers the terminal only for tools that start on the home page and have one', () => {
    const tools = toAgentTools(blankSnapshot('unknown'), {})
    expect(tools.filter(({ canOpenInTerminal }) => canOpenInTerminal).map(({ id }) => id)).toEqual(['codex', 'claude'])
  })

  it('only accepts tools it knows', () => {
    expect(isAgentToolId('codex')).toBe(true)
    expect(isAgentToolId('toString')).toBe(false)
  })
})
