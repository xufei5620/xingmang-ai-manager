import { describe, expect, it } from 'vitest'
import { describeApproval } from './approval-text'
import type { HostedApprovalDetails, HostedChatFileChange, HostedChatWriteTarget } from './hosted-chat-port'
import { plainApproval } from './remote-control.test-support'

function describeIt(approval: Partial<HostedApprovalDetails>, extra: {
  readonly writeTargets?: readonly HostedChatWriteTarget[]
  readonly fileChanges?: readonly HostedChatFileChange[]
  readonly maxLength?: number
  readonly provider?: 'codex' | 'claude' | 'dsh'
} = {}) {
  return describeApproval({
    approval: { ...plainApproval, ...approval },
    targets: { writeTargets: extra.writeTargets ?? null, fileChanges: extra.fileChanges ?? extra.writeTargets ?? null }, approvalId: '3', provider: extra.provider ?? 'claude',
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

  it('says when a file is replaced as a whole', () => {
    const files = [{ ...file('a.ts'), overwritesExisting: true as const }, file('b.ts')]
    const view = describeIt({ kind: 'edit-file', files }, {
      writeTargets: [{ absolutePath: 'C:\\work\\a.ts', change: 'modify' }, { absolutePath: 'C:\\work\\b.ts', change: 'modify' }],
    })
    expect(view.allowable).toBe(true)
    expect(view.body).toContain('覆盖已有的 a.ts\n修改 b.ts')
  })

  it('says in which folder a command runs, or refuses if that cannot be shown', () => {
    for (const kind of ['command', 'network'] as const) {
      const online = kind === 'network' ? { networkHost: 'example.com' } : {}
      expect(describeIt({ kind, ...online, folderName: 'packages/web' })).toMatchObject({ allowable: true, body: expect.stringContaining('在这个文件夹里运行：packages/web\n') })
      expect(describeIt({ kind, ...online, folderName: 'packages/web\u202e' })).toMatchObject({ allowable: false, body: expect.stringContaining('运行命令的文件夹在手机上显示不全') })
    }
    expect(describeIt({}).body).not.toContain('在这个文件夹里运行')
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

  it('shows several files when every one of them is really going to be written', () => {
    const view = describeIt({ kind: 'edit-file', files: [file('src/a.ts'), file('b.ts')] }, {
      writeTargets: [{ absolutePath: 'C:\\work\\b.ts', change: 'create' }, { absolutePath: 'C:\\work\\src\\a.ts', change: 'modify' }],
    })
    expect(view.allowable).toBe(true)
    expect(view.body).toContain('修改 src/a.ts\n新建 b.ts')
  })

  it('marks files outside the project folder and says where they are', () => {
    const files = [file('a.ts'), file('b.ts', true)]
    const writeTargets = [{ absolutePath: 'C:\\work\\a.ts', change: 'modify' }, { absolutePath: 'D:\\notes\\b.ts', change: 'modify' }] as const
    const view = describeIt({ kind: 'edit-file', folderName: 'notes', files }, { writeTargets })
    expect(view.allowable).toBe(true)
    expect(view.body).toMatch(/a\.ts\n注意，不在项目文件夹里（notes）：\n修改 b\.ts/)
    expect(describeIt({ kind: 'edit-file', files }, { writeTargets })).toMatchObject({ allowable: false, body: expect.stringContaining('没有写清在哪个文件夹') })
  })

  it('shows the whole command that wants to go online', () => {
    const view = describeIt({ kind: 'network', networkHost: 'registry.npmjs.org', command: 'npm install left-pad --save-exact' })
    expect(view.allowable).toBe(true)
    expect(view.body).toContain('网站：registry.npmjs.org')
    expect(view.body).toContain('命令原文：\nnpm install left-pad --save-exact')
    expect(view.text).toContain('请求运行一条要访问网站的命令（第 3 条）')
  })

  it('warns about a command nobody can make out, and still shows all of it', () => {
    const view = describeIt({ command: 'x.exe /q', showCommandReasons: [{ code: 'unrecognized-command' } as never] })
    expect(view).toMatchObject({ allowable: true })
    expect(view.body).toContain('看不出这条命令会做什么')
    expect(view.body).toContain('x.exe /q')
  })
})

describe('what can only be refused on the phone', () => {
  it.each<[string, Partial<HostedApprovalDetails>]>([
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

  // 电脑上也只收「拒绝」的，不叫客户去电脑上处理；说得出为什么的先说为什么。
  it.each<[string, Partial<HostedApprovalDetails>, string]>([
    ['nothing else to say', {}, '内容不完整'],
    ['administrator rights', { showCommandReasons: [{ code: 'requires-elevation' }] }, '需要管理员权限'],
    ['a place outside the project', { showCommandReasons: [{ code: 'missing-purpose' }, { code: 'outside-project-folder' }] }, '命令会用到项目文件夹以外的位置'],
    ['an unclear deletion', { kind: 'ambiguous-delete', showCommandReasons: [{ code: 'ambiguous-delete' }] }, '不能确定会删除哪些文件'],
    ['a permanent deletion', { kind: 'delete-file', trashDisposition: 'permanent', files: [file('docs/a.md')] }, '会永久删除，不能恢复'],
    ['a deletion of unknown kind', { kind: 'delete-file', files: [file('docs/a.md')] }, '不能确定删除后还能不能恢复'],
  ])('says that incomplete content can only be refused, and why: %s', (_name, approval, reason) => {
    const view = describeIt({ ...approval, complete: false })
    expect(view).toMatchObject({ allowable: false, place: 'nowhere' })
    expect(view.text).toContain(`${reason}，只能拒绝。\n请回复「拒绝 3」。`)
    expect(view.text).not.toContain('电脑')
    if (approval.files) expect(view.text).toContain('删除 a.md')
  })

  const write = (absolutePath: string): HostedChatWriteTarget => ({ absolutePath, change: 'modify' })

  it.each<[string, readonly string[], readonly HostedChatWriteTarget[] | undefined]>([
    ['nobody can tell what will really be written', ['a.ts'], undefined],
    ['the real target has another name', ['a.ts'], [write('C:\\work\\b.ts')]],
    ['the real target is in another folder', ['src/a.ts'], [write('C:\\work\\test\\a.ts')]],
    ['more files are written than listed', ['a.ts'], [write('C:\\work\\a.ts'), write('C:\\work\\b.ts')]],
    ['fewer files are written than listed', ['a.ts', 'b.ts'], [write('C:\\work\\a.ts')]],
    ['one of two names does not match', ['a.ts', 'b.ts'], [write('C:\\work\\a.ts'), write('C:\\work\\c.ts')]],
    ['one target would have to stand for two files', ['a.ts', 'a.ts'], [write('C:\\work\\a.ts'), write('C:\\work\\b.ts')]],
  ])('refuses changed files when %s', (_name, names, writeTargets) => {
    for (const kind of ['edit-file', 'external-folder'] as const) {
      const view = describeIt({ kind, folderName: 'notes', files: names.map((name) => file(name)) }, writeTargets ? { writeTargets } : {})
      expect(view.allowable).toBe(false)
      expect(view.text).toContain('不能确认会改哪些文件')
    }
  })

  it('refuses a command that goes online when the command cannot be shown in full', () => {
    const online = { kind: 'network', networkHost: 'example.com' } as const
    expect(describeIt({ ...online, command: 'curl https://example.com -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456"' }).allowable).toBe(false)
    expect(describeIt({ ...online, command: '' }).allowable).toBe(false)
    expect(describeIt({ ...online, command: `curl ${'x'.repeat(1200)}` }, { maxLength: 1000 })).toMatchObject({ allowable: false, text: expect.not.stringContaining('xxxx') })
  })

  it('names the files of a deletion or a move that can only be refused', () => {
    const fileChanges: HostedChatFileChange[] = [
      { absolutePath: 'C:\\work\\old.md', change: 'delete' }, { absolutePath: 'C:\\work\\draft.md', change: 'move', movedTo: 'C:\\work\\done\\final.md' },
    ]
    const view = describeIt({ kind: 'edit-file', complete: false }, { fileChanges })
    expect(view.allowable).toBe(false)
    expect(view.text).toContain('删除 old.md\n移动 draft.md，新的名字是 final.md\n会删除或移动文件，只能拒绝')
    expect(view.text).not.toContain('C:\\')
    const many = Array.from({ length: 40 }, (_, index): HostedChatFileChange => ({ absolutePath: `C:\\work\\f${index}.md`, change: 'delete' }))
    const long = describeIt({ kind: 'delete-file', complete: false }, { fileChanges: many })
    expect(long.text).toContain('一共 40 个文件')
    expect(long.text).not.toContain('f20.md')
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
