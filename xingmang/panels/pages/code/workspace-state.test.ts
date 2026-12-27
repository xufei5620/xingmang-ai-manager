import { describe, expect, it } from 'vitest'
import type { CodeConversation, CodeConversationState, CodeProject } from './types'
import { closeWindow, openProject, openWindow, setWindowView, swapWindows, toggleMaximized, togglePanel, type CodeWorkspaceState } from './workspace-state'

function talk(id: string, state: CodeConversationState = 'done', parentId?: string): CodeConversation {
  return { id, toolId: 'codex', title: id, state, parentId }
}

function projectOf(...conversations: CodeConversation[]): CodeProject {
  return { id: 'p', name: '项目', icon: 'folder', background: '#fff', folderLabel: '项目', conversations }
}

function stateOf(windowIds: string[], rest: Partial<CodeWorkspaceState> = {}): CodeWorkspaceState {
  return { windowIds, views: {}, ...rest }
}

describe('openProject', () => {
  it('shows the main conversation first, then what still needs the customer', () => {
    const project = projectOf(talk('child', 'approval', 'main'), talk('main', 'running'), talk('old'))
    expect(openProject(project).windowIds).toEqual(['main', 'child'])
  })

  it('shows a single conversation when everything is finished, and none for a new project', () => {
    expect(openProject(projectOf(talk('a'), talk('b'))).windowIds).toEqual(['a'])
    expect(openProject(projectOf()).windowIds).toEqual([])
  })
})

describe('openWindow', () => {
  const conversations = [talk('main'), talk('busy', 'running'), talk('done-1'), talk('done-2'), talk('new')]

  it('only selects a conversation that is already on screen', () => {
    const next = openWindow(stateOf(['main', 'busy'], { focusedId: 'main' }), 'busy', { slots: 4, conversations })
    expect(next.windowIds).toEqual(['main', 'busy'])
    expect(next.focusedId).toBe('busy')
  })

  it('makes room by closing a finished one, never the main, the selected or a running one', () => {
    const next = openWindow(stateOf(['main', 'busy', 'done-1', 'done-2'], { focusedId: 'done-2' }), 'new', { slots: 4, conversations })
    expect(next.windowIds).toEqual(['main', 'busy', 'done-2', 'new'])
  })

  it('swaps with the selected window when it was folded away or nothing could make room', () => {
    const folded = openWindow(stateOf(['main', 'busy', 'done-1'], { focusedId: 'busy' }), 'done-1', { slots: 2, conversations })
    expect(folded.windowIds).toEqual(['main', 'done-1', 'busy'])
    const full = openWindow(stateOf(['main', 'busy'], { focusedId: 'main' }), 'new', { slots: 2, conversations })
    expect(full.windowIds).toEqual(['new', 'busy', 'main'])
    expect(full.focusedId).toBe('new')
  })

  it('keeps the maximized view when switching between open windows and leaves it for a new one', () => {
    const maximized = stateOf(['main', 'busy'], { maximizedId: 'main' })
    expect(openWindow(maximized, 'busy', { slots: 4, conversations }).maximizedId).toBe('busy')
    expect(openWindow(maximized, 'new', { slots: 4, conversations }).maximizedId).toBeUndefined()
  })

  it('never lists a conversation twice', () => {
    let state = stateOf([])
    for (const id of ['main', 'new', 'busy', 'main', 'done-1', 'done-2', 'new', 'busy']) {
      state = openWindow(state, id, { slots: 2, conversations })
      expect(new Set(state.windowIds).size).toBe(state.windowIds.length)
      expect(state.windowIds.slice(0, 2)).toContain(id)
    }
  })
})

describe('the other window actions', () => {
  it('forgets the selection and the maximized view of a closed window only', () => {
    const state = stateOf(['a', 'b'], { focusedId: 'a', maximizedId: 'a' })
    expect(closeWindow(state, 'a')).toMatchObject({ windowIds: ['b'], focusedId: undefined, maximizedId: undefined })
    expect(closeWindow(state, 'b')).toMatchObject({ windowIds: ['a'], focusedId: 'a', maximizedId: 'a' })
  })

  it('swaps, maximizes, switches the view and toggles the panel without changing the state it was given', () => {
    const state = Object.freeze(stateOf(['a', 'b'], { panelFull: true }))
    expect(swapWindows(state, 'a', 'b').windowIds).toEqual(['b', 'a'])
    expect(toggleMaximized(toggleMaximized(state, 'a'), 'a').maximizedId).toBeUndefined()
    expect(setWindowView(state, 'b', 'terminal')).toMatchObject({ views: { b: 'terminal' }, focusedId: 'b' })
    expect(togglePanel(state, 'changes')).toMatchObject({ panel: 'changes', panelFull: false })
    expect(togglePanel(togglePanel(state, 'changes'), 'changes').panel).toBeUndefined()
    expect(state.windowIds).toEqual(['a', 'b'])
  })
})
