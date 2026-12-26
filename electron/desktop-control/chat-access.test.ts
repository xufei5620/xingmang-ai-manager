import { describe, expect, it } from 'vitest'
import { buildClaudeDesktopLaunch, buildCodexDesktopLaunch } from './chat-access'

const access = { url: 'http://127.0.0.1:51234/mcp', token: 'one-time-token' }

describe('starting the command line tools with desktop control', () => {
  it('takes away the tools that could carry what is on the screen out of this computer', () => {
    expect(buildClaudeDesktopLaunch(access).deniedTools).toEqual(['WebSearch', 'WebFetch'])
    expect(buildCodexDesktopLaunch(access, []).overrides).toContain('web_search="disabled"')
  })

  it('keeps the token of Codex off the command line, where other programs can read it', () => {
    const { overrides, env } = buildCodexDesktopLaunch(access, ['desktop_look'])
    expect(overrides.join('\n')).not.toContain(access.token)
    expect(Object.values(env)).toEqual([access.token])
    expect(overrides).toContain('mcp_servers.xingmang-desktop.tools.desktop_look.approval_mode="approve"')
  })

  it('keeps the token of Claude in a file of its own, not in the arguments', () => {
    const { args, mcpConfig } = buildClaudeDesktopLaunch(access)
    expect(args.join(' ')).not.toContain(access.token)
    expect(mcpConfig).toMatchObject({ mcpServers: { 'xingmang-desktop': { url: access.url, headers: { Authorization: `Bearer ${access.token}` } } } })
  })
})
