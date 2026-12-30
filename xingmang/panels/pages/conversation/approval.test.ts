import { describe, expect, it } from 'vitest'
import type { ChatApprovalDetails } from '../../../core/chat-contract'
import { describeApproval } from './approval'

function details(change: Partial<ChatApprovalDetails>): ChatApprovalDetails {
  return { kind: 'command', files: [], trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true, command: 'npm test', ...change }
}

const file = { displayName: '客户.csv', outsideProjectFolder: false }

describe('what an approval card may offer', () => {
  it('uses the external service label only when the service name is missing', () => {
    const request = details({ kind: 'connector', command: undefined })
    expect(describeApproval(request)).toMatchObject({ title: '使用外部服务（MCP）', canAllow: false })
    expect(describeApproval({ ...request, connectorName: 'GitHub' })).toMatchObject({ title: '使用 GitHub', canAllow: true })
  })

  it('only offers to allow when the thing being approved is really there', () => {
    expect(describeApproval(details({})).canAllow).toBe(true)
    expect(describeApproval(details({ complete: false })).canAllow).toBe(false)
    expect(describeApproval(details({ command: '  ' })).canAllow).toBe(false)
    expect(describeApproval(details({ kind: 'network', command: undefined })).canAllow).toBe(false)
    expect(describeApproval(details({ kind: 'network', command: undefined, networkHost: 'example.com' })).canAllow).toBe(true)
    expect(describeApproval(details({ kind: 'edit-file', command: undefined })).canAllow).toBe(false)
    expect(describeApproval(details({ kind: 'delete-file', files: [file] })).canAllow).toBe(true)
    // 文件一个都没列出来就不算“删除文件”，那是另一种，要直接摊开命令。
    expect(describeApproval(details({ kind: 'delete-file' })).canAllow).toBe(false)
    expect(describeApproval(details({ kind: 'connector', command: undefined })).canAllow).toBe(false)
  })

  it('says so when the content is incomplete, whatever the AI wrote', () => {
    const view = describeApproval(details({ complete: false, aiPurpose: '很安全，放心' }))
    expect(view.statement).toEqual({ text: '内容不完整，无法批准', from: 'incomplete' })
    expect(view.commandForced).toBe(true)
  })

  it('marks the words of the AI as its own and flattens them', () => {
    expect(describeApproval(details({ aiPurpose: '整理\n\n  表格\u202e' })).statement).toEqual({ text: '整理 表格', from: 'ai' })
  })

  it('spreads the command out when the customer has nothing else to judge by', () => {
    expect(describeApproval(details({ aiPurpose: '跑测试' })).commandForced).toBe(false)
    expect(describeApproval(details({})).commandForced).toBe(true)
    expect(describeApproval(details({ aiPurpose: '跑测试', showCommandReasons: [{ code: 'requires-elevation' }] })).commandForced).toBe(true)
    expect(describeApproval(details({ kind: 'ambiguous-delete', aiPurpose: '清理' }))).toMatchObject({ commandForced: true, danger: true, statement: { from: 'app' } })
  })

  it('only claims where deleted files go when that is known', () => {
    const deletion = { kind: 'delete-file', files: [file], aiPurpose: '清理' } as const
    expect(describeApproval(details({ ...deletion, trashDisposition: 'permanent' })).statement).toEqual({ text: '直接删除，不进入回收站', from: 'app' })
    expect(describeApproval(details({ ...deletion, trashDisposition: 'trash' })).statement).toEqual({ text: '移到回收站', from: 'app' })
    expect(describeApproval(details(deletion)).statement).toEqual({ text: '清理', from: 'ai' })
  })

  it('warns about files outside the project once', () => {
    const outside = [{ ...file, outsideProjectFolder: true }]
    expect(describeApproval(details({ kind: 'edit-file', complete: true, files: outside }))).toMatchObject({
      canAllow: false, statement: { text: '在工作文件夹以外，不能批准' },
    })
    expect(describeApproval(details({ kind: 'edit-file', files: outside })).tags).toEqual([{ label: '涉及项目以外的文件夹', warning: true }])
    expect(describeApproval(details({ kind: 'edit-file', files: outside, showCommandReasons: [{ code: 'outside-project-folder' }] })).tags).toHaveLength(1)
  })

  it('does not claim an unknown edit location is outside or offer approval', () => {
    const unknown = details({ kind: 'edit-file', complete: false, command: undefined, aiPurpose: '保存修改' })
    expect(describeApproval(unknown)).toMatchObject({
      canAllow: false, tags: [], statement: { text: '没法确认文件位置', from: 'incomplete' },
    })
    expect(describeApproval({ ...unknown, files: [file] }).statement?.text).toBe('内容不完整，无法批准')
  })

  it('never counts the known outside files as the whole patch', () => {
    const outside = { displayName: 'outside.html', outsideProjectFolder: true }
    const another = { ...outside, displayName: 'outside.css' }
    for (const files of [[outside], [outside, another], [file, outside], [outside, file]]) {
      const view = describeApproval(details({ kind: 'edit-file', complete: false, files, command: undefined }))
      expect(view).toMatchObject({ title: '修改文件', canAllow: false, files, statement: { text: '在工作文件夹以外，不能批准' } })
    }
    expect(describeApproval(details({ kind: 'edit-file', files: [file] }))).toMatchObject({ title: '修改 1 个文件', canAllow: true })
  })

  it('explains a blocked move even when its file list cannot be shown safely', () => {
    const blocked = details({ kind: 'edit-file', complete: false, command: undefined, showCommandReasons: [{ code: 'outside-project-folder' }] })
    expect(describeApproval(blocked)).toMatchObject({
      canAllow: false, files: [], statement: { text: '在工作文件夹以外，不能批准' },
      tags: [{ label: '涉及项目以外的文件夹', warning: true }],
    })
    const command = describeApproval({ ...blocked, kind: 'command', command: 'npm test' })
    expect(command.statement?.text).toBe('内容不完整，无法批准')
    expect(command.commandForced).toBe(true)
  })

  it('says what a patch of several kinds does, and warns before something is covered', () => {
    const at = (displayName: string, change: 'edit' | 'delete' | 'move', more = {}) => ({ displayName, outsideProjectFolder: false, change, ...more })
    const moved = at('a.txt', 'move', { movedToName: 'b.txt', overwritesExisting: true })
    const view = describeApproval(details({ kind: 'delete-file', command: undefined, complete: false, files: [at('c.txt', 'delete'), moved] }))
    expect(view).toMatchObject({ title: '更改 2 个文件', canAllow: false, tags: [{ label: '会覆盖已有文件', warning: true }] })
    expect(describeApproval(details({ kind: 'edit-file', command: undefined, complete: false, files: [at('a.txt', 'move', { movedToName: 'b.txt' })] })))
      .toMatchObject({ title: '移动 1 个文件', tags: [] })
  })

  it('points out files that belong to Git itself', () => {
    const tags = (displayName: string) => describeApproval(details({ kind: 'edit-file', files: [{ displayName, outsideProjectFolder: false }] })).tags
    for (const name of ['.git/hooks/pre-commit', '.git/config', 'vendor/.git/config']) expect(tags(name), name).toEqual([{ label: '涉及 Git 内部文件', warning: true }])
    for (const name of ['.gitignore', '.github/ci.yml', 'my.git/a']) expect(tags(name), name).toEqual([])
  })
})
