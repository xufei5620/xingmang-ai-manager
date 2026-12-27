import { describe, expect, it } from 'vitest'
import { buildConversationTree, childrenOf, isUnfinished, markOf, toPlainLines, tokenizeCode } from './code-view'
import type { CodeConversation } from './types'

function talk(id: string, parentId?: string): CodeConversation {
  return { id, toolId: 'codex', title: id, state: 'done', parentId }
}

describe('buildConversationTree', () => {
  it('puts what was handed out below the conversation that handed it out', () => {
    const rows = buildConversationTree([talk('b', 'a'), talk('a'), talk('c', 'b'), talk('d')])
    expect(rows.map(({ conversation, depth }) => [conversation.id, depth])).toEqual([['a', 0], ['b', 1], ['c', 2], ['d', 0]])
  })

  it('still shows a conversation whose parent is gone, or that ends up in a circle', () => {
    const rows = buildConversationTree([talk('orphan', 'gone'), talk('x', 'y'), talk('y', 'x')])
    expect(rows.map(({ conversation }) => conversation.id).sort()).toEqual(['orphan', 'x', 'y'])
  })

  it('finds the direct children only', () => {
    const conversations = [talk('a'), talk('b', 'a'), talk('c', 'b')]
    expect(childrenOf({ id: 'p', name: 'p', icon: 'folder', background: '', folderLabel: '', conversations }, 'a').map(({ id }) => id)).toEqual(['b'])
  })
})

describe('conversation states', () => {
  it('marks only what is running or needs the customer', () => {
    expect((['answer', 'approval', 'running', 'failed', 'done', 'idle'] as const).map((state) => markOf({ state }))).toEqual(['waiting', 'waiting', 'running', 'failed', undefined, undefined])
    expect((['answer', 'approval', 'running', 'failed', 'done', 'idle'] as const).filter((state) => isUnfinished({ state }))).toEqual(['answer', 'approval', 'running', 'failed'])
  })
})

describe('code lines', () => {
  it('loses no character while coloring', () => {
    for (const line of ['', 'const a = "x" // y', "import x from 'y'", '    return `a${b}`', '"never closed', 'a && b < c > d']) {
      expect(tokenizeCode(line).map(({ text }) => text).join('')).toBe(line)
    }
  })

  it('numbers the lines of a whole file from one', () => {
    expect(toPlainLines('a\n\nb')).toEqual([
      { kind: 'context', number: 1, text: 'a' },
      { kind: 'context', number: 2, text: '' },
      { kind: 'context', number: 3, text: 'b' },
    ])
  })
})
