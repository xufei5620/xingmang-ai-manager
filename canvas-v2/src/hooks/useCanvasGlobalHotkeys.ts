import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  hasActiveWindowTextSelection,
  resolveCanvasShortcut,
  type CanvasShortcut,
  type CanvasShortcutEvent,
} from '../editor/shortcuts'

const readonlyAllowedShortcuts = new Set<CanvasShortcut>([
  'save',
  'copy',
  'find-node',
  'select-all',
  'toggle-overview',
  'toggle-assets',
])

export interface CanvasGlobalKeyEvent extends CanvasShortcutEvent {
  preventDefault(): void
}

export interface CanvasGlobalHotkeyActions {
  undo(): void
  redo(): void
  save(): void
  load(): void
  run(): void
  autoLayout(): void
  toggleAssetTray(): void
  toggleCanvasOverview(): void
  toggleQuickInsert(): void
  duplicateSelected(): void
  groupSelection(): void
  ungroupSelection(): void
  openNodeSearch(): void
  selectAll(): void
  /** Returns true if anything was selected and deleted so keydown should preventDefault. */
  deleteSelected(): boolean
}

export interface CanvasGlobalHotkeysOptions {
  /** False while ProjectCenter is displayed over a host-backed workspace. */
  active: boolean
  /** True while a preflight modal or draft action blocks keyboard shortcuts. */
  blocked: boolean
  isBusy(): boolean
  canEdit(): boolean
  isModalOpen(): boolean
  hasTextSelection?(): boolean
  actions: CanvasGlobalHotkeyActions
}

/**
 * Pure dispatcher for global canvas keyboard shortcuts.
 * Returns true when a shortcut was matched (including read-only suppression).
 */
export function handleCanvasGlobalKeyDown(
  event: CanvasGlobalKeyEvent,
  options: CanvasGlobalHotkeysOptions,
): boolean {
  if (!options.active || options.blocked || options.isBusy()) return false
  const hasTextSelection = options.hasTextSelection
    ? options.hasTextSelection()
    : hasActiveWindowTextSelection()
  const shortcut = resolveCanvasShortcut(event, {
    modalOpen: options.isModalOpen(),
    canvasInactive: !options.active,
    hasTextSelection,
  })
  if (!shortcut) return false
  if (!options.canEdit() && !readonlyAllowedShortcuts.has(shortcut)) {
    event.preventDefault()
    return true
  }
  switch (shortcut) {
    case 'undo':
      event.preventDefault()
      options.actions.undo()
      return true
    case 'redo':
      event.preventDefault()
      options.actions.redo()
      return true
    case 'save':
      event.preventDefault()
      options.actions.save()
      return true
    case 'open':
      event.preventDefault()
      options.actions.load()
      return true
    case 'run':
      event.preventDefault()
      options.actions.run()
      return true
    case 'layout':
      event.preventDefault()
      options.actions.autoLayout()
      return true
    case 'toggle-assets':
      event.preventDefault()
      options.actions.toggleAssetTray()
      return true
    case 'toggle-overview':
      event.preventDefault()
      options.actions.toggleCanvasOverview()
      return true
    case 'quick-insert':
      event.preventDefault()
      options.actions.toggleQuickInsert()
      return true
    case 'copy':
    case 'paste':
      // Native copy/paste events provide synchronous clipboard access under the
      // keyboard gesture. Preventing keydown would suppress those events.
      return false
    case 'duplicate':
      event.preventDefault()
      options.actions.duplicateSelected()
      return true
    case 'group':
      event.preventDefault()
      options.actions.groupSelection()
      return true
    case 'ungroup':
      event.preventDefault()
      options.actions.ungroupSelection()
      return true
    case 'find-node':
      event.preventDefault()
      options.actions.openNodeSearch()
      return true
    case 'select-all':
      event.preventDefault()
      options.actions.selectAll()
      return true
    case 'delete':
      if (options.actions.deleteSelected()) {
        event.preventDefault()
        return true
      }
      return false
  }
}

export function useCanvasGlobalHotkeys(options: CanvasGlobalHotkeysOptions): void {
  const optionsRef = useRef(options)
  useLayoutEffect(() => {
    optionsRef.current = options
  }, [options])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleCanvasGlobalKeyDown(event, optionsRef.current)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
