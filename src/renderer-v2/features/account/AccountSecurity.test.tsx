import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AccountSessionState } from '../../../../electron/ipc-contract'
import type { V2Bridge } from '../../types'
import { AccountSecurity } from './AccountSecurity'

describe('AccountSecurity wording and state presentation', () => {
  const stubApi = {} as unknown as V2Bridge
  const session = {
    authenticated: true,
    siteId: 'solov',
    sessionOnly: false,
    rememberedLogin: { identifier: 'user@example.test', siteId: 'solov' },
    capabilities: { supportsSessionManagement: true },
  } as unknown as AccountSessionState

  it('uses formal wording 清除已存密码 instead of casual 清掉 on the remember-password action', () => {
    const html = renderToStaticMarkup(
      <AccountSecurity
        api={stubApi}
        session={session}
        onChanged={() => undefined}
        onDevicesChanged={() => undefined}
      />,
    )
    expect(html).toContain('data-testid="account-security-remember"')
    expect(html).toContain('清除已存密码')
    expect(html).not.toContain('>清掉<')
  })
})
