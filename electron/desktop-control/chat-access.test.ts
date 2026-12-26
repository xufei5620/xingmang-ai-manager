import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildClaudeDesktopLaunch, buildCodexDesktopLaunch, openDesktopChatAccess, type DesktopChatAccess } from './chat-access'
import type { DesktopTurnTools } from './operator'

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

describe('which turns may use desktop control', () => {
  const opened: DesktopChatAccess[] = []
  afterEach(async () => { await Promise.all(opened.splice(0).map((entrance) => entrance.close())) })

  async function open() {
    const state = { on: true, signedIn: true, current: true }
    const turns: Array<{ readonly turnId: string, readonly isCurrent: () => boolean, readonly ended: string[], readonly called: string[] }> = []
    const entrance = await openDesktopChatAccess({
      platform: 'win32', version: '1.0.0', log: vi.fn(), isOn: () => state.on,
      captureAccount: () => state.signedIn ? { lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, isCurrent: () => state.current } : null,
      operator: {
        openTurn({ turnId, isCurrent }): DesktopTurnTools {
          const turn = { turnId, isCurrent, ended: [] as string[], called: [] as string[] }
          turns.push(turn)
          return { call: async (name) => { turn.called.push(name); return { text: turnId } }, end: (outcome) => { turn.ended.push(outcome) } }
        },
      },
    }, { conversationId: 'c1', providerName: 'Claude' })
    opened.push(entrance)
    async function look(): Promise<string> {
      const response = await fetch(entrance.url, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${entrance.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_look' } }),
      })
      return response.text()
    }
    return { state, turns, entrance, look }
  }

  it('only lets in what the customer sent from the main window, while it is on and signed in', async () => {
    const f = await open()
    expect(await f.look()).toContain('"isError":true')
    for (const origin of ['automation', 'remote', 'other'] as const) expect(f.entrance.beginTurn({ turnId: 't1', origin }), origin).toBe(false)
    f.state.on = false
    expect(f.entrance.beginTurn({ turnId: 't1', origin: 'main-window' })).toBe(false)
    f.state.on = true
    f.state.signedIn = false
    expect(f.entrance.beginTurn({ turnId: 't1', origin: 'main-window' })).toBe(false)
    expect(f.turns).toEqual([])
    f.state.signedIn = true
    expect(f.entrance.beginTurn({ turnId: 't1', origin: 'main-window' })).toBe(true)
    expect(await f.look()).toContain('"text":"t1"')
    f.state.current = false
    expect(f.turns[0].isCurrent()).toBe(false)
  })

  it('ends the turn before when a new one begins, allowed or not, and answers nothing after the end', async () => {
    const f = await open()
    f.entrance.beginTurn({ turnId: 't1', origin: 'main-window' })
    f.entrance.beginTurn({ turnId: 't2', origin: 'main-window' })
    expect(f.turns[0].ended).toEqual(['stopped'])
    expect(await f.look()).toContain('"text":"t2"')
    f.entrance.beginTurn({ turnId: 't3', origin: 'automation' })
    expect(f.turns[1].ended).toEqual(['stopped'])
    expect(await f.look()).toContain('"isError":true')
    f.entrance.beginTurn({ turnId: 't4', origin: 'main-window' })
    f.entrance.endTurn('finished')
    expect(await f.look()).toContain('"isError":true')
    f.entrance.beginTurn({ turnId: 't5', origin: 'main-window' })
    await f.entrance.close()
    expect(f.turns.map(({ ended }) => ended)).toEqual([['stopped'], ['stopped'], ['finished'], ['stopped']])
    expect(f.turns.map(({ called }) => called.length)).toEqual([0, 1, 0, 0])
  })
})
