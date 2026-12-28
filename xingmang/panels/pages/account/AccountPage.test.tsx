import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AccountPage, type AccountPageProps } from './AccountPage'

function doNothing() {}

async function succeed() {
  return { ok: true } as const
}

function draw(change: Partial<AccountPageProps> = {}): string {
  return renderToStaticMarkup(
    <AccountPage
      profile={{ kind: 'xingmang', name: '陶小铺', username: 'shop', email: 'shop@example.com', hasPassword: true }}
      onNameDraftChange={doNothing}
      onChangeAvatar={doNothing}
      onDropAvatar={doNothing}
      onCopyUsername={doNothing}
      onRememberPasswordChange={doNothing}
      onReloadDevices={doNothing}
      onSignOutDevice={succeed}
      onSignOutOthers={succeed}
      onSignOut={doNothing}
      {...change}
    />,
  )
}

describe('account page', () => {
  it('only offers to clear a remembered password and explains where to opt in', () => {
    const saved = draw({ rememberPassword: true })
    const empty = draw({ rememberPassword: false })
    expect(saved).toContain('清除已记住的密码')
    expect(empty).not.toContain('清除已记住的密码')
    expect(empty).toContain('下次登录时勾选')
    for (const html of [saved, empty]) expect(html).not.toContain('role="switch"')
  })

  it('shows only what this account can do', () => {
    const html = draw()
    for (const hidden of ['修改昵称', '修改密码', '记住密码', '登录设备', '注销账号']) expect(html).not.toContain(hidden)
    const full = draw({ onRename: succeed, onChangePassword: doNothing, rememberPassword: true, devices: { status: 'ready', systemLabel: 'Windows', others: [] }, onDeleteAccount: doNothing })
    for (const shown of ['修改昵称', '修改密码', '记住密码', '登录设备', '注销账号']) expect(full).toContain(shown)
  })

  it('keeps a half-typed nickname that was handed back in', () => {
    expect(draw({ onRename: succeed, nameDraft: '陶小' })).toContain('value="陶小"')
  })

  it('cannot save a nickname that is only spaces', () => {
    const save = (nameDraft: string) => draw({ onRename: succeed, nameDraft }).match(/<button[^>]*type="submit"[^>]*>/)?.[0]
    for (const blank of ['', '   ', '\u3000']) expect(save(blank)).toContain('disabled')
    expect(save(' 陶小 ')).not.toContain('disabled')
  })

  it('offers to set a password, and nothing to remember, when there is none', () => {
    const html = draw({ profile: { kind: 'xingmang', name: '陶小铺', username: 'shop', email: 'shop@example.com', hasPassword: false }, onChangePassword: doNothing, rememberPassword: true })
    expect(html).toContain('设置密码')
    expect(html).not.toContain('记住密码')
  })

  it('does not call unread devices an empty list', () => {
    expect(draw({ devices: { status: 'loading' } })).toContain('正在读取')
    const failed = draw({ devices: { status: 'failed' } })
    expect(failed).toContain('登录设备读取失败')
    expect(failed).toContain('重试')
    expect(failed).not.toContain('本机')
  })
})
