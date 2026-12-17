import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { hasActiveWindowTextSelection, resolveCanvasShortcut } from '../editor/shortcuts'
import { handleCanvasGlobalKeyDown, type CanvasGlobalHotkeyActions, type CanvasGlobalHotkeysOptions } from './useCanvasGlobalHotkeys'

function actions(): CanvasGlobalHotkeyActions {
  return {
    undo: vi.fn(),
    redo: vi.fn(),
    save: vi.fn(),
    load: vi.fn(),
    run: vi.fn(),
    autoLayout: vi.fn(),
    toggleAssetTray: vi.fn(),
    toggleCanvasOverview: vi.fn(),
    toggleQuickInsert: vi.fn(),
    duplicateSelected: vi.fn(),
    groupSelection: vi.fn(),
    ungroupSelection: vi.fn(),
    openNodeSearch: vi.fn(),
    selectAll: vi.fn(),
    deleteSelected: vi.fn(() => true),
  }
}

function options(overrides: Partial<CanvasGlobalHotkeysOptions> = {}): CanvasGlobalHotkeysOptions {
  return {
    active: true,
    blocked: false,
    isBusy: () => false,
    canEdit: () => true,
    isModalOpen: () => false,
    hasTextSelection: () => false,
    actions: actions(),
    ...overrides,
  }
}

describe('useCanvasGlobalHotkeys', () => {
  it('blocks all canvas shortcuts when ProjectCenter is open (active=false)', () => {
    const opts = options({ active: false })
    const keys = [
      { key: 'a' },
      { key: 'z' },
      { key: 's', ctrlKey: true },
      { key: 'f', ctrlKey: true },
      { key: 'Delete' },
      { key: 'Backspace' },
      { key: 'z', ctrlKey: true },
      { key: 'k', metaKey: true },
    ]
    for (const key of keys) {
      const preventDefault = vi.fn()
      expect(handleCanvasGlobalKeyDown({ ...key, preventDefault }, opts)).toBe(false)
      expect(preventDefault).not.toHaveBeenCalled()
    }
    expect(opts.actions.toggleAssetTray).not.toHaveBeenCalled()
    expect(opts.actions.toggleCanvasOverview).not.toHaveBeenCalled()
    expect(opts.actions.save).not.toHaveBeenCalled()
    expect(opts.actions.openNodeSearch).not.toHaveBeenCalled()
    expect(opts.actions.deleteSelected).not.toHaveBeenCalled()
  })

  it('does not hijack Ctrl+C / Cmd+C when a non-empty native text selection is active', () => {
    expect(hasActiveWindowTextSelection(() => ({ toString: () => '选中文本' }))).toBe(true)
    expect(hasActiveWindowTextSelection(() => ({ toString: () => '' }))).toBe(false)
    expect(hasActiveWindowTextSelection(() => ({ isCollapsed: true }))).toBe(false)
    expect(hasActiveWindowTextSelection(() => ({ isCollapsed: false }))).toBe(true)
    expect(hasActiveWindowTextSelection(() => null)).toBe(false)

    expect(resolveCanvasShortcut({ key: 'c', ctrlKey: true }, { hasTextSelection: true })).toBeNull()
    expect(resolveCanvasShortcut({ key: 'c', metaKey: true }, { hasTextSelection: true })).toBeNull()
    expect(resolveCanvasShortcut({ key: 'c', ctrlKey: true }, { hasTextSelection: false })).toBe('copy')

    const opts = options({ hasTextSelection: () => true })
    const preventDefault = vi.fn()
    expect(handleCanvasGlobalKeyDown({ key: 'c', ctrlKey: true, preventDefault }, opts)).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('dispatches canvas shortcuts normally when canvas workspace is active and editable', () => {
    const opts = options()
    const preventDefault = vi.fn()
    expect(handleCanvasGlobalKeyDown({ key: 'a', preventDefault }, opts)).toBe(true)
    expect(opts.actions.toggleAssetTray).toHaveBeenCalledOnce()
    expect(preventDefault).toHaveBeenCalledOnce()

    expect(handleCanvasGlobalKeyDown({ key: 'f', ctrlKey: true, preventDefault }, opts)).toBe(true)
    expect(opts.actions.openNodeSearch).toHaveBeenCalledOnce()

    expect(handleCanvasGlobalKeyDown({ key: 'Delete', preventDefault }, opts)).toBe(true)
    expect(opts.actions.deleteSelected).toHaveBeenCalledOnce()
  })

  it('keeps onCanvasNodeDragStop dependencies fresh and keeps nodes/edges out of registerNodeChangeHandlers deps', () => {
    const appText = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    const source = ts.createSourceFile('App.tsx', appText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

    let dragStopDeps: string[] = []
    let registerHandlersDeps: string[] = []
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'onCanvasNodeDragStop' && node.initializer && ts.isCallExpression(node.initializer)) {
        const deps = node.initializer.arguments[1]
        if (deps && ts.isArrayLiteralExpression(deps)) dragStopDeps = deps.elements.map((entry) => entry.getText(source))
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' && node.arguments[0]?.getText(source).includes('registerNodeChangeHandlers(')) {
        const deps = node.arguments[1]
        if (deps && ts.isArrayLiteralExpression(deps)) registerHandlersDeps = deps.elements.map((entry) => entry.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)

    expect(dragStopDeps).toContain('spliceNodeOntoEdge')
    expect(dragStopDeps).toContain('updateEdgeDropTarget')
    expect(registerHandlersDeps.length).toBeGreaterThan(0)
    expect(registerHandlersDeps).not.toContain('nodes')
    expect(registerHandlersDeps).not.toContain('edges')
  })
})
