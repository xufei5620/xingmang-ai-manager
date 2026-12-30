import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { SignOutDialog } from './SignOutDialog'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

it.each([false, true])('distinguishes signing out from clearing a password when restoring=%s', (restoring) => {
  const html = renderToStaticMarkup(<SignOutDialog name="示例" restoring={restoring} runningTaskCount={0} onSignOut={async () => ({ ok: true })} onClose={() => {}} />)
  expect(html).toContain('退出登录？')
  expect(html).toContain('已记住的密码仍会保留')
  expect(html).not.toContain('现在退出，下次登录需要重新输入密码')
  if (restoring) expect(html).toMatch(/正在恢复登录.*未记住密码.*重新输入密码/)
  else expect(html).toContain('设置 › 账号资料')
})
