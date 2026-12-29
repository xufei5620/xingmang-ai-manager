import { SignedOutShell } from '../../app/SignedOutShell'
import { createPreviewLoginHandlers, loginFixtures, previewLegalDocuments, type LoginFixtureConfig } from '../../fixtures/login'
import { LoginPage } from '../../pages/login/LoginPage'
import type { LoginActionResult } from '../../pages/login/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function LoginPreview({ login, context }: { login: LoginFixtureConfig; context: PreviewContext }) {
  const { platform, theme, windowActions, toast, onToastDismiss, notify } = context
  const handlers = createPreviewLoginHandlers({ site: login.site, codeLoginEnabled: login.codeLoginEnabled })
  /** 登录成功先让小鸟高兴一下，再进首页，提示条跟着过去。 */
  async function enter(answer: LoginActionResult | Promise<LoginActionResult> = {}): Promise<LoginActionResult> {
    const result = await answer
    if (result.ok) window.setTimeout(() => context.restart('', result.toast === undefined ? undefined : { text: result.toast }), 900)
    return result
  }
  return (
    <SignedOutShell platform={platform} theme={theme} windowActions={windowActions} toast={toast} onToastDismiss={onToastDismiss}>
      <LoginPage
        {...login}
        platform={platform}
        dark={theme === 'dark'}
        legalDocuments={previewLegalDocuments}
        {...handlers}
        onSubmit={(payload) => enter(handlers.onSubmit?.(payload))}
        onVerifyCode={(code, purpose) => enter(handlers.onVerifyCode?.(code, purpose))}
        onSelectSavedAccount={(accountId) => enter(handlers.onSelectSavedAccount?.(accountId))}
        onSkipSetPassword={() => enter(handlers.onSkipSetPassword?.())}
        onContactSupport={() => notify({ text: '已打开帮助与客服' })}
        onOpenWebsite={() => notify({ text: '已在浏览器中打开' })}
        onNotify={(message) => notify({ text: message })}
      />
    </SignedOutShell>
  )
}

export default definePreviewPage<LoginFixtureConfig>({
  id: 'login',
  place: 'window',
  data: loginFixtures.登录1_登录,
  scenarios: {
    登录1_登录: { data: loginFixtures.登录1_登录 },
    登录1_密码错误: { data: loginFixtures.登录1_密码错误 },
    登录1_网络中断: { data: loginFixtures.登录1_网络中断 },
    登录2_注册: { data: loginFixtures.登录2_注册 },
    登录2_注册_邮箱拼写提示: { data: loginFixtures.登录2_注册_邮箱拼写提示 },
    登录2_注册_邮箱已注册: { data: loginFixtures.登录2_注册_邮箱已注册 },
    登录2_注册_填写信息: { data: loginFixtures.登录2_注册_填写信息 },
    登录2_注册_验证码错误: { data: loginFixtures.登录2_注册_验证码错误 },
    登录2_注册_重新发送: { data: loginFixtures.登录2_注册_重新发送 },
    登录2_注册_注册后未登录: { data: loginFixtures.登录2_注册_注册后未登录 },
    登录3_找回密码: { data: loginFixtures.登录3_找回密码 },
    登录3_粘贴重置链接: { data: loginFixtures.登录3_粘贴重置链接 },
    登录3_重新发送: { data: loginFixtures.登录3_重新发送 },
    登录3_链接已过期: { data: loginFixtures.登录3_链接已过期 },
    登录3_设置新密码: { data: loginFixtures.登录3_设置新密码 },
    登录4_两步验证: { data: loginFixtures.登录4_两步验证 },
    登录5_历史账号: { data: loginFixtures.登录5_历史账号 },
    登录6_退出后: { data: loginFixtures.登录6_退出后 },
    登录6_已保存的密码不正确: { data: loginFixtures.登录6_已保存的密码不正确 },
    登录_深色: { theme: 'dark', data: loginFixtures.登录_深色 },
    登录2_深色: { theme: 'dark', data: loginFixtures.登录2_深色 },
    登录_验证码方式1_登录: { data: loginFixtures.登录_验证码方式1_登录 },
    登录_验证码方式2_输入验证码: { data: loginFixtures.登录_验证码方式2_输入验证码 },
    登录_验证码方式3_验证码错误: { data: loginFixtures.登录_验证码方式3_验证码错误 },
    登录_验证码方式4_首次注册: { data: loginFixtures.登录_验证码方式4_首次注册 },
    登录_验证码方式5_设置新密码: { data: loginFixtures.登录_验证码方式5_设置新密码 },
  },
  draw: (login, context) => <LoginPreview login={login} context={context} />,
})
