import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewLoginHandlers, loginFixtures, previewLegalDocuments } from '../../fixtures/login'
import { savedPasswordMask } from '../../ui/Field'
import { buildLegacyTwoFactorError, buildLoginNetworkError } from './login-state'
import type { LoginActionResult, LoginPageProps } from './types'

interface HookHarness {
  active: boolean
  stateIndex: number
  states: unknown[]
  refIndex: number
  refs: { current: unknown }[]
  idCounter: number
}

const hookHarness = vi.hoisted<HookHarness>(() => ({
  active: false,
  stateIndex: 0,
  states: [],
  refIndex: 0,
  refs: [],
  idCounter: 0,
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!hookHarness.active) return actual.useState(initial)
      const index = hookHarness.stateIndex++
      if (!(index in hookHarness.states)) {
        hookHarness.states[index] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      function setState(next: T | ((prev: T) => T)) {
        const previous = hookHarness.states[index] as T
        hookHarness.states[index] = typeof next === 'function' ? (next as (prev: T) => T)(previous) : next
      }
      return [hookHarness.states[index] as T, setState] as const
    },
    useRef<T>(initial: T) {
      if (!hookHarness.active) return actual.useRef(initial)
      const index = hookHarness.refIndex++
      if (!(index in hookHarness.refs)) hookHarness.refs[index] = { current: initial }
      return hookHarness.refs[index] as { current: T }
    },
    useEffect() {
      if (!hookHarness.active) return actual.useEffect(() => undefined)
    },
    useLayoutEffect() {
      if (!hookHarness.active) return actual.useLayoutEffect(() => undefined)
    },
    useId() {
      if (!hookHarness.active) return actual.useId()
      hookHarness.idCounter += 1
      return `:login-${hookHarness.idCounter}:`
    },
  }
})

const { LoginPage } = await import('./LoginPage')
const { LoginLegalDialog } = await import('./LoginLegalDialog')

interface ElementProps {
  children?: ReactNode
  type?: string
  value?: string
  label?: string
  disabled?: boolean
  onClick?(event?: { detail?: number; preventDefault(): void }): void
  onSubmit?(event: { preventDefault(): void }): void
  onKeyDown?(event: {
    key: string
    keyCode?: number
    shiftKey?: boolean
    currentTarget?: { selectionStart: number | null; selectionEnd: number | null; value: string }
    nativeEvent: { isComposing: boolean; keyCode?: number }
    getModifierState?(key: string): boolean
    preventDefault(): void
  }): void
  onValueChange?(value: string): void
  onClearSavedPassword?(): void
  onChange?(event: { target: { value: string }; nativeEvent: { inputType?: string } }): void
  [key: string]: unknown
}

function expandComponents(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map((child) => expandComponents(child))
  if (!isValidElement<ElementProps>(node)) return node
  if (node.type === LoginLegalDialog) return node
  if (typeof node.type === 'function') {
    const render = node.type as (props: ElementProps) => ReactNode
    return expandComponents(render(node.props))
  }
  if (node.props.children === undefined) return node
  return cloneElement(node, undefined, expandComponents(node.props.children))
}

function findElement(node: ReactNode, predicate: (element: ReactElement<ElementProps>) => boolean): ReactElement<ElementProps> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found) return found
    }
    return null
  }
  if (!isValidElement<ElementProps>(node)) return null
  if (predicate(node)) return node
  return findElement(node.props.children, predicate)
}

function renderWithHooks(props: LoginPageProps, reset = true): ReactNode {
  hookHarness.active = true
  if (reset) {
    hookHarness.states = []
    hookHarness.refs = []
  }
  hookHarness.stateIndex = 0
  hookHarness.refIndex = 0
  hookHarness.idCounter = 0
  return expandComponents(LoginPage(props))
}

afterEach(() => {
  hookHarness.active = false
  hookHarness.stateIndex = 0
  hookHarness.states = []
  hookHarness.refIndex = 0
  hookHarness.refs = []
  hookHarness.idCounter = 0
})

describe('LoginPage', () => {
  it('puts one copyable code beside the current sign-in error with or without a recovery action', () => {
    const cases = [
      { step: 'in', mode: 'pwd', error: { message: '账号或密码错误', problemCode: 'P05-app-auth', action: { kind: 'forgot-password', label: '找回密码' } } },
      { step: 'in', mode: 'pwd', error: { message: '网络未连接', problemCode: 'P05-app-net', highlightBox: false } },
      { step: 'code', codePurpose: '2fa', error: { message: '验证码错误', problemCode: 'P05-app-auth', field: 'c6' } },
      { step: 'bak', error: { message: '备用码错误', problemCode: 'P05-app-auth', field: 'bk' } },
    ] satisfies LoginPageProps['initialState'][]
    for (const initialState of cases) {
      const html = renderToStaticMarkup(<LoginPage initialState={initialState} />)
      expect(html).toContain(initialState.error.message)
      expect(html).toContain(initialState.error.problemCode)
      expect(html.match(/aria-label="复制问题编号"/g)).toHaveLength(1)
      if (initialState.error.action) expect(html).toContain('找回密码')
    }
    expect(renderToStaticMarkup(<LoginPage {...loginFixtures.登录1_网络中断} />)).not.toContain('复制问题编号')
  })

  it('keeps a restored two-factor challenge safe when its origin is no longer known', () => {
    const onReturnToClassic = async () => ({ toast: '正在切回经典界面' })
    for (const step of ['code', 'bak'] as const) {
      const html = renderToStaticMarkup(<LoginPage initialState={{ step, codePurpose: '2fa' }} onReturnToClassic={onReturnToClassic} />)
      expect(html).not.toContain('切回经典界面')
      expect(html).toContain('返回')
    }
    const login = renderToStaticMarkup(<LoginPage initialState={{ step: 'code' }} onReturnToClassic={onReturnToClassic} />)
    expect(login).toContain('切回经典界面')
  })

  it('renders all 26 login batch scenarios with expected headings, labels, and icon-only button labels', () => {
    const keys = Object.keys(loginFixtures)
    expect(keys).toHaveLength(26)

    for (const key of keys) {
      const fixture = loginFixtures[key]
      const dark = key.includes('深色')
      const html = renderToStaticMarkup(<LoginPage {...fixture} dark={dark} />)
      expect(html).toContain('想做什么，交给星芒')
      expect(html).toContain('联系客服')

      // Every icon-only button (no visible text after stripping tags) must carry aria-label.
      const buttons = [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)]
      for (const [, attrs, inner] of buttons) {
        const visibleText = inner.replace(/<[^>]+>/g, '').trim()
        if (!visibleText) {
          expect(attrs).toContain('aria-label=')
        }
      }
    }

    const networkErrorHtml = renderToStaticMarkup(<LoginPage {...loginFixtures.登录1_网络中断} />)
    expect(networkErrorHtml).not.toContain('xm-field-box invalid')
    expect(networkErrorHtml).toContain('role="alert">网络未连接，请检查后重试</div>')

    const typoHtml = renderToStaticMarkup(<LoginPage {...loginFixtures.登录2_注册_邮箱拼写提示} />)
    expect(typoHtml).toContain('xm-field-error info')
    expect(typoHtml).toContain('alex@gmail.com')

    const registeredHtml = renderToStaticMarkup(<LoginPage {...loginFixtures.登录2_注册_邮箱已注册} />)
    expect(registeredHtml).toContain('login-inline-success')
    expect(registeredHtml).toContain('该邮箱已注册，请输入密码登录')

    const unloggedHtml = renderToStaticMarkup(<LoginPage {...loginFixtures.登录2_注册_注册后未登录} />)
    expect(unloggedHtml).toContain('login-inline-success')
    expect(unloggedHtml).toContain('注册成功，登录未完成，请重试')

    const savedOutHtml = renderToStaticMarkup(<LoginPage {...loginFixtures.登录6_退出后} />)
    expect(savedOutHtml).toContain(`value="${savedPasswordMask}"`)
    expect(savedOutHtml).toContain('已保存的账号')
    expect(savedOutHtml).toContain('陶小铺')
    expect(savedOutHtml).not.toContain('显示密码')
  })

  it('keeps xingmang and legacy sites strictly separated and gates code login behind codeLoginEnabled', () => {
    const defaultXingmang = renderToStaticMarkup(<LoginPage {...loginFixtures.登录1_登录} />)
    expect(defaultXingmang).toContain('登录星芒 AI')
    expect(defaultXingmang).not.toContain('历史账号')
    expect(defaultXingmang).not.toContain('验证码登录')
    expect(defaultXingmang).not.toContain('使用验证码登录')

    const codeModeXingmang = renderToStaticMarkup(<LoginPage {...loginFixtures.登录_验证码方式1_登录} />)
    expect(codeModeXingmang).toContain('role="tablist"')
    expect(codeModeXingmang).toContain('验证码登录')
    expect(codeModeXingmang).toContain('密码登录')
    expect(codeModeXingmang).not.toContain('历史账号')

    const legacyHtml = renderToStaticMarkup(
      <LoginPage site="legacy" codeLoginEnabled initialState={{ step: 'new', mode: 'code', email: 'old@example.com' }} />,
    )
    expect(legacyHtml).toContain('登录历史账号')
    expect(legacyHtml).toContain('注册邮箱')
    expect(legacyHtml).toContain('在官网重置密码')
    expect(legacyHtml).not.toContain('验证码登录')
    expect(legacyHtml).not.toContain('还没有账号')
    expect(legacyHtml).not.toContain('忘记密码？')
    // Legacy form must never mention 星芒 (excluding the left backdrop brand artwork wordmark).
    const formPart = legacyHtml.split('<section class="login-panel"')[1] ?? ''
    expect(formPart).not.toContain('星芒')
  })

  it('displays legacy two-factor guidance on the password feedback row with website link and without xingmang wording', async () => {
    const onOpenWebsite = vi.fn()
    const onSubmit = vi.fn(async () => ({ error: buildLegacyTwoFactorError() }))

    let tree = renderWithHooks({
      site: 'legacy',
      initialState: { step: 'in', mode: 'pwd', email: 'old@example.com', previewDraftDots: 8 },
      onSubmit,
      onOpenWebsite,
    })

    const form = findElement(tree, (element) => element.type === 'form')
    expect(form).not.toBeNull()
    form?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    await Promise.resolve()

    tree = renderWithHooks({
      site: 'legacy',
      initialState: { step: 'in', mode: 'pwd', email: 'old@example.com', previewDraftDots: 8 },
      onSubmit,
      onOpenWebsite,
    }, false)

    const errorRow = findElement(tree, (element) => element.props.className === 'xm-field-error' && element.props.role === 'alert')
    expect(errorRow).not.toBeNull()
    const goWebsite = findElement(errorRow, (element) => element.type === 'button')
    expect(goWebsite).not.toBeNull()
    goWebsite?.props.onClick?.()
    expect(onOpenWebsite).toHaveBeenCalledWith('two-factor', 'old@example.com')

    const serialized = renderToStaticMarkup(tree)
    const panelHtml = serialized.split('<section class="login-panel"')[1] ?? ''
    expect(panelHtml).toContain('该账号已开启两步验证，暂不支持软件内输入')
    expect(panelHtml).toContain('去官网登录')
    expect(panelHtml).not.toContain('两步验证</h1')
    expect(panelHtml).not.toContain('星芒')
    expect(panelHtml).not.toContain('xm-field-box invalid')
  })

  it('prevents duplicate submissions while in flight and rejects Enter during IME composition', async () => {
    let resolveSubmit: ((result: LoginActionResult) => void) | undefined
    const onSubmit = vi.fn(
      () => new Promise<LoginActionResult>((resolve) => {
        resolveSubmit = resolve
      }),
    )

    let tree = renderWithHooks({
      initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
      onSubmit,
    })

    const form = findElement(tree, (element) => element.type === 'form')
    let prevented = false
    form?.props.onKeyDown?.({
      key: 'Enter',
      nativeEvent: { isComposing: true, keyCode: 229 },
      preventDefault() { prevented = true },
    })
    expect(prevented).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()

    // Submit once -> enters busy state immediately.
    form?.props.onSubmit?.({ preventDefault() {} })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Re-render while in-flight -> keeps primary styling via busy class + aria-disabled and blocks duplicate submit.
    tree = renderWithHooks({
      initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
      onSubmit,
    }, false)
    const busyButton = findElement(tree, (element) => element.type === 'button' && element.props.type === 'submit')
    expect(busyButton?.props.disabled).toBeUndefined()
    expect(busyButton?.props['aria-disabled']).toBe(true)
    expect(busyButton?.props['aria-busy']).toBe(true)
    expect(String(busyButton?.props.className)).toContain('busy')
    expect(busyButton?.props.children).toBe('正在登录')
    const preventBusyClick = vi.fn()
    busyButton?.props.onClick?.({ preventDefault: preventBusyClick })
    expect(preventBusyClick).toHaveBeenCalledTimes(1)
    const busyForm = findElement(tree, (element) => element.type === 'form')
    busyForm?.props.onSubmit?.({ preventDefault() {} })
    busyForm?.props.onSubmit?.({ preventDefault() {} })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    resolveSubmit?.({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
  })

  it('clears savedPassword when editing password or changing identifier without leaking length', () => {
    const props: LoginPageProps = {
      ...loginFixtures.登录6_退出后,
    }
    let tree = renderWithHooks(props)
    const initialSerialized = renderToStaticMarkup(tree)
    expect(initialSerialized).toContain(`value="${savedPasswordMask}"`)
    expect(initialSerialized).not.toContain('显示密码')

    // Editing email clears savedPassword.
    const emailInput = findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'u')
    emailInput?.props.onChange?.({ target: { value: 'other@example.com' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    const afterEmailEdit = renderToStaticMarkup(tree)
    expect(afterEmailEdit).not.toContain(savedPasswordMask)
    expect(afterEmailEdit).toContain('显示密码')

    // Re-mount savedPassword and verify password field edit clears it too.
    tree = renderWithHooks(props, true)
    const pwdInput = findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'pwd')
    pwdInput?.props.onChange?.({
      target: { value: `${savedPasswordMask}z` },
      nativeEvent: { inputType: 'insertText' },
    })
    tree = renderWithHooks(props, false)
    const afterPwdEdit = renderToStaticMarkup(tree)
    expect(afterPwdEdit).not.toContain(savedPasswordMask)
    expect(afterPwdEdit).toContain('显示密码')
  })

  it('highlights invalid new-password box with aria-invalid and PasswordRule alert without rendering an empty error row', async () => {
    for (const initialState of [
      { step: 'new' as const, email: 'newbie@example.com', code: '3fa92c', username: '新芽', previewDraftDots: 4 },
      { step: 'npw' as const, email: 'newbie@example.com', previewDraftDots: 4 },
      { step: 'lnk' as const, email: 'alex@example.com', resetToken: '9f2c4be1a07d4c8e', previewDraftDots: 4 },
    ]) {
      const props: LoginPageProps = { initialState }
      let tree = renderWithHooks(props)
      const form = findElement(tree, (element) => element.type === 'form')
      form?.props.onSubmit?.({ preventDefault() {} })
      await Promise.resolve()
      tree = renderWithHooks(props, false)
      const html = renderToStaticMarkup(tree)

      expect(html).toContain('xm-field-box invalid')
      expect(html).toContain('aria-invalid="true"')
      expect(html).toContain('login-password-rule" role="alert"')
      expect(html).not.toContain('<div class="xm-field-error" id=')
    }

    // Empty newPassword must still display an explicit Chinese prompt.
    const emptyNewProps: LoginPageProps = {
      initialState: { step: 'new', email: 'newbie@example.com', code: '3fa92c', username: '新芽' },
    }
    let emptyTree = renderWithHooks(emptyNewProps)
    findElement(emptyTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    emptyTree = renderWithHooks(emptyNewProps, false)
    expect(renderToStaticMarkup(emptyTree)).toContain('请设置密码')
  })

  it('surfaces form-wide errors across emailOnly, fp, bak, and new while preserving highlightBox and action', async () => {
    const scenarios: LoginPageProps[] = [
      { codeLoginEnabled: true, initialState: { step: 'in', mode: 'code', email: 'alex@example.com' } },
      { codeLoginEnabled: false, initialState: { step: 'in', mode: 'reg', email: 'alex@example.com' } },
      { initialState: { step: 'fp', email: 'alex@example.com' } },
      { initialState: { step: 'bak', email: 'alex@example.com' } },
      { codeLoginEnabled: false, initialState: { step: 'new', email: 'alex@example.com', code: '3fa92c', username: '新芽', previewDraftDots: 9 } },
      { codeLoginEnabled: true, initialState: { step: 'new', email: 'alex@example.com', username: '新芽' } },
    ]

    for (const scenario of scenarios) {
      const props: LoginPageProps = {
        ...scenario,
        onSubmit: async () => ({
          error: {
            message: '网络未连接，请检查后重试',
            highlightBox: false,
            action: { kind: 'forgot-password', label: '重试引导' },
          },
        }),
      }
      let tree = renderWithHooks(props)
      const bkInput = findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'bk')
      if (bkInput) {
        bkInput.props.onChange?.({ target: { value: 'BACKUP-1234' }, nativeEvent: { inputType: 'insertText' } })
        tree = renderWithHooks(props, false)
      }
      findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
      await Promise.resolve()
      await Promise.resolve()
      tree = renderWithHooks(props, false)
      const html = renderToStaticMarkup(tree)

      expect(html).toContain('网络未连接，请检查后重试')
      expect(html).toContain('重试引导')
      expect(html).not.toContain('xm-field-box invalid')
    }
  })

  it('does not restore savedPassword after changing email or clearing savedPassword across mode switches', () => {
    const props: LoginPageProps = {
      ...loginFixtures.登录6_退出后,
    }

    // Unedited email keeps savedPassword when toggling reg -> pwd.
    let tree = renderWithHooks(props)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '注册')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '登录')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    expect(renderToStaticMarkup(tree)).toContain(`value="${savedPasswordMask}"`)

    // Changing email permanently clears savedPassword across reg -> pwd toggle even if reverted.
    tree = renderWithHooks(props, true)
    const emailInput = findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'u')
    emailInput?.props.onChange?.({ target: { value: 'other@example.com' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'u')
      ?.props.onChange?.({ target: { value: 'alex@example.com' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '注册')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '登录')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    expect(renderToStaticMarkup(tree)).not.toContain(savedPasswordMask)

    // Clearing savedPassword permanently prevents restoring it on reg -> pwd toggle.
    tree = renderWithHooks(props, true)
    const pwdInput = findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'pwd')
    pwdInput?.props.onChange?.({
      target: { value: savedPasswordMask.slice(0, 7) },
      nativeEvent: { inputType: 'deleteContentBackward' },
    })
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '注册')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && element.props.children === '登录')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    expect(renderToStaticMarkup(tree)).not.toContain(savedPasswordMask)
  })

  it('clears stale resetToken and resetLinkDraft when returning to forgot-password or changing email', async () => {
    const props: LoginPageProps = {
      initialState: { step: 'fp', email: 'alex@example.com' },
      ...createPreviewLoginHandlers(),
    }
    let tree = renderWithHooks(props)
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    await Promise.resolve()
    tree = renderWithHooks(props, false)

    // Paste reset link -> enters "设置新密码" step.
    const textarea = findElement(tree, (element) => element.type === 'textarea' && element.props['data-login-field'] === 'lnk')
    textarea?.props.onChange?.({
      target: { value: 'https://example.com/user/reset?token=abcdef1234567890' },
      nativeEvent: { inputType: 'insertFromPaste' },
    })
    tree = renderWithHooks(props, false)
    expect(renderToStaticMarkup(tree)).toContain('设置新密码')

    // Go back to fp, change email, and re-submit -> must open link paste UI with empty draft.
    findElement(tree, (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'))
      ?.props.onClick?.()
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'u')
      ?.props.onChange?.({ target: { value: 'second@example.com' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    tree = renderWithHooks(props, false)

    const resetHtml = renderToStaticMarkup(tree)
    expect(resetHtml).toContain('重置密码')
    expect(resetHtml).toContain('second@example.com')
    expect(resetHtml).not.toContain('设置新密码')
    expect(resetHtml).toContain('data-login-field="lnk"')
  })

  it('keeps both exits closed from the last digit until the two-factor reply arrives', async () => {
    const onReturnToAccount = vi.fn()
    const onLeaveTwoFactor = vi.fn()
    const onVerifyCode = vi.fn(async (): Promise<LoginActionResult> => ({
      error: { field: 'c6', message: '正在处理，请稍后重试', highlightBox: false },
    }))
    const props: LoginPageProps = {
      initialState: { step: 'code', codePurpose: '2fa' }, returningAccountName: '示例',
      onReturnToAccount, onLeaveTwoFactor, onVerifyCode,
    }
    const exits = (tree: ReactNode) => ['login-return', 'login-back'].map((name) =>
      findElement(tree, (element) => element.type === 'button' && String(element.props.className).includes(name)))
    let tree = renderWithHooks(props)
    const beforeRender = exits(tree)
    findElement(tree, (element) => element.props['data-login-field'] === 'c6')
      ?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
    expect(onVerifyCode).toHaveBeenCalledOnce()
    for (const exit of beforeRender) exit?.props.onClick?.()
    expect(onReturnToAccount).not.toHaveBeenCalled()
    expect(onLeaveTwoFactor).not.toHaveBeenCalled()
    tree = renderWithHooks(props, false)
    for (const exit of exits(tree)) expect(exit?.props.disabled).toBe(true)
    await Promise.resolve()
    tree = renderWithHooks(props, false)
    for (const exit of exits(tree)) expect(exit?.props.disabled).toBeFalsy()
    exits(tree)[0]?.props.onClick?.()
    expect(onReturnToAccount).toHaveBeenCalledOnce()
  })

  it('blocks both return buttons while a two-factor backup code is submitted', () => {
    const tree = renderWithHooks({ initialState: { step: 'bak', codePurpose: '2fa' }, returningAccountName: '示例', submitting: true })
    for (const name of ['login-return', 'login-back']) {
      const button = findElement(tree, (element) => element.type === 'button' && String(element.props.className).includes(name))
      expect(button?.props.disabled).toBe(true)
    }
  })

  it.each(['busy', 'rejected', 'empty'])('offers an explicit two-factor retry without erasing the code (%s)', async (kind) => {
    const onVerifyCode = vi.fn(async (): Promise<LoginActionResult> => {
      if (kind === 'rejected') throw new Error('unavailable')
      if (kind === 'empty') return {}
      return { error: { message: '服务繁忙，请稍后重试', field: 'c6', highlightBox: false } }
    })
    const props: LoginPageProps = { initialState: { step: 'code', codePurpose: '2fa' }, onVerifyCode }
    const input = (tree: ReactNode) => findElement(tree, (element) => element.props['data-login-field'] === 'c6')
    let tree = renderWithHooks(props)
    input(tree)?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
    await Promise.resolve()
    tree = renderWithHooks(props, false)
    expect(input(tree)?.props.value).toBe('123456')
    expect(input(tree)?.props['aria-invalid']).toBe(false)
    expect(renderToStaticMarkup(tree)).toContain('重试验证')
    expect(onVerifyCode).toHaveBeenCalledOnce()
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    expect(onVerifyCode).toHaveBeenCalledTimes(2)
    expect(onVerifyCode).toHaveBeenLastCalledWith('123456', 'two-factor')
  })

  it('keeps the two-factor code on a network failure and only retries on explicit submit', async () => {
    const onOpenNetworkSettings = vi.fn()
    const onVerifyCode = vi.fn(async (): Promise<LoginActionResult> => ({ error: { message: '验证码不正确', field: 'c6' } }))
      .mockResolvedValueOnce({ error: buildLoginNetworkError('连接账号服务超时，请检查网络后重试。', 'c6') })
    const props: LoginPageProps = { initialState: { step: 'code', codePurpose: '2fa' }, onVerifyCode, onOpenNetworkSettings }
    const input = (tree: ReactNode) => findElement(tree, (element) => element.props['data-login-field'] === 'c6')
    let tree = renderWithHooks(props)
    input(tree)?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
    await Promise.resolve()
    tree = renderWithHooks(props, false)
    expect(input(tree)?.props.value).toBe('123456')
    expect(input(tree)?.props['aria-invalid']).toBe(false)
    expect(renderToStaticMarkup(tree)).toContain('重试验证')
    // 输入框已满，再按一个数字不该把同一组六位数发第二遍。
    input(tree)?.props.onChange?.({ target: { value: '1234567' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    expect(onVerifyCode).toHaveBeenCalledOnce()
    expect(renderToStaticMarkup(tree)).toContain('重试验证')
    findElement(tree, (element) => element.type === 'button' && renderToStaticMarkup(element).includes('网络设置'))?.props.onClick?.()
    expect(onOpenNetworkSettings).toHaveBeenCalledOnce()
    expect(onVerifyCode).toHaveBeenCalledOnce()
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    expect(onVerifyCode).toHaveBeenCalledTimes(2)
    expect(onVerifyCode).toHaveBeenLastCalledWith('123456', 'two-factor')
    tree = renderWithHooks(props, false)
    expect(input(tree)?.props.value).toBe('')
    expect(renderToStaticMarkup(tree)).not.toContain('重试验证')
  })

  it('ignores the second click of a retry even if the first network failure returned immediately', async () => {
    const error = buildLoginNetworkError('暂时无法连接，请检查网络。', 'c6')
    const onVerifyCode = vi.fn(async () => ({ error }))
    const props: LoginPageProps = { initialState: { step: 'code', codePurpose: '2fa', code: '123456', error }, onVerifyCode }
    let tree = renderWithHooks(props)
    for (const detail of [1, 2, 1]) {
      const retry = findElement(tree, (element) => element.type === 'button' && element.props.type === 'submit')
      expect(retry).not.toBeNull()
      const preventDefault = vi.fn()
      retry?.props.onClick?.({ detail, preventDefault })
      if (!preventDefault.mock.calls.length) findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
      await Promise.resolve()
      tree = renderWithHooks(props, false)
    }
    expect(onVerifyCode).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{ step: 'in', mode: 'pwd' }, true],
    [{ step: 'code', codePurpose: '2fa' }, true],
    [{ step: 'bak' }, true],
    [{ step: 'new' }, true],
    [{ step: 'lnk' }, true],
    [{ step: 'npw' }, true],
    [{ step: 'fp' }, false],
    [{ step: 'in', mode: 'reg' }, false],
    [{ step: 'code' }, false],
  ] as const)('blocks returning only for submissions that can sign in (%j)', (initialState, blocksReturn) => {
    const verifyingCode = initialState.step === 'code'
    const tree = renderWithHooks({ initialState, returningAccountName: '示例', submitting: !verifyingCode, verifyingCode })
    for (const name of ['login-return', 'login-back']) {
      if (name === 'login-back' && (initialState.step === 'in' || initialState.step === 'npw')) continue
      const button = findElement(tree, (element) => element.type === 'button' && String(element.props.className).includes(name))
      expect(button).not.toBeNull()
      expect(Boolean(button?.props.disabled)).toBe(blocksReturn)
    }
  })

  it('keeps back button clickable during in-flight requests, keeps new request lock across late stale completions, and rejects empty host returns', async () => {
    let resolveVerify: ((result: LoginActionResult) => void) | undefined
    let resolveResendSubmit: ((result: LoginActionResult) => void) | undefined
    const onNotify = vi.fn()
    const onVerifyCode = vi.fn(
      () => new Promise<LoginActionResult>((resolve) => {
        resolveVerify = resolve
      }),
    )
    const onSubmit = vi.fn(
      () => new Promise<LoginActionResult>((resolve) => {
        resolveResendSubmit = resolve
      }),
    )
    const raceProps: LoginPageProps = {
      codeLoginEnabled: true,
      initialState: { step: 'code', email: 'alex@example.com' },
      onVerifyCode,
      onSubmit,
      onNotify,
    }
    let raceTree = renderWithHooks(raceProps)
    const codeInput = findElement(raceTree, (element) => element.props['data-login-field'] === 'c6')
    codeInput?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
    raceTree = renderWithHooks(raceProps, false)

    const backButton = findElement(
      raceTree,
      (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'),
    )
    expect(backButton?.props.disabled).toBeUndefined()
    backButton?.props.onClick?.()
    raceTree = renderWithHooks(raceProps, false)
    expect(renderToStaticMarkup(raceTree)).toContain('登录星芒 AI')

    // Re-request verification code while late P1 is still unresolved.
    findElement(raceTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    raceTree = renderWithHooks(raceProps, false)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Late resolution of P1 must neither overwrite page state nor unlock P2's in-flight lock.
    resolveVerify?.({ ok: true, toast: '欢迎回来' })
    await Promise.resolve()
    await Promise.resolve()
    raceTree = renderWithHooks(raceProps, false)
    expect(renderToStaticMarkup(raceTree)).toContain('正在发送')
    expect(onNotify).not.toHaveBeenCalled()

    findElement(raceTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    resolveResendSubmit?.({ nextStep: 'code', startResendCooldown: true })
    await Promise.resolve()
    await Promise.resolve()
    raceTree = renderWithHooks(raceProps, false)
    expect(renderToStaticMarkup(raceTree)).toContain('输入验证码')

    // While host props.verifyingCode is true on the code step, back button remains clickable and returns cleanly.
    const verifyingProps: LoginPageProps = {
      initialState: { step: 'code', email: 'alex@example.com' },
      verifyingCode: true,
    }
    let codeTree = renderWithHooks(verifyingProps)
    const codeBack = findElement(
      codeTree,
      (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'),
    )
    expect(codeBack?.props.disabled).toBeUndefined()
    codeBack?.props.onClick?.()
    codeTree = renderWithHooks(verifyingProps, false)
    const returnedCodeHtml = renderToStaticMarkup(codeTree)
    expect(returnedCodeHtml).toContain('登录星芒 AI')
    const submitAfterCodeBack = findElement(codeTree, (element) => element.type === 'button' && element.props.type === 'submit')
    expect(submitAfterCodeBack?.props['aria-disabled']).toBeUndefined()

    // Host receives sample emails directly in registration and undefined return never simulates success.
    const missingResult: LoginActionResult = JSON.parse('null')
    const emptySubmit = vi.fn(async () => missingResult)
    const emptyNotify = vi.fn()
    const regProps: LoginPageProps = {
      codeLoginEnabled: false,
      initialState: { step: 'in', mode: 'reg', email: 'alex@example.com' },
      onSubmit: emptySubmit,
      onNotify: emptyNotify,
    }
    let regTree = renderWithHooks(regProps)
    findElement(regTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(emptySubmit).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()
    regTree = renderWithHooks(regProps, false)
    const regHtml = renderToStaticMarkup(regTree)
    expect(regHtml).toContain('请求未完成，请重试')
    expect(regHtml).not.toContain('验证码已发送至')
    expect(emptyNotify).not.toHaveBeenCalled()
  })

  it('clears savedPassword when editing email in forgot-password and guards forgot-password link while busy', async () => {
    const onSubmit = vi.fn(async (): Promise<LoginActionResult> => ({ ok: true }))
    const props: LoginPageProps = {
      ...loginFixtures.登录6_退出后,
      onSubmit,
    }
    let tree = renderWithHooks(props)

    // Enter forgot-password, change email, and return -> savedPassword must stay cleared.
    findElement(tree, (element) => element.type === 'button' && element.props.children === '忘记密码？')?.props.onClick?.()
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'input' && element.props['data-login-field'] === 'u')
      ?.props.onChange?.({ target: { value: 'other@example.com' }, nativeEvent: { inputType: 'insertText' } })
    tree = renderWithHooks(props, false)
    findElement(tree, (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'))
      ?.props.onClick?.()
    tree = renderWithHooks(props, false)

    const returnedHtml = renderToStaticMarkup(tree)
    expect(returnedHtml).not.toContain(savedPasswordMask)
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    tree = renderWithHooks(props, false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(renderToStaticMarkup(tree)).toContain('请输入密码')

    // While busy, clicking "忘记密码？" must not clear a non-email username or switch steps.
    const busyProps: LoginPageProps = {
      submitting: true,
      initialState: { step: 'in', mode: 'pwd', email: 'alex', previewDraftDots: 8 },
    }
    let busyTree = renderWithHooks(busyProps)
    const forgotButton = findElement(busyTree, (element) => element.type === 'button' && element.props.children === '忘记密码？')
    expect(forgotButton?.props.disabled).toBe(true)
    forgotButton?.props.onClick?.()
    busyTree = renderWithHooks(busyProps, false)
    const busyHtml = renderToStaticMarkup(busyTree)
    expect(busyHtml).toContain('value="alex"')
    expect(busyHtml).toContain('登录星芒 AI')
    expect(busyHtml).not.toContain('找回密码')
  })

  it('shows platform-aware paste shortcut hints and surfaces callback failures without faking success', async () => {
    const macNotify = vi.fn()
    const macTree = renderWithHooks({
      platform: 'macos',
      initialState: { step: 'lnk', email: 'alex@example.com' },
      onPasteResetLink: async () => '',
      onNotify: macNotify,
    })
    findElement(macTree, (element) => element.type === 'button' && Array.isArray(element.props.children) && element.props.children.includes('粘贴'))?.props.onClick?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(macNotify).toHaveBeenCalledWith('请按 ⌘V 粘贴')

    const winNotify = vi.fn()
    const winTree = renderWithHooks({
      platform: 'windows',
      initialState: { step: 'lnk', email: 'alex@example.com' },
      onPasteResetLink: async () => '',
      onNotify: winNotify,
    })
    findElement(winTree, (element) => element.type === 'button' && Array.isArray(element.props.children) && element.props.children.includes('粘贴'))?.props.onClick?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(winNotify).toHaveBeenCalledWith('请按 Ctrl V 粘贴')

    // Without a host callback the page must not try to read the clipboard itself.
    const readText = vi.fn(async () => 'should never be read')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    try {
      const plainNotify = vi.fn()
      const plainTree = renderWithHooks({
        platform: 'windows',
        initialState: { step: 'lnk', email: 'alex@example.com' },
        onNotify: plainNotify,
      })
      findElement(plainTree, (element) => element.type === 'button' && Array.isArray(element.props.children) && element.props.children.includes('粘贴'))?.props.onClick?.()
      await Promise.resolve()
      await Promise.resolve()
      expect(readText).not.toHaveBeenCalled()
      expect(plainNotify).toHaveBeenCalledWith('请按 Ctrl V 粘贴')
    } finally {
      vi.unstubAllGlobals()
    }

    const missingResult: LoginActionResult = JSON.parse('null')
    const failureCases: Array<{
      readonly props: LoginPageProps
      trigger(tree: ReactNode): void
    }> = [
      {
        props: {
          initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
          onSubmit: async () => {
            throw new Error('fetch failed')
          },
        },
        trigger(tree) {
          findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
        },
      },
      {
        props: {
          initialState: { step: 'code', email: 'alex@example.com' },
          onVerifyCode: async () => missingResult,
        },
        trigger(tree) {
          const codeInput = findElement(tree, (element) => element.props['data-login-field'] === 'c6')
          codeInput?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
        },
      },
      {
        props: {
          initialState: { step: 'code', email: 'alex@example.com', resendCooldownSeconds: 0 },
          onSendCode: async () => {
            throw new Error('发送频率受限')
          },
        },
        trigger(tree) {
          findElement(tree, (element) => element.type === 'button' && element.props.children === '重新发送')?.props.onClick?.()
        },
      },
      {
        props: {
          ...loginFixtures.登录6_退出后,
          onSelectSavedAccount: async () => missingResult,
        },
        trigger(tree) {
          findElement(tree, (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-saved-account'))?.props.onClick?.()
        },
      },
      {
        props: {
          initialState: { step: 'npw', email: 'alex@example.com' },
          onSkipSetPassword: async () => {
            throw new Error('保存会话失败')
          },
        },
        trigger(tree) {
          findElement(tree, (element) => element.type === 'button' && element.props.children === '跳过')?.props.onClick?.()
        },
      },
    ]

    for (const item of failureCases) {
      const notify = vi.fn()
      const propsWithNotify = { ...item.props, onNotify: notify }
      let tree = renderWithHooks(propsWithNotify)
      item.trigger(tree)
      await Promise.resolve()
      await Promise.resolve()
      tree = renderWithHooks(propsWithNotify, false)
      const html = renderToStaticMarkup(tree)
      expect(html).toContain('role="alert"')
      expect(html).toContain('请求未完成，请重试')
      expect(html).not.toContain('xm-field-box invalid')
      expect(notify).not.toHaveBeenCalled()
    }
  })

  it('forwards useSavedPassword, reset verify purpose, website legal fallback, and configurable password bounds', async () => {
    const savedOnSubmit = vi.fn(async (): Promise<LoginActionResult> => ({ ok: true }))
    const savedTree = renderWithHooks({
      ...loginFixtures.登录6_退出后,
      onSubmit: savedOnSubmit,
    })
    findElement(savedTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(savedOnSubmit).toHaveBeenCalledWith(expect.objectContaining({ useSavedPassword: true, password: '' }))

    const typedOnSubmit = vi.fn(async (): Promise<LoginActionResult> => ({ ok: true }))
    const typedTree = renderWithHooks({
      initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
      onSubmit: typedOnSubmit,
    })
    findElement(typedTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(typedOnSubmit).toHaveBeenCalledWith(expect.objectContaining({ useSavedPassword: false }))

    const onVerifyCode = vi.fn(async (): Promise<LoginActionResult> => ({ nextStep: 'npw' }))
    const fpCodeTree = renderWithHooks({
      codeLoginEnabled: true,
      initialState: { step: 'code', codePurpose: 'fp', email: 'alex@example.com' },
      onVerifyCode,
    })
    findElement(fpCodeTree, (element) => element.props['data-login-field'] === 'c6')
      ?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
    expect(onVerifyCode).toHaveBeenCalledWith('123456', 'reset')

    // Without legalDocuments, links open external website and sample dates never render.
    const onOpenWebsite = vi.fn()
    let prodLegalTree = renderWithHooks({
      ...loginFixtures.登录2_注册,
      codeLoginEnabled: true,
      onOpenWebsite,
    })
    expect(renderToStaticMarkup(prodLegalTree)).not.toContain('2026 年 12 月 22 日')
    findElement(prodLegalTree, (element) => element.type === 'button' && element.props.children === '《用户协议》')?.props.onClick?.()
    expect(onOpenWebsite).toHaveBeenCalledWith('terms', 'alex@example.com')
    findElement(prodLegalTree, (element) => element.type === 'button' && element.props.children === '《隐私政策》')?.props.onClick?.()
    expect(onOpenWebsite).toHaveBeenCalledWith('privacy', 'alex@example.com')
    prodLegalTree = renderWithHooks({ ...loginFixtures.登录2_注册, codeLoginEnabled: true, onOpenWebsite }, false)
    expect(findElement(prodLegalTree, (element) => element.type === LoginLegalDialog)).toBeNull()

    // With preview legalDocuments, clicking opens the local legal modal.
    let previewLegalTree = renderWithHooks({
      ...loginFixtures.登录2_注册,
      codeLoginEnabled: true,
      legalDocuments: previewLegalDocuments,
    })
    findElement(previewLegalTree, (element) => element.type === 'button' && element.props.children === '《用户协议》')?.props.onClick?.()
    previewLegalTree = renderWithHooks({ ...loginFixtures.登录2_注册, codeLoginEnabled: true, legalDocuments: previewLegalDocuments }, false)
    const legalDialog = findElement(previewLegalTree, (element) => element.type === LoginLegalDialog)
    expect(legalDialog).not.toBeNull()
    expect(legalDialog?.props.activeId).toBe('terms')
    expect(legalDialog?.props.documents).toBe(previewLegalDocuments)

    // Custom password bounds replace hardcoded 8-20 rule label & validation.
    const boundsSubmit = vi.fn(async (): Promise<LoginActionResult> => ({ ok: true }))
    const boundsHtml = renderToStaticMarkup(
      <LoginPage
        initialState={{ step: 'npw', email: 'alex@example.com', previewDraftDots: 6 }}
        passwordMinLength={6}
        passwordMaxLength={12}
      />,
    )
    expect(boundsHtml).toContain('6–12 个字符')
    const boundsTree = renderWithHooks({
      initialState: { step: 'npw', email: 'alex@example.com', previewDraftDots: 6 },
      passwordMinLength: 6,
      passwordMaxLength: 12,
      onSubmit: boundsSubmit,
    })
    findElement(boundsTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(boundsSubmit).toHaveBeenCalledTimes(1)
  })

  it('scopes busy label and disabled state strictly to the triggered action across resend and skip', async () => {
    // 1. Register details page: clicking "重新发送" updates only the resend link, keeps submit label "注册", and disables other actions.
    let resolveRegResend: ((result: LoginActionResult) => void) | undefined
    const onSubmitReg = vi.fn(async (): Promise<LoginActionResult> => ({ ok: true }))
    const onSendCodeReg = vi.fn(
      () => new Promise<LoginActionResult>((resolve) => {
        resolveRegResend = resolve
      }),
    )
    const regProps: LoginPageProps = {
      codeLoginEnabled: false,
      initialState: {
        step: 'new',
        email: 'newbie@example.com',
        code: '123456',
        username: '新芽',
        previewDraftDots: 9,
        resendCooldownSeconds: 0,
      },
      onSendCode: onSendCodeReg,
      onSubmit: onSubmitReg,
    }
    let regTree = renderWithHooks(regProps)
    const regResendBtn = findElement(regTree, (element) => element.type === 'button' && element.props.children === '重新发送')
    regResendBtn?.props.onClick?.()
    regTree = renderWithHooks(regProps, false)
    const regResendHtml = renderToStaticMarkup(regTree)
    expect(regResendHtml).toContain('正在发送')
    expect(regResendHtml).not.toContain('正在注册')
    const regSubmitBtn = findElement(regTree, (element) => element.type === 'button' && element.props.type === 'submit')
    expect(regSubmitBtn?.props.children).toBe('注册')
    expect(regSubmitBtn?.props.disabled).toBe(true)
    const busyRegResendBtn = findElement(regTree, (element) => element.type === 'button' && element.props.children === '正在发送')
    // Only marked as busy: a real `disabled` would throw away the keyboard focus sitting on it.
    expect(busyRegResendBtn?.props.disabled).toBeUndefined()
    expect(busyRegResendBtn?.props['aria-disabled']).toBe(true)
    busyRegResendBtn?.props.onClick?.()
    expect(onSendCodeReg).toHaveBeenCalledTimes(1)
    const usePwdLink = findElement(regTree, (element) => element.type === 'button' && element.props.children === '使用密码登录')
    expect(usePwdLink?.props.disabled).toBe(true)
    findElement(regTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(onSubmitReg).not.toHaveBeenCalled()
    resolveRegResend?.({ startResendCooldown: true, toast: '已重新发送，请使用最新邮件' })
    await Promise.resolve()
    await Promise.resolve()

    // 2. Code step: clicking "重新发送" does NOT show "正在验证", keeps back button clickable.
    let resolveCodeResend: ((result: LoginActionResult) => void) | undefined
    const codeProps: LoginPageProps = {
      codeLoginEnabled: true,
      initialState: { step: 'code', email: 'alex@example.com', resendCooldownSeconds: 0 },
      onSendCode: () => new Promise<LoginActionResult>((resolve) => {
        resolveCodeResend = resolve
      }),
    }
    let codeTree = renderWithHooks(codeProps)
    findElement(codeTree, (element) => element.type === 'button' && element.props.children === '重新发送')?.props.onClick?.()
    codeTree = renderWithHooks(codeProps, false)
    const codeHtml = renderToStaticMarkup(codeTree)
    expect(codeHtml).toContain('正在发送')
    expect(codeHtml).not.toContain('正在验证')
    const codeBackBtn = findElement(codeTree, (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'))
    expect(codeBackBtn?.props.disabled).toBeUndefined()
    resolveCodeResend?.({ startResendCooldown: true })
    await Promise.resolve()
    await Promise.resolve()

    // 3. Set-new-password step: clicking "跳过" keeps main submit button label "保存并登录" (not "正在保存").
    let resolveSkip: ((result: LoginActionResult) => void) | undefined
    const npwProps: LoginPageProps = {
      initialState: { step: 'npw', email: 'alex@example.com', previewDraftDots: 9 },
      onSkipSetPassword: () => new Promise<LoginActionResult>((resolve) => {
        resolveSkip = resolve
      }),
    }
    let npwTree = renderWithHooks(npwProps)
    findElement(npwTree, (element) => element.type === 'button' && element.props.children === '跳过')?.props.onClick?.()
    npwTree = renderWithHooks(npwProps, false)
    const npwHtml = renderToStaticMarkup(npwTree)
    expect(npwHtml).toContain('正在跳过')
    expect(npwHtml).not.toContain('正在保存')
    const npwSubmitBtn = findElement(npwTree, (element) => element.type === 'button' && element.props.type === 'submit')
    expect(npwSubmitBtn?.props.children).toBe('保存并登录')
    expect(npwSubmitBtn?.props.disabled).toBe(true)
    const busySkipBtn = findElement(npwTree, (element) => element.type === 'button' && element.props.children === '正在跳过')
    expect(busySkipBtn?.props.disabled).toBe(true)
    resolveSkip?.({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
  })

  it('preserves savedPassword across offline and non-highlighted errors and clears only on explicit or pwd box errors', async () => {
    const offlineResponses: LoginActionResult[] = [
      { ok: false, error: { message: '网络未连接，请检查后重试', highlightBox: false } },
      { ok: false, error: { message: '网络未连接，请检查后重试', field: 'pwd', highlightBox: false } },
    ]
    for (const response of offlineResponses) {
      const onSubmit = vi.fn(async (): Promise<LoginActionResult> => response)
      const props: LoginPageProps = { ...loginFixtures.登录6_退出后, onSubmit }
      let tree = renderWithHooks(props)
      findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
      await Promise.resolve()
      await Promise.resolve()
      tree = renderWithHooks(props, false)
      expect(renderToStaticMarkup(tree)).toContain(`value="${savedPasswordMask}"`)
      findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
      expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ useSavedPassword: true }))
    }

    // Throwing callback also preserves savedPassword.
    const throwProps: LoginPageProps = {
      ...loginFixtures.登录6_退出后,
      onSubmit: async () => {
        throw new Error('offline')
      },
    }
    let throwTree = renderWithHooks(throwProps)
    findElement(throwTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    await Promise.resolve()
    throwTree = renderWithHooks(throwProps, false)
    expect(renderToStaticMarkup(throwTree)).toContain(`value="${savedPasswordMask}"`)

    // Highlighted field:'pwd' error clears savedPassword even without clearSavedPassword flag.
    const badPwdProps: LoginPageProps = {
      ...loginFixtures.登录6_退出后,
      onSubmit: async () => ({ error: { message: '已保存的密码不正确，请重新输入', field: 'pwd' } }),
    }
    let badPwdTree = renderWithHooks(badPwdProps)
    findElement(badPwdTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    await Promise.resolve()
    await Promise.resolve()
    badPwdTree = renderWithHooks(badPwdProps, false)
    expect(renderToStaticMarkup(badPwdTree)).not.toContain(savedPasswordMask)
  })

  it('rejects empty {} and detail-less { ok: false } host results and differentiates offline vs generic failure copy', async () => {
    for (const emptyResult of [{}, { ok: false }] satisfies LoginActionResult[]) {
      const cases: Array<{
        readonly props: LoginPageProps
        trigger(tree: ReactNode): void
      }> = [
        {
          props: {
            initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
            onSubmit: async () => emptyResult,
          },
          trigger(tree) {
            findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
          },
        },
        {
          props: {
            initialState: { step: 'code', email: 'alex@example.com' },
            onVerifyCode: async () => emptyResult,
          },
          trigger(tree) {
            findElement(tree, (element) => element.props['data-login-field'] === 'c6')
              ?.props.onChange?.({ target: { value: '123456' }, nativeEvent: { inputType: 'insertText' } })
          },
        },
        {
          props: {
            initialState: { step: 'code', email: 'alex@example.com', resendCooldownSeconds: 0 },
            onSendCode: async () => emptyResult,
          },
          trigger(tree) {
            findElement(tree, (element) => element.type === 'button' && element.props.children === '重新发送')?.props.onClick?.()
          },
        },
        {
          props: {
            ...loginFixtures.登录6_退出后,
            onSelectSavedAccount: async () => emptyResult,
          },
          trigger(tree) {
            findElement(tree, (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-saved-account'))?.props.onClick?.()
          },
        },
        {
          props: {
            initialState: { step: 'npw', email: 'alex@example.com' },
            onSkipSetPassword: async () => emptyResult,
          },
          trigger(tree) {
            findElement(tree, (element) => element.type === 'button' && element.props.children === '跳过')?.props.onClick?.()
          },
        },
      ]

      for (const item of cases) {
        const onNotify = vi.fn()
        const props = { ...item.props, onNotify }
        let tree = renderWithHooks(props)
        item.trigger(tree)
        await Promise.resolve()
        await Promise.resolve()
        tree = renderWithHooks(props, false)
        const html = renderToStaticMarkup(tree)
        expect(html).toContain('role="alert"')
        expect(html).toContain('请求未完成，请重试')
        expect(html).not.toContain('xm-field-box invalid')
        expect(onNotify).not.toHaveBeenCalled()
      }
    }

    vi.stubGlobal('navigator', { onLine: false })
    try {
      const offlineProps: LoginPageProps = {
        initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
        onSubmit: async () => {
          throw new Error('net::ERR_INTERNET_DISCONNECTED')
        },
      }
      let offlineTree = renderWithHooks(offlineProps)
      findElement(offlineTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
      await Promise.resolve()
      await Promise.resolve()
      offlineTree = renderWithHooks(offlineProps, false)
      const offlineHtml = renderToStaticMarkup(offlineTree)
      expect(offlineHtml).toContain('网络未连接，请检查后重试')
      expect(offlineHtml).not.toContain('xm-field-box invalid')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
