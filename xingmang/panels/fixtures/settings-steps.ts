import { useEffect } from 'react'

/** 按读屏名字或字找。画面登记里的 `open` 只会点，要填字、要按键的用这个。 */
export type Step = { click: string } | { fill: string; value: string } | { press: string; keys: ReadonlyArray<string> }

function findTarget(name: string): HTMLElement | undefined {
  const label = (element: Element) => element.getAttribute('aria-label') ?? element.closest('.xm-field')?.querySelector('label')?.textContent ?? (element.id ? document.querySelector(`label[for="${element.id}"]`)?.textContent : undefined)
  // 弹窗后画，在后面；同名的取最上面那一个。
  return [...document.querySelectorAll<HTMLElement>('.xm-app :is(button, input, textarea, [role="group"])')]
    .filter((element) => !element.closest('[inert]') && (label(element) === name || element.textContent?.trim() === name))
    .at(-1)
}

function runStep(step: Step): boolean {
  if ('click' in step) {
    const button = findTarget(step.click)
    button?.click()
    return Boolean(button)
  }
  if ('press' in step) {
    const area = findTarget(step.press)
    if (!area) return false
    const key = step.keys.at(-1) ?? ''
    area.dispatchEvent(new KeyboardEvent('keydown', { key, code: `Key${key}`, ctrlKey: step.keys.includes('Control'), shiftKey: step.keys.includes('Shift'), bubbles: true, cancelable: true }))
    return true
  }
  const field = findTarget(step.fill)
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return false
  // React 只认走原生赋值再发 input 事件的改动。
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, step.value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}

/** 打开画面以后依次点、填、按，做完就停。 */
export function useSteps(steps: ReadonlyArray<Step> | undefined) {
  useEffect(() => {
    let next = 0
    let frame = 0
    function advance() {
      const step = steps?.[next]
      if (!step) return
      if (runStep(step)) next += 1
      frame = requestAnimationFrame(advance)
    }
    frame = requestAnimationFrame(advance)
    return () => cancelAnimationFrame(frame)
  }, [steps])
}
