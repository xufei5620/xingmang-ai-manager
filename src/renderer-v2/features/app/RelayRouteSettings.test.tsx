import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RelayRouteRestartNotice, RelayRouteRow, RelayRouteSettings } from './RelayRouteSettings'
import { connectionRouteSettings } from '../../registry/connection-routes'

function routes(settings: Parameters<typeof RelayRouteSettings>[0]['settings'], disabled = false, siteId: 'solov' | 'solov-api' = 'solov') {
  return renderToStaticMarkup(<RelayRouteSettings siteId={siteId} settings={settings} disabled={disabled} onChange={() => undefined} onRestart={() => undefined} />)
}

describe('RelayRouteSettings', () => {
  it('shows a restart action for a saved pending choice without claiming it is active', () => {
    const html = routes({ relayEndpointIds: { solov: 'direct' } })
    expect(html).toContain('线路已保存，重开星芒后生效')
    expect(html).toContain('settings-relay-relaunch-now')
    expect(html).toContain('不会切换账号')
    expect(html).not.toContain('线路已生效')
    // v4 只留标题和「现在重开」，「先保存工作」挪进点了以后的确认框。
    expect(html).not.toContain('重启星芒后使用新线路')
    // 确认框点了才出来。
    expect(html).not.toContain('现在重开星芒？')
    // 历史账号也有直连了，历史站那套里这一行不是灰的。
    expect(routes({ relayEndpointIds: { 'solov-api': 'direct' } }, false, 'solov-api')).not.toMatch(/aria-label="历史账号线路"[^>]*>[^]*?disabled=""/)
  })

  it('shows auto as chosen when nothing is stored, with the approved option names', () => {
    const settings = { activeRelayEndpointIds: { solov: 'auto', 'solov-api': 'auto' } } as const
    const main = routes(settings)
    const history = routes(settings, false, 'solov-api')
    for (const html of [main, history]) {
      expect(html.match(/aria-pressed="true"[^>]*>自动（推荐）<\/button>/g)).toHaveLength(1)
      expect(html).not.toMatch(/洛杉矶|CF|直连|默认线路/)
      expect(html).not.toContain('settings-relay-relaunch')
    }
    // 两个账号都只叫线路1、线路2：默认那条（CF）是线路1，直连是线路2，线路1 排前面。
    // 两套包各只列自己那种账号的线路，互不提对方（yoyo 2026-12-04）。
    expect(main).toMatch(/aria-label="星芒账号线路".*只用线路1.*只用线路2/s)
    expect(main).toContain('选择「自动」时优先使用线路2，无法连接时改用线路1。重新打开星芒后生效，不会切换账号。')
    expect(main).not.toContain('历史账号')
    expect(history).toMatch(/aria-label="历史账号线路".*只用线路1.*只用线路2/s)
    expect(history).toContain('选择「自动」时优先使用线路1，线路1无法连接时改用线路2。重新打开星芒后生效，不会切换账号。')
    expect(history).not.toContain('星芒账号')
  })

  it('disables the route and restart controls while a save is pending', () => {
    const html = routes({ relayEndpointIds: { solov: 'direct' } }, true)
    expect(html).toMatch(/aria-label="星芒账号线路"[^>]*>(?:<span[^>]*class="xm-choice-indicator"[^>]*><\/span>)?<button[^>]*disabled=""/)
    expect(html).toMatch(/<button[^>]*data-testid="settings-relay-relaunch-now"[^>]*disabled=""/)
  })

  it('removes the restart notice once the startup snapshot confirms that route', () => {
    const html = routes({ relayEndpointIds: { solov: 'direct' }, activeRelayEndpointIds: { solov: 'direct' } })
    expect(html).not.toContain('settings-relay-relaunch')
  })

  it('anchors each route row so the top search and the in-page search can find it', () => {
    const html = renderToStaticMarkup(<RelayRouteRow route={connectionRouteSettings[0]} settings={{}} disabled={false} onChange={() => undefined} />)
    expect(html).toContain('data-anchor="relay-route-solov"')
    expect(html).toContain('data-testid="settings-relay-route-solov"')
  })

  it('stays out of the way in settings until a saved route waits for a restart', () => {
    const idle = renderToStaticMarkup(<RelayRouteRestartNotice settings={{}} disabled={false} onRestart={() => undefined} />)
    expect(idle).toBe('')
  })
})
