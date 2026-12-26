import { describe, expect, it } from 'vitest'
import { describeApproval } from './approval-text'
import type { HostedApprovalDetails, HostedChatWriteTarget } from './hosted-chat-port'
import { plainApproval } from './remote-control.test-support'

function describeIt(approval: Partial<HostedApprovalDetails>, extra: { readonly writeTargets?: readonly HostedChatWriteTarget[]; readonly maxLength?: number; readonly provider?: 'codex' | 'claude' | 'dsh' } = {}) {
  return describeApproval({
    approval: { ...plainApproval, ...approval }, writeTargets: extra.writeTargets ?? null, approvalId: '3', provider: extra.provider ?? 'claude',
    maxLength: extra.maxLength ?? 4000, options: { secrets: [], homeDirectory: 'C:\\Users\\sample', platform: 'win32' },
  })
}

const file = (displayName: string, outsideProjectFolder = false) => ({ displayName, outsideProjectFolder })

describe('what can be allowed on the phone', () => {
  it('shows a project command in full and names the AI that asked', () => {
    const view = describeIt({ command: 'npm run build -- --mode production', aiPurpose: '打包' })
    expect(view.allowable).toBe(true)
    expect(view.text).toContain('Claude 请求运行命令（第 3 条）')
    expect(view.text).toContain('npm run build -- --mode production')
    expect(view.text).toContain('请回复「同意 3」或「拒绝 3」')
    expect(view.text).not.toContain('Codex')
  })

  it('shows created and changed files', () => {
    const view = describeIt({ kind: 'edit-file', files: [file('a.ts')] }, { writeTargets: [{ absolutePath: 'C:\\work\\a.ts', change: 'create' }] })
    expect(view).toMatchObject({ allowable: true })
    expect(view.body).toContain('新建 a.ts')
    expect(view.body).not.toContain('C:\\work')
  })

  it('lists every file moved to the recycle bin', () => {
    const files = Array.from({ length: 30 }, (_, index) => file(`draft-${index}.md`))
    const view = describeIt({ kind: 'delete-file', trashDisposition: 'trash', files })
    expect(view.allowable).toBe(true)
    for (const { displayName } of files) expect(view.body).toContain(displayName)
  })

  it('writes out the site to visit', () => {
    const view = describeIt({ kind: 'network', networkHost: 'registry.npmjs.org' })
    expect(view).toMatchObject({ allowable: true })
    expect(view.body).toContain('registry.npmjs.org')
  })

  it('marks files outside the project folder', () => {
    const view = describeIt({ kind: 'edit-file', files: [file('a.ts'), file('b.ts', true)] })
    expect(view.allowable).toBe(true)
    expect(view.body).toMatch(/a\.ts\n注意，不在项目文件夹里：\nb\.ts/)
  })
})

describe('what can only be refused on the phone', () => {
  it.each<[string, Partial<HostedApprovalDetails>]>([
    ['incomplete content', { complete: false }],
    ['administrator rights', { showCommandReasons: [{ code: 'requires-elevation' }] }],
    ['permanent deletion', { kind: 'delete-file', trashDisposition: 'permanent', files: [file('a.md')] }],
    ['a command that deletes for good', { command: 'del a.md', trashDisposition: 'permanent' }],
    ['deletion of unknown kind', { kind: 'delete-file', trashDisposition: 'unknown', files: [file('a.md')] }],
    ['an unclear deletion', { kind: 'ambiguous-delete' }],
    ['a command that may delete', { showCommandReasons: [{ code: 'ambiguous-delete' }] }],
    ['a command reaching outside the project', { showCommandReasons: [{ code: 'outside-project-folder' }] }],
    ['a connector or computer control', { kind: 'connector' }],
    ['an unknown kind', { kind: 'other' }],
    ['a missing command', { command: undefined }],
    ['a command with hidden characters', { command: 'npm test\u202e' }],
    ['a command carrying a key', { command: 'set KEY=sk-abcdefghijklmnopqrstuvwxyz123456' }],
    ['files without names', { kind: 'edit-file', files: [] }],
    ['a missing site', { kind: 'network' }],
    ['a site that is not a plain host', { kind: 'network', networkHost: 'example.com/@evil' }],
  ])('refuses %s', (_name, approval) => {
    const view = describeIt(approval)
    expect(view.allowable).toBe(false)
    expect(view.text).toContain('不能在手机上同意')
    expect(view.text).toContain('拒绝 3')
    expect(view.text).not.toContain('回复「同意 3」')
  })

  it('refuses a file whose real target has another name', () => {
    const view = describeIt({ kind: 'edit-file', files: [file('a.ts')] }, { writeTargets: [{ absolutePath: 'C:\\work\\b.ts', change: 'modify' }] })
    expect(view.allowable).toBe(false)
  })

  it('never cuts a long command short to make it fit', () => {
    const command = `node ${'x'.repeat(1200)}`
    const view = describeIt({ command }, { maxLength: 1000 })
    expect(view.allowable).toBe(false)
    expect(view.text).not.toContain('xxxx')
    expect(describeIt({ command }, { maxLength: 4000 }).body).toContain(command)
  })

  it('never cuts a long file list short', () => {
    const files = Array.from({ length: 80 }, (_, index) => file(`a-rather-long-file-name-${index}.md`))
    const view = describeIt({ kind: 'delete-file', trashDisposition: 'trash', files }, { maxLength: 1000 })
    expect(view.allowable).toBe(false)
    expect(view.text).not.toContain('a-rather-long-file-name-0')
  })
})
