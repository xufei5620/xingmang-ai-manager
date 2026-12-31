import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { teamworkSamples } from '../../fixtures/teamwork'
import { UndoDialog } from './FileChanges'
import type { TeamworkFileChange } from './types'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

const { changes: [first, second, third], providers } = teamworkSamples.finished
const warning = '您在命令运行期间自己保存的修改也会一起退回'

function renderUndo(changes: ReadonlyArray<TeamworkFileChange>) {
  return renderToStaticMarkup(<UndoDialog changes={changes} providers={providers} onUndo={() => {}} onClose={() => {}} />)
}

describe('teamwork undo confirmation', () => {
  it('warns once about personal edits when the list includes command changes', () => {
    const html = renderUndo([first, { ...second, byCommand: true }, { ...third, byCommand: true }])
    expect(html).toContain('运行命令期间改动')
    expect(html).toContain('已选 3 项，新建的文件将移到回收站')
    expect(html.match(new RegExp(warning, 'g'))).toEqual([warning])
  })

  it('warns before a manually edited command file is selected and keeps it unchecked', () => {
    const html = renderUndo([{ ...first, byCommand: true, editedByCustomer: true }])
    expect(html).toContain('完成后您修改过此文件')
    expect(html).toContain('已选 0 项')
    expect(html).toContain(warning)
  })

  it.each([
    { scenario: 'ordinary edits only', changes: [first] },
    { scenario: 'an already undone command change', changes: [first, { ...second, byCommand: true, undone: true }] },
    { scenario: 'a blocked command change', changes: [first, { ...third, byCommand: true, blockedReason: '无法撤销' }] },
  ])('omits the warning for $scenario', ({ changes }) => {
    const html = renderUndo(changes)
    expect(html).toContain('已选 1 项')
    expect(html).not.toContain(warning)
  })
})
