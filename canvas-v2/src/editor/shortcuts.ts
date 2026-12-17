export type CanvasShortcut =
  | 'undo' | 'redo' | 'select-all' | 'copy' | 'paste' | 'duplicate'
  | 'delete' | 'save' | 'open' | 'run' | 'group' | 'ungroup' | 'layout' | 'quick-insert'
  | 'toggle-assets' | 'toggle-overview' | 'find-node'

export interface CanvasShortcutEvent {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  defaultPrevented?: boolean
  target?: unknown
}
export interface CanvasShortcutContext {
  modalOpen?: boolean
  /** True when the canvas workspace is not active (for example, while ProjectCenter is displayed). */
  canvasInactive?: boolean
  /** True when the user currently has a non-empty native text selection. */
  hasTextSelection?: boolean
}
export const canvasModalSelector = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'

export function hasActiveWindowTextSelection(
  getSelection?: () => { isCollapsed?: boolean; toString?: () => string } | null,
): boolean {
  const reader = getSelection ?? (typeof window !== 'undefined' ? () => window.getSelection?.() ?? null : undefined)
  const selection = reader?.()
  if (!selection) return false
  const hasCustomToString = typeof selection.toString === 'function' && selection.toString !== Object.prototype.toString
  if (hasCustomToString) return selection.toString!().length > 0
  return selection.isCollapsed === false
}

function isModalTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const closest: unknown = Reflect.get(target, 'closest')
  return typeof closest === 'function' && Boolean(Reflect.apply(closest, target, [canvasModalSelector]))
}

function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const element = target as { tagName?: unknown; isContentEditable?: unknown }
  const tagName = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''
  return element.isContentEditable === true || tagName === 'input' || tagName === 'textarea' || tagName === 'select'
}

export function canvasKeyboardEventBlocked(event: CanvasShortcutEvent, context: CanvasShortcutContext = {}): boolean {
  return Boolean(event.defaultPrevented || context.canvasInactive || context.modalOpen || isModalTarget(event.target))
}

export function resolveCanvasShortcut(event: CanvasShortcutEvent, context: CanvasShortcutContext = {}): CanvasShortcut | null {
  if (canvasKeyboardEventBlocked(event, context) || event.isComposing || event.altKey || isEditableTarget(event.target)) return null
  const modifier = Boolean(event.ctrlKey || event.metaKey)
  const key = event.key.toLowerCase()
  if (!modifier) {
    if (key === 'delete' || key === 'backspace') return 'delete'
    if (event.shiftKey) return null
    if (key === 'a') return 'toggle-assets'
    if (key === 'z') return 'toggle-overview'
    return null
  }
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo'
  if (key === 'y') return 'redo'
  if (key === 'a') return 'select-all'
  if (key === 'c') return context.hasTextSelection ? null : 'copy'
  if (key === 'v') return 'paste'
  if (key === 'd') return 'duplicate'
  if (key === 's') return 'save'
  if (key === 'o') return 'open'
  if (key === 'enter') return 'run'
  if (key === 'g') return event.shiftKey ? 'ungroup' : 'group'
  if (key === 'l') return 'layout'
  if (key === 'k') return 'quick-insert'
  if (key === 'f') return 'find-node'
  return null
}
