import { describe, expect, it } from 'vitest'
import { managedElsewhereHint, toolRouteHijackShownMs, toolRouteHomeTexts, toolRouteLabel } from './route-label'

describe('toolRouteLabel', () => {
  it('names the line actually written in the tool config', () => {
    expect(toolRouteLabel({ relayLine: 'direct' }, 'account')).toEqual({ text: '线路2' })
    expect(toolRouteLabel({ relayLine: 'primary' }, 'account')).toEqual({ text: '线路1' })
    expect(toolRouteLabel({ relayLine: 'other' }, 'account')).toEqual({ text: '线路：其他地址' })
  })

  it('shows nothing when the host did not report a line for the active site', () => {
    expect(toolRouteLabel({}, 'account')).toBeNull()
    expect(toolRouteLabel({ relayRouteState: 'needs-confirmation' }, 'unknown')).toBeNull()
    expect(toolRouteLabel(undefined, 'manual')).toBeNull()
  })

  it.each(['unknown', 'changed'] as const)('requires a clear choice for %s when ownership could not be verified', (source) => {
    expect(toolRouteLabel({ relayLine: 'direct', relayRouteState: 'needs-confirmation' }, source)).toEqual({
      text: '线路2 · 需确认来源',
      hint: '无法确认配置来源，已保留原配置。如需使用当前账号的线路，请在工具配置中选择「当前账号」。',
    })
  })

  it('directs a matching key with unverified ownership to an explicit key choice instead of the checked account item', () => {
    expect(toolRouteLabel({ relayLine: 'direct', relayRouteState: 'needs-confirmation' }, 'account')).toEqual({
      text: '线路2 · 需确认来源',
      hint: '密钥与当前账号匹配，配置来源尚未确认，已保留原配置。如需切换线路，请在工具卡片的「…」菜单中打开「配置…」，从「密钥」列表选定要用的账号密钥并保存。',
    })
  })

  it('respects a manual source marker without suggesting an account switch', () => {
    expect(toolRouteLabel({ relayLine: 'primary', relayRouteState: 'needs-confirmation' }, 'manual')).toEqual({
      text: '线路1 · 手动配置',
      hint: '此工具使用手动填写的密钥，已保留原配置，未自动切换线路。',
    })
  })

  it('adds one state tag, managed elsewhere first, then restart, then manual', () => {
    expect(toolRouteLabel({ relayLine: 'direct', relayRouteState: 'managed-elsewhere' }, 'manual'))
      .toEqual({ text: '线路2 · 由其他工具管理', hint: managedElsewhereHint })
    expect(toolRouteLabel({ relayLine: 'primary', relayRouteState: 'restart' }, 'manual')).toEqual({ text: '线路1 · 需重开生效' })
    expect(toolRouteLabel({ relayLine: 'primary' }, 'manual')).toEqual({ text: '线路1 · 手动配置' })
  })
})

describe('toolRouteHomeTexts', () => {
  it('says nothing while the tool line is fine', () => {
    expect(toolRouteHomeTexts(undefined, 0)).toEqual({})
    expect(toolRouteHomeTexts({}, 0)).toEqual({})
  })

  it('shows a quiet line while the server is switching', () => {
    expect(toolRouteHomeTexts({ serverSwitching: true }, 0)).toEqual({ quiet: '服务端正在切换线路，请稍候几分钟' })
  })

  it('explains an outage by its cause and says first when the app itself still connects', () => {
    expect(toolRouteHomeTexts({ outage: { id: 1, reason: 'certificate', appReachable: false } }, 0).outage)
      .toBe('当前网络正在拦截星芒的加密连接（证书已被替换），AI 工具暂时无法连接。请切换网络（如手机热点）后重试；公司或学校网络请联系网络管理员。')
    expect(toolRouteHomeTexts({ outage: { id: 1, reason: 'dns', appReachable: true } }, 0).outage)
      .toBe('星芒服务连接正常。本机暂时无法解析星芒的地址，AI 工具无法连接。请切换网络后重试。')
    for (const reason of ['reset', 'unreachable'] as const) {
      expect(toolRouteHomeTexts({ outage: { id: 1, reason, appReachable: false } }, 0).outage)
        .toBe('当前网络阻断了星芒的连接，AI 工具暂时无法连接。请切换网络（如手机热点）后重试。')
    }
  })

  it('tells the customer to change DNS when the address itself was pointed elsewhere', () => {
    expect(toolRouteHomeTexts({ outage: { id: 1, reason: 'hijack', appReachable: false } }, 0).outage)
      .toBe('本机使用的 DNS（域名解析服务）返回了错误的星芒地址，AI 工具暂时无法连接。请将 DNS 改为 223.5.5.5 和 119.29.29.29，或切换网络（如手机热点）后重试。')
  })

  it('keeps the hijack sentence for half an hour and never mentions DNS', () => {
    const shown = toolRouteHomeTexts({ hijack: { id: 1_000 } }, 1_000).hijack
    expect(shown).toBe('当前网络将星芒线路2的地址解析到了其他位置，已自动改用线路1，不影响使用。星芒不会修改本机的任何设置。')
    expect(shown).not.toMatch(/DNS|洛杉矶|CF/)
    expect(toolRouteHomeTexts({ hijack: { id: 1_000 } }, 1_000 + toolRouteHijackShownMs).hijack).toBeUndefined()
  })

  it('names the line that was actually pointed elsewhere', () => {
    expect(toolRouteHomeTexts({ hijack: { id: 1_000, line: 'direct' } }, 1_000).hijack)
      .toBe('当前网络将星芒线路2的地址解析到了其他位置，已自动改用线路1，不影响使用。星芒不会修改本机的任何设置。')
    const shown = toolRouteHomeTexts({ hijack: { id: 1_000, line: 'primary' } }, 1_000).hijack
    expect(shown).toBe('当前网络将星芒线路1的地址解析到了其他位置，已自动改用线路2，不影响使用。星芒不会修改本机的任何设置。')
    expect(shown).not.toMatch(/DNS|洛杉矶|CF/)
  })
})
