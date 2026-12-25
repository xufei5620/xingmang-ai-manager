import type { LoginInitialState, LoginSavedAccount, LoginSite } from '../pages/login/types'

export interface LoginFixtureConfig {
  readonly site?: LoginSite
  readonly codeLoginEnabled?: boolean
  readonly initialState?: LoginInitialState
  readonly savedAccounts?: ReadonlyArray<LoginSavedAccount>
}

export const savedLoginAccounts: ReadonlyArray<LoginSavedAccount> = [
  {
    id: 'shop',
    name: '陶小铺',
    accountLabel: 'shop@example.com',
    presetBird: 'pink',
  },
]

const defaultEmail = 'alex@example.com'
const registeringEmail = 'xiaoman@example.com'

export const loginFixtures: Readonly<Record<string, LoginFixtureConfig>> = {
  登录1_登录: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      rememberPassword: true,
    },
  },
  登录1_密码错误: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      previewDraftDots: 4,
      rememberPassword: true,
      error: {
        message: '账号或密码错误',
        field: 'pwd',
        action: { label: '找回密码', kind: 'forgot-password' },
      },
      initialFocus: 'pwd',
    },
  },
  登录1_网络中断: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      previewDraftDots: 8,
      rememberPassword: true,
      error: {
        message: '网络未连接，请检查后重试',
        highlightBox: false,
      },
    },
  },
  登录2_注册: {
    initialState: {
      step: 'in',
      mode: 'reg',
      email: defaultEmail,
      initialFocus: 'u',
    },
  },
  登录2_注册_邮箱拼写提示: {
    initialState: {
      step: 'in',
      mode: 'reg',
      email: 'alex@gmial.com',
      initialFocus: 'u',
    },
  },
  登录2_注册_邮箱已注册: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      hint: { kind: 'registered', message: '该邮箱已注册，请输入密码登录' },
      initialFocus: 'pwd',
    },
  },
  登录2_注册_填写信息: {
    initialState: {
      step: 'new',
      email: registeringEmail,
      username: '小满',
      code: '3fa',
      resendCooldownSeconds: 60,
      initialFocus: 'c6',
    },
  },
  登录2_注册_验证码错误: {
    initialState: {
      step: 'new',
      email: registeringEmail,
      username: 'xiaoman',
      code: '',
      resendCooldownSeconds: 60,
      error: {
        message: '验证码错误，请使用最新邮件中的验证码',
        field: 'c6',
      },
      initialFocus: 'c6',
    },
  },
  登录2_注册_重新发送: {
    initialState: {
      step: 'new',
      email: registeringEmail,
      username: '小满',
      code: '',
      resendCooldownSeconds: 0,
      initialFocus: 'c6',
    },
  },
  登录2_注册_注册后未登录: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: registeringEmail,
      previewDraftDots: 9,
      hint: { kind: 'registered-unlogged', message: '注册成功，登录未完成，请重试' },
    },
  },
  登录3_找回密码: {
    initialState: {
      step: 'fp',
      email: defaultEmail,
    },
  },
  登录3_粘贴重置链接: {
    initialState: {
      step: 'lnk',
      email: defaultEmail,
      resendCooldownSeconds: 60,
      initialFocus: 'lnk',
    },
  },
  登录3_重新发送: {
    initialState: {
      step: 'lnk',
      email: defaultEmail,
      resendCooldownSeconds: 0,
      initialFocus: 'lnk',
    },
  },
  登录3_链接已过期: {
    initialState: {
      step: 'lnk',
      email: defaultEmail,
      resendCooldownSeconds: 60,
      error: {
        message: '链接已失效',
        field: 'lnk',
        action: { label: '重新发送', kind: 'resend-code' },
      },
      initialFocus: 'lnk',
    },
  },
  登录3_设置新密码: {
    initialState: {
      step: 'lnk',
      email: defaultEmail,
      resetToken: '9f2c4be1a07d4c8e',
      previewDraftDots: 9,
      initialFocus: 'npw',
    },
  },
  登录4_两步验证: {
    initialState: {
      step: 'code',
      codePurpose: '2fa',
      email: defaultEmail,
      initialFocus: 'c6',
    },
  },
  登录5_历史账号: {
    site: 'legacy',
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: '',
      rememberPassword: true,
    },
  },
  登录6_退出后: {
    savedAccounts: savedLoginAccounts,
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      savedPassword: true,
      rememberPassword: true,
      showSavedAccounts: true,
    },
  },
  登录6_已保存的密码不正确: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      savedPassword: false,
      rememberPassword: true,
      error: {
        message: '已保存的密码不正确，请重新输入',
        field: 'pwd',
      },
      initialFocus: 'pwd',
    },
  },
  登录_深色: {
    initialState: {
      step: 'in',
      mode: 'pwd',
      email: defaultEmail,
      previewDraftDots: 8,
      rememberPassword: true,
    },
  },
  登录2_深色: {
    initialState: {
      step: 'new',
      email: registeringEmail,
      username: 'xiaoman',
      code: '3fa',
      resendCooldownSeconds: 60,
      initialFocus: 'c6',
    },
  },
  登录_验证码方式1_登录: {
    codeLoginEnabled: true,
    initialState: {
      step: 'in',
      mode: 'code',
      email: defaultEmail,
      rememberPassword: true,
    },
  },
  登录_验证码方式2_输入验证码: {
    codeLoginEnabled: true,
    initialState: {
      step: 'code',
      email: defaultEmail,
      code: '3fa',
      resendCooldownSeconds: 60,
      initialFocus: 'c6',
    },
  },
  登录_验证码方式3_验证码错误: {
    codeLoginEnabled: true,
    initialState: {
      step: 'code',
      email: defaultEmail,
      code: '',
      resendCooldownSeconds: 60,
      error: {
        message: '验证码错误，请使用最新邮件中的验证码',
        field: 'c6',
      },
      initialFocus: 'c6',
    },
  },
  登录_验证码方式4_首次注册: {
    codeLoginEnabled: true,
    initialState: {
      step: 'new',
      email: registeringEmail,
      username: '小满',
      inviteCode: null,
      initialFocus: 'nm',
    },
  },
  登录_验证码方式5_设置新密码: {
    codeLoginEnabled: true,
    initialState: {
      step: 'npw',
      email: defaultEmail,
      previewDraftDots: 5,
      initialFocus: 'npw',
    },
  },
}
