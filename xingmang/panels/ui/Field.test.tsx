import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
    useId() {
      if (!hookHarness.active) return actual.useId()
      hookHarness.idCounter += 1
      return `:field-${hookHarness.idCounter}:`
    },
  }
})

const { Field, extractSavedPasswordEdit, isSavedPasswordBoundaryDelete, resolveFieldFeedback, savedPasswordMask } = await import('./Field')

function doNothing() {}

function normalizeIds(html: string): string {
  return html.replace(/(\s)(id|for|aria-describedby)="([^"]*)"/g, (_match, space: string, attr: string, value: string) => {
    if (attr === 'aria-describedby') return `${space}aria-describedby=":id:-error"`
    return value.endsWith('-error') ? `${space}${attr}=":id:-error"` : `${space}${attr}=":id:"`
  })
}

interface ElementProps {
  children?: ReactNode
  type?: string
  value?: string
  label?: string
  onClick?(): void
  onMouseDown?(event: { preventDefault(): void }): void
  onChange?(event: { target: { value: string }; nativeEvent: { inputType?: string } }): void
  onKeyDown?(event: {
    key: string
    currentTarget: { selectionStart: number | null; selectionEnd: number | null; value: string }
    nativeEvent: { isComposing: boolean }
    preventDefault(): void
  }): void
  [key: string]: unknown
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

function renderFieldTree(props: Parameters<typeof Field>[0]): ReactNode {
  hookHarness.active = true
  hookHarness.stateIndex = 0
  hookHarness.refIndex = 0
  hookHarness.idCounter = 0
  return Field(props)
}

afterEach(() => {
  hookHarness.active = false
  hookHarness.stateIndex = 0
  hookHarness.states = []
  hookHarness.refIndex = 0
  hookHarness.refs = []
  hookHarness.idCounter = 0
})

describe('Field', () => {
  it('keeps default DOM and attributes completely compatible with the original contract', () => {
    const html = normalizeIds(
      renderToStaticMarkup(
        <Field
          icon="lock"
          label="密码"
          password
          autoComplete="current-password"
          value=""
          action={<button type="button" className="xm-link">忘记密码？</button>}
          onValueChange={doNothing}
        />,
      ),
    )

    expect(html).toContain('<div class="xm-field">')
    expect(html).toContain('<div class="xm-field-label"><label for=":id:">密码</label><button type="button" class="xm-link">忘记密码？</button></div>')
    expect(html).toContain('<div class="xm-field-box">')
    expect(html).toContain('<input id=":id:" type="password" aria-invalid="false" aria-describedby=":id:-error" autoComplete="current-password" value=""/>')
    expect(html).toContain('aria-label="显示密码"')
    expect(html).toContain('<div class="xm-field-error" id=":id:-error" role="alert"></div>')
  })

  it('keeps the exact Field output used by ReloginDialog in both clean and error states', () => {
    const clean = normalizeIds(
      renderToStaticMarkup(
        <Field
          data-autofocus
          password
          icon="lock"
          label="密码"
          autoComplete="current-password"
          value=""
          action={<button type="button" className="xm-link">忘记密码？</button>}
          onValueChange={doNothing}
        />,
      ),
    )
    expect(clean).toMatch(/<div class="xm-field-box"><svg[^>]*>.*<\/svg><input id=":id:" type="password" aria-invalid="false" aria-describedby=":id:-error" data-autofocus="true" autoComplete="current-password" value=""\/><button type="button" class="xm-icon-button" title="显示密码" aria-label="显示密码">.*<\/button><\/div><div class="xm-field-error" id=":id:-error" role="alert"><\/div>/)

    const invalid = normalizeIds(
      renderToStaticMarkup(
        <Field
          data-autofocus
          password
          icon="lock"
          label="密码"
          autoComplete="current-password"
          value="wrong"
          error="密码错误"
          action={<button type="button" className="xm-link">忘记密码？</button>}
          onValueChange={doNothing}
        />,
      ),
    )
    expect(invalid).toContain('<div class="xm-field-box invalid">')
    expect(invalid).toContain('aria-invalid="true"')
    expect(invalid).toContain('<div class="xm-field-error" id=":id:-error" role="alert">密码错误</div>')
  })

  it('supports error, warning, info and loading feedback with inline actions and proper ARIA semantics', () => {
    const errorHtml = renderToStaticMarkup(
      <Field
        icon="mail"
        label="邮箱"
        feedback={{ kind: 'error', content: <>账号或密码错误<button type="button" className="xm-link">找回密码</button></> }}
        onValueChange={doNothing}
      />,
    )
    expect(errorHtml).toContain('<div class="xm-field-box invalid">')
    expect(errorHtml).toContain('aria-invalid="true"')
    expect(errorHtml).toMatch(/<div class="xm-field-error" id="[^"]+" role="alert">账号或密码错误<button type="button" class="xm-link">找回密码<\/button><\/div>/)

    const warningHtml = renderToStaticMarkup(
      <Field
        icon="lock"
        label="密码"
        password
        feedback={{ kind: 'warning', content: '大写锁定已开启' }}
        onValueChange={doNothing}
      />,
    )
    expect(warningHtml).toContain('<div class="xm-field-box">')
    expect(warningHtml).not.toContain('invalid"')
    expect(warningHtml).toContain('aria-invalid="false"')
    expect(warningHtml).toMatch(/<div class="xm-field-error warning" id="[^"]+" role="status">大写锁定已开启<\/div>/)

    const infoHtml = renderToStaticMarkup(
      <Field
        icon="mail"
        label="邮箱"
        feedback={{ kind: 'info', content: <>是否为 <button type="button" className="xm-link">alex@qq.com</button>？</> }}
        onValueChange={doNothing}
      />,
    )
    expect(infoHtml).toContain('<div class="xm-field-box">')
    expect(infoHtml).toContain('aria-invalid="false"')
    expect(infoHtml).toMatch(/<div class="xm-field-error info" id="[^"]+" role="status">是否为 <button type="button" class="xm-link">alex@qq.com<\/button>？<\/div>/)

    const loadingHtml = renderToStaticMarkup(
      <Field
        icon="mail"
        label="邮箱"
        feedback={{ kind: 'loading', content: <>正在校验<a href="#details">查看详情</a></> }}
        onValueChange={doNothing}
      />,
    )
    expect(loadingHtml).toContain('<div class="xm-field-box">')
    expect(loadingHtml).toContain('aria-invalid="false"')
    expect(loadingHtml).toMatch(/<div class="xm-field-error loading" id="[^"]+" role="status">正在校验<a href="#details">查看详情<\/a><\/div>/)

    const precedence = resolveFieldFeedback('密码错误', { kind: 'warning', content: '大写锁定已开启' })
    expect(precedence).toEqual({ kind: 'error', content: '密码错误' })
  })

  it('keeps error alert semantics without highlighting the input box when highlightBox is false', () => {
    const html = renderToStaticMarkup(
      <Field
        icon="lock"
        label="密码"
        password
        value="12345678"
        feedback={{ kind: 'error', content: '网络未连接，请检查后重试', highlightBox: false }}
        onValueChange={doNothing}
      />,
    )
    expect(html).toContain('<div class="xm-field-box">')
    expect(html).not.toContain('xm-field-box invalid')
    expect(html).toContain('aria-invalid="false"')
    expect(html).toMatch(/<div class="xm-field-error" id="[^"]+" role="alert">网络未连接，请检查后重试<\/div>/)
    expect(html).not.toContain('xm-field-error warning')
    expect(html).not.toContain('xm-field-error info')
    expect(html).not.toContain('xm-field-error loading')

    const highlighted = renderToStaticMarkup(
      <Field
        icon="lock"
        label="密码"
        password
        value="1234"
        feedback={{ kind: 'error', content: '账号或密码错误', highlightBox: true }}
        onValueChange={doNothing}
      />,
    )
    expect(highlighted).toContain('<div class="xm-field-box invalid">')
    expect(highlighted).toContain('aria-invalid="true"')
  })

  it('omits the reserved feedback row only when reserveFeedbackSpace is false and there is no feedback', () => {
    const collapsed = renderToStaticMarkup(
      <Field icon="mail" label="邮箱" reserveFeedbackSpace={false} onValueChange={doNothing} />,
    )
    expect(collapsed).not.toContain('xm-field-error')
    expect(collapsed).not.toContain('aria-describedby')

    const withError = renderToStaticMarkup(
      <Field icon="mail" label="邮箱" reserveFeedbackSpace={false} error="请输入邮箱" onValueChange={doNothing} />,
    )
    expect(withError).toContain('xm-field-error')
    expect(withError).toContain('aria-describedby=')
    expect(withError).toContain('请输入邮箱')

    const withInfo = renderToStaticMarkup(
      <Field icon="mail" label="邮箱" reserveFeedbackSpace={false} feedback={{ kind: 'info', content: '提示' }} onValueChange={doNothing} />,
    )
    expect(withInfo).toContain('xm-field-error info')
    expect(withInfo).toContain('role="status"')
  })

  it('hides the reveal toggle when allowReveal is false and toggles visibility otherwise', () => {
    const hiddenReveal = renderToStaticMarkup(
      <Field icon="lock" label="密码" password allowReveal={false} onValueChange={doNothing} />,
    )
    expect(hiddenReveal).toContain('type="password"')
    expect(hiddenReveal).not.toContain('显示密码')
    expect(hiddenReveal).not.toContain('隐藏密码')

    let tree = renderFieldTree({ icon: 'lock', label: '密码', password: true, value: 'secret', onValueChange: doNothing })
    let input = findElement(tree, (element) => element.type === 'input')
    let eyeButton = findElement(tree, (element) => typeof element.props.onClick === 'function')
    expect(input?.props.type).toBe('password')
    expect(eyeButton?.props.label).toBe('显示密码')

    const preventMouseFocusLoss = vi.fn()
    eyeButton?.props.onMouseDown?.({ preventDefault: preventMouseFocusLoss })
    expect(preventMouseFocusLoss).toHaveBeenCalledTimes(1)

    eyeButton?.props.onClick?.()
    tree = renderFieldTree({ icon: 'lock', label: '密码', password: true, value: 'secret', onValueChange: doNothing })
    input = findElement(tree, (element) => element.type === 'input')
    eyeButton = findElement(tree, (element) => typeof element.props.onClick === 'function')
    expect(input?.props.type).toBe('text')
    expect(eyeButton?.props.label).toBe('隐藏密码')
  })

  it('masks savedPassword at a fixed 8-dot length without reveal toggle and clears cleanly on edit', () => {
    expect(savedPasswordMask).toHaveLength(8)

    for (const leakedValue of ['', 'abc', 'very-long-real-password-never-leaked']) {
      const html = renderToStaticMarkup(
        <Field
          icon="lock"
          label="密码"
          password
          allowReveal
          savedPassword
          value={leakedValue}
          defaultValue="ignored"
          onValueChange={doNothing}
        />,
      )
      expect(html).toContain('type="password"')
      expect(html).toContain(`value="${savedPasswordMask}"`)
      expect(html).not.toContain('显示密码')
      expect(html).not.toContain('隐藏密码')
      if (leakedValue) expect(html).not.toContain(leakedValue)
      expect(html).not.toContain('ignored')
    }

    const onClearSavedPassword = vi.fn()
    const onValueChange = vi.fn()
    const tree = renderFieldTree({
      icon: 'lock',
      label: '密码',
      password: true,
      savedPassword: true,
      value: 'secret',
      onClearSavedPassword,
      onValueChange,
    })
    const input = findElement(tree, (element) => element.type === 'input')
    expect(input?.props.type).toBe('password')
    expect(input?.props.value).toBe(savedPasswordMask)

    input?.props.onChange?.({
      target: { value: `${savedPasswordMask}x` },
      nativeEvent: { inputType: 'insertText' },
    })
    expect(onClearSavedPassword).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('x')

    onClearSavedPassword.mockClear()
    onValueChange.mockClear()
    input?.props.onChange?.({
      target: { value: savedPasswordMask.slice(0, 7) },
      nativeEvent: { inputType: 'deleteContentBackward' },
    })
    expect(onClearSavedPassword).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('')

    onClearSavedPassword.mockClear()
    onValueChange.mockClear()
    const preventDefault = vi.fn()
    input?.props.onKeyDown?.({
      key: 'Backspace',
      currentTarget: { selectionStart: 0, selectionEnd: 0, value: savedPasswordMask },
      nativeEvent: { isComposing: false },
      preventDefault,
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(onClearSavedPassword).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('')
  })

  it('extracts newly typed characters and handles boundary deletes accurately in pure helpers', () => {
    expect(extractSavedPasswordEdit(`${savedPasswordMask}a`, 'insertText')).toBe('a')
    expect(extractSavedPasswordEdit(`a${savedPasswordMask}`, 'insertText')).toBe('a')
    expect(extractSavedPasswordEdit(`${savedPasswordMask.slice(0, 3)}ab${savedPasswordMask.slice(3)}`, 'insertText')).toBe('ab')
    expect(extractSavedPasswordEdit('paste-pass', 'insertFromPaste')).toBe('paste-pass')
    expect(extractSavedPasswordEdit(savedPasswordMask.slice(0, 7), 'deleteContentBackward')).toBe('')
    expect(extractSavedPasswordEdit(savedPasswordMask.slice(0, 7), 'deleteContentForward')).toBe('')
    expect(extractSavedPasswordEdit(savedPasswordMask.slice(0, 4), 'deleteByCut')).toBe('')
    expect(extractSavedPasswordEdit(savedPasswordMask.slice(0, 7))).toBe('')

    expect(isSavedPasswordBoundaryDelete('Backspace', 0, 0, 8)).toBe(true)
    expect(isSavedPasswordBoundaryDelete('Delete', 8, 8, 8)).toBe(true)
    expect(isSavedPasswordBoundaryDelete('Backspace', 8, 8, 8)).toBe(false)
    expect(isSavedPasswordBoundaryDelete('Backspace', 0, 8, 8)).toBe(false)
    expect(isSavedPasswordBoundaryDelete('Backspace', 0, 0, 8, true)).toBe(false)
    expect(isSavedPasswordBoundaryDelete('a', 0, 0, 8)).toBe(false)
  })

  it('supports invalid prop to highlight box and mark aria-invalid without rendering an empty error line', () => {
    const html = renderToStaticMarkup(
      <Field
        icon="lock"
        label="新密码"
        password
        invalid
        reserveFeedbackSpace={false}
        value="1234"
        onValueChange={doNothing}
      />,
    )
    expect(html).toContain('xm-field-box invalid')
    expect(html).toContain('aria-invalid="true"')
    expect(html).not.toContain('aria-describedby=')
    expect(html).not.toContain('xm-field-error')
  })
})
