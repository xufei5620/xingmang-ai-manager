import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginFixtures } from '../../fixtures/login'
import { savedPasswordMask } from '../../ui/Field'
import { buildLegacyTwoFactorError } from './login-state'
import type { LoginPageProps } from './types'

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

interface ElementProps {
  children?: ReactNode
  type?: string
  value?: string
  label?: string
  disabled?: boolean
  onClick?(): void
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
    let resolveSubmit: (() => void) | undefined
    const onSubmit = vi.fn(
      () => new Promise<void>((resolve) => {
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

    // Re-render while in-flight -> button disabled and busy label shown; second submit is ignored.
    tree = renderWithHooks({
      initialState: { step: 'in', mode: 'pwd', email: 'alex@example.com', previewDraftDots: 8 },
      onSubmit,
    }, false)
    const busyButton = findElement(tree, (element) => element.type === 'button' && element.props.type === 'submit')
    expect(busyButton?.props.disabled).toBe(true)
    const busyForm = findElement(tree, (element) => element.type === 'form')
    busyForm?.props.onSubmit?.({ preventDefault() {} })
    busyForm?.props.onSubmit?.({ preventDefault() {} })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    resolveSubmit?.()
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
    }
    let tree = renderWithHooks(props)
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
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

  it('disables back button while busy and lets host onSubmit handle sample emails in registration', async () => {
    let resolveSubmit: (() => void) | undefined
    const onSubmit = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveSubmit = resolve
      }),
    )
    const props: LoginPageProps = {
      initialState: { step: 'fp', email: 'alex@example.com' },
      onSubmit,
    }
    let tree = renderWithHooks(props)
    findElement(tree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    tree = renderWithHooks(props, false)

    const backButton = findElement(
      tree,
      (element) => element.type === 'button' && typeof element.props.className === 'string' && element.props.className.includes('login-back'),
    )
    expect(backButton?.props.disabled).toBe(true)
    backButton?.props.onClick?.()
    tree = renderWithHooks(props, false)
    expect(renderToStaticMarkup(tree)).toContain('找回密码')

    resolveSubmit?.()
    await Promise.resolve()

    const regProps: LoginPageProps = {
      codeLoginEnabled: false,
      initialState: { step: 'in', mode: 'reg', email: 'alex@example.com' },
      onSubmit: vi.fn(async () => undefined),
    }
    const regTree = renderWithHooks(regProps)
    findElement(regTree, (element) => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })
    expect(regProps.onSubmit).toHaveBeenCalledTimes(1)
  })

  it('clears savedPassword when editing email in forgot-password and guards forgot-password link while busy', async () => {
    const onSubmit = vi.fn(async () => undefined)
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
})
