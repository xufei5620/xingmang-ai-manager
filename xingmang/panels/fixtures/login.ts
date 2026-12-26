import { buildPasswordMismatchError, deriveUsernameFromEmail, measurePasswordLength } from '../pages/login/login-state'
import type { LoginInitialState, LoginLegalDocument, LoginPageProps, LoginSavedAccount, LoginSite } from '../pages/login/types'

export const previewLegalDocuments: ReadonlyArray<LoginLegalDocument> = [
  {
    id: 'terms',
    title: '用户协议',
    updatedLabel: '更新日期：2026 年 12 月 22 日',
    sections: [
      { heading: '一、服务内容', body: '星芒 AI 提供 AI 工具的安装、配置、对话与创作服务。部分功能由第三方服务商提供，使用时还需遵守其条款。' },
      { heading: '二、账号', body: '请妥善保管账号与密码。发现异常登录时，请立即修改密码并联系客服。' },
      { heading: '三、充值与扣费', body: '余额按实际用量扣减，订阅按月计费。扣费记录可在用量明细中查看。' },
      { heading: '四、使用规范', body: '不得使用本服务生成违法内容，或从事侵犯他人权益的活动。' },
      { heading: '五、生成内容', body: 'AI 生成的内容可能存在错误，用于正式场合前请自行核对。' },
    ],
  },
  {
    id: 'privacy',
    title: '隐私政策',
    updatedLabel: '更新日期：2026 年 12 月 22 日',
    sections: [
      { heading: '一、收集的信息', body: '账号信息、订单记录与服务所需的请求记录。对话与文件保存在本机。' },
      { heading: '二、信息的使用', body: '用于提供服务、计费、排查故障与保障账号安全。' },
      { heading: '三、第三方服务', body: '对话内容会发送至所选 AI 的服务商用于生成回复。' },
      { heading: '四、保存与删除', body: '可随时在设置中清理本机数据，或注销账号。' },
    ],
  },
]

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

const knownDemoEmails = ['alex@example.com', 'shop@example.com']

/** 仅在离线预览与测试中模拟各家登录接口流转，正式界面不内置这些示例结果。 */
export function createPreviewLoginHandlers(options?: {
  readonly site?: LoginSite
  readonly codeLoginEnabled?: boolean
}): Pick<LoginPageProps, 'onSubmit' | 'onVerifyCode' | 'onSendCode' | 'onSelectSavedAccount' | 'onSkipSetPassword'> {
  const site = options?.site ?? 'xingmang'
  const codeLoginEnabled = site === 'xingmang' && Boolean(options?.codeLoginEnabled)
  let pendingCodePurpose: '' | 'fp' = ''

  return {
    onSubmit(payload) {
      if (payload.step === 'in' && payload.mode !== 'pwd') {
        if (payload.mode === 'reg' && knownDemoEmails.includes(payload.identifier)) {
          return {
            nextMode: 'pwd',
            hint: { kind: 'registered', message: '该邮箱已注册，请输入密码登录' },
            error: null,
            focusField: 'pwd',
          }
        }
        if (payload.mode === 'reg' && !codeLoginEnabled) {
          return {
            nextStep: 'new',
            prefillUsername: deriveUsernameFromEmail(payload.identifier),
            error: null,
            startResendCooldown: true,
            focusField: 'c6',
          }
        }
        pendingCodePurpose = ''
        return {
          nextStep: 'code',
          codePurpose: '',
          error: null,
          startResendCooldown: true,
          focusField: 'c6',
        }
      }

      if (payload.step === 'fp') {
        if (!codeLoginEnabled) {
          return {
            nextStep: 'lnk',
            error: null,
            startResendCooldown: true,
            focusField: 'lnk',
          }
        }
        pendingCodePurpose = 'fp'
        return {
          nextStep: 'code',
          codePurpose: 'fp',
          error: null,
          startResendCooldown: true,
          focusField: 'c6',
        }
      }

      if (payload.step === 'in') {
        if (payload.password && measurePasswordLength(payload.password) < 8) {
          return {
            error: buildPasswordMismatchError(site, codeLoginEnabled),
            clearSavedPassword: true,
            focusField: 'pwd',
          }
        }
        return { ok: true, toast: '欢迎回来' }
      }

      if (payload.step === 'bak') {
        return { ok: true, toast: '欢迎回来' }
      }

      if (payload.step === 'npw' || payload.step === 'lnk') {
        return { ok: true, toast: '密码已重置' }
      }

      if (payload.step === 'new') {
        if (!codeLoginEnabled && payload.code === '000000') {
          return { error: { message: '验证码错误，请使用最新邮件中的验证码', field: 'c6' }, focusField: 'c6' }
        }
        return { ok: true, toast: '注册成功' }
      }

      return { ok: true, toast: '欢迎回来' }
    },
    onVerifyCode(nextCode, purpose) {
      if (nextCode === '000000') {
        return { error: { message: '验证码错误，请使用最新邮件中的验证码', field: 'c6' }, focusField: 'c6' }
      }
      if (purpose === 'two-factor') {
        return { ok: true, toast: '欢迎回来' }
      }
      if (purpose === 'reset' || pendingCodePurpose === 'fp') {
        pendingCodePurpose = ''
        return { nextStep: 'npw', focusField: 'npw' }
      }
      if (codeLoginEnabled) {
        return { nextStep: 'new', focusField: 'nm' }
      }
      return { ok: true, toast: '欢迎回来' }
    },
    onSendCode(_email, purpose) {
      return {
        error: null,
        startResendCooldown: true,
        focusField: purpose === 'reset' ? 'lnk' : 'c6',
        toast: '已重新发送，请使用最新邮件',
      }
    },
    onSelectSavedAccount() {
      return { ok: true, toast: '欢迎回来' }
    },
    onSkipSetPassword() {
      return { ok: true, toast: '欢迎回来' }
    },
  }
}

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
