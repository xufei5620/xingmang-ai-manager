/** 部分输入法在选字结束的按键上只留下 229，跟登录页一样把它交给输入法处理。 */
export function isImeComposing(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing || event.keyCode === 229
}
