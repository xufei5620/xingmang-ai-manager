import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import type { UiDomainApis } from '../bridge'
import { createFakeBridge, settle } from '../fake-bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import type { CodingApi } from '../code/code-session'
import { codePage } from './CodePage'

const signedInState = { ...createInitialHostState(), phase: 'signed-in' as const, siteId: 'xm' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }
const snapshot: CodeWorkbenchSnapshot = { projects: [], tasks: [] }

function render(connected: boolean) {
  const { bridge } = createFakeBridge()
  const coding = { getWorkspace: vi.fn(async () => ({ ok: true as const, data: snapshot })), subscribe: vi.fn(() => () => undefined) }
  const forSession = vi.fn(() => ({ coding: coding as unknown as CodingApi }) as unknown as UiDomainApis)
  const html = renderToStaticMarkup(
    <HostApp bridge={{ ...bridge, domains: { ...bridge.domains, forSession } }} pages={[codePage]} initialState={signedInState} initialReadyDomains={connected ? ['coding'] : []} initialPageId="coding" />,
  )
  return { html, coding, forSession }
}

describe('coding page', () => {
  it('has no entry and touches nothing until the main process connected it', async () => {
    const { html, coding } = render(false)
    await settle()
    expect(html).not.toContain('智能编程')
    expect(html).not.toContain('code-app')
    expect(coding.getWorkspace).not.toHaveBeenCalled()
    expect(coding.subscribe).not.toHaveBeenCalled()
  })

  it('opens inside the app with only the parts that really work', () => {
    const { html, forSession } = render(true)
    expect(html).toContain('code-app')
    expect(forSession).toHaveBeenCalledWith(4)
    for (const name of ['编程工具', '正在运行', '任务清单']) expect(html).toContain(name)
    for (const name of ['合并请求', '远程电脑', '更多工具', '添加设备']) expect(html).not.toContain(name)
  })
})
