import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter } from './fake-adapter.test-support'
import { buildWhitelistedAdapterEvent, createStreamBuffers } from './events'
import { createNativeChatGuard, type NativeChatGuard } from './guard'
import * as safeLocal from '../safe-local-data'
import { CHAT_FILE_CHANGE_SCAN_LIMITS, type ChatDomainEvent, type ChatInteractiveResponseInput } from '../ui-bridge/core/chat-contract'
import type { NativeChatApprovalRequestedEvent, NativeChatQuestionRequestedEvent } from './types'
import { commandReasons } from './service-interactive-commands'
import { createNativeChatPrompts } from './service-interactive'
import { buildNativeApproval } from './service-interactive-approval'

const native = { nativeSessionId: 'internal-session', turnId: 'internal-turn', requestId: 'internal-send' }
const conversationId = 'conversation'
const lease = { siteId: 'xm', userId: 8, sessionRevision: 7 } as const
const permission: NativeChatApprovalRequestedEvent = {
  ...native, type: 'approval-requested', approvalId: 'internal-approval', toolName: 'bash',
  summary: '检查状态', arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'],
}
const question: NativeChatQuestionRequestedEvent = {
  ...native, type: 'question-requested', questionId: 'internal-question', replyAsMessage: true,
  questions: [
    { id: 'private-id', question: '选哪一个？', options: [{ label: '甲', recommended: true }, { label: '乙' }], multiSelect: false },
    { id: '__proto__', question: '请补充', options: [], allowFreeText: true, multiSelect: false, secretInput: true },
  ],
}

function fixture(options: { unattended?: boolean; plans?: boolean; projectPath?: string } = {}) {
  const events: ChatDomainEvent[] = []
  const guard = {
    respondApproval: vi.fn<NativeChatGuard['respondApproval']>(async ({ approvalId, decision }) =>
      ({ ok: true, data: { approvalId, decision, accepted: true } })),
    respondQuestion: vi.fn<NativeChatGuard['respondQuestion']>(async ({ questionId, unanswered }) =>
      ({ ok: true, data: { questionId, unanswered: !!unanswered, accepted: true } })),
  }
  const onChange = vi.fn()
  let current = true
  const prompts = createNativeChatPrompts({
    lease, conversationId, turnId: 'public-turn', guard, projectPath: process.cwd(), ...options,
    isCurrent: () => current, isAccountCurrent: () => current,
    now: () => '2026-12-20T01:00:00Z', emit: event => events.push(event), onChange,
  })
  function ref() {
    return { conversationId, requestId: prompts.pending()!.requestId, sessionRevision: lease.sessionRevision }
  }
  function allow() {
    return { ...ref(), kind: 'permission', decision: 'allow-once' } as const
  }
  return { ...prompts, events, guard, onChange, ref, allow, expire: () => { current = false } }
}

describe('native chat interactive prompts', () => {
  it('exposes only the head, advances once after explicit approval and never leaks native ids', async () => {
    const p = fixture()
    p.add(permission)
    p.add(question)
    expect(p.pending()).toMatchObject({
      kind: 'permission', turnId: 'public-turn', sessionRevision: 7, allowAlwaysSupported: false,
      approval: { kind: 'command', command: 'git status', complete: true, queuePosition: 1, queueTotal: 2 },
    })
    expect(p.guard.respondApproval).not.toHaveBeenCalled()
    expect(p.guard.respondQuestion).not.toHaveBeenCalled()
    expect(p.events.map(e => e.type)).toEqual(['interactive-request-opened'])
    const first = p.allow()
    const delivery = p.respond(first)
    expect(await p.respond(first)).toMatchObject({ ok: false })
    expect(await delivery).toMatchObject({ ok: true, data: { accepted: true, runState: 'awaiting-answer' } })
    expect(p.guard.respondApproval).toHaveBeenCalledExactlyOnceWith({
      nativeSessionId: native.nativeSessionId, turnId: native.turnId, approvalId: permission.approvalId, decision: 'allow-once',
    })
    expect(await p.respond(first)).toMatchObject({ ok: false })
    expect(p.pending()).toMatchObject({ kind: 'question', replyAsMessage: true })
    expect(JSON.stringify(p.events)).not.toMatch(/internal-|private-id|__proto__/)
    expect(await p.respond({ ...p.ref(), kind: 'question', unanswered: true, answers: {} }))
      .toMatchObject({ ok: true, data: { runState: 'running' } })
    expect(p.guard.respondQuestion).toHaveBeenCalledExactlyOnceWith({
      nativeSessionId: native.nativeSessionId, turnId: native.turnId,
      questionId: question.questionId, answers: {}, unanswered: true,
    })
    expect(p.pending()).toBeNull()
    expect(p.events.map(e => e.type)).toEqual([
      'interactive-request-opened', 'interactive-request-resolved', 'interactive-request-opened', 'interactive-request-resolved',
    ])
    expect(p.onChange).toHaveBeenCalled()
  })

  it('says which helper asks, with the same choices as for the main AI', () => {
    const p = fixture()
    p.add({ ...permission, subagentNumber: 2 })
    expect(p.pending()).toMatchObject({
      allowAlwaysSupported: false,
      approval: { command: 'git status', complete: true, subagent: { subagentId: 'public-turn-helper-2', displayName: '帮手 2' } },
    })
  })

  it('rejects long-lived grants, wrong scopes and forged fields without consuming a valid denial', async () => {
    const p = fixture()
    p.add(permission)
    for (const extra of [
      { decision: 'allow-always' }, { decision: 'yes' }, { kind: 'question' }, { kind: 'plan' },
      { conversationId: 'other' }, { requestId: 'other' }, { sessionRevision: 3 },
      { turnId: 'other' }, { nativeSessionId: 'other' }, { complete: true },
    ]) {
      expect(await p.respond({ ...p.allow(), ...extra } as ChatInteractiveResponseInput)).toMatchObject({ ok: false })
    }
    expect(p.guard.respondApproval).not.toHaveBeenCalled()
    expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: true })
    expect(p.guard.respondApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: 'deny' }))
  })

  it('never approves an incomplete, unverified, redirected or truncated scope', async () => {
    for (const fields of [
      { detailsTruncated: true }, { allowedDecisions: ['deny'] as const },
      { arguments: { command: 'git [REDACTED]' } }, { arguments: { command: 'git status', env: { key: '[TRUNCATED]' } } },
      { arguments: { command: 'git status', commandActions: [{ arguments: ['[TRUNCATED]'] }] } },
      { arguments: { command: ['git', '--token', 'do-not-show'] } },
      { arguments: { command: 'git status', availableDecisions: ['acceptForSession', 'decline'] } },
      { toolName: 'edit', arguments: { file_path: 'AGENTS.md', old_string: '[CIRCULAR]' } },
      { arguments: {} }, { toolName: 'edit', arguments: { command: 'git status' } },
      { toolName: 'edit', arguments: { path: '../outside.txt' } },
      { toolName: 'edit', arguments: { path: 'AGENTS.md', file_path: 'other.txt' } },
      { toolName: 'edit', arguments: { path: 'AGENTS.md', files: ['other.txt'] } },
      { toolName: 'delete_file', arguments: { file_path: '*' } },
      { toolName: 'network', arguments: { host: 'example.invalid?secret=hidden' } },
      { toolName: 'network', arguments: { host: 'foo.invalid', url: 'https://bar.invalid/' } },
      { toolName: 'WebFetch', arguments: { url: 'https://user:pass@example.invalid/' } },
      { toolName: 'permissions', arguments: { permissions: { network: { enabled: true } } } },
      { toolName: 'unknown', arguments: { command: 'git status' } },
      { server: 'custom', arguments: { command: 'git status' } },
    ]) {
      const p = fixture()
      p.add({ ...permission, ...fields })
      expect(p.pending()).toMatchObject({ approval: { complete: false } })
      expect(JSON.stringify(p.events)).not.toContain('do-not-show')
      expect(await p.respond(p.allow())).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
      expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: true })
    }
  })

  it('reveals only a verified relative filename or pure network host', async () => {
    const p = fixture()
    p.add({ ...permission, toolName: 'edit', arguments: { file_path: path.join(process.cwd(), 'AGENTS.md'), old_string: 'private-body' } })
    p.add({ ...permission, approvalId: 'net', toolName: 'WebFetch', arguments: { url: 'https://docs.example.invalid/private-body' } })
    expect(p.pending()).toMatchObject({
      approval: { kind: 'edit-file', files: [{ displayName: 'AGENTS.md', outsideProjectFolder: false }], complete: true },
    })
    expect(await p.respond(p.allow())).toMatchObject({ ok: true })
    expect(p.pending()).toMatchObject({
      approval: { kind: 'network', networkHost: 'docs.example.invalid', complete: true, queuePosition: 2, queueTotal: 2 },
    })
    expect(JSON.stringify(p.events)).not.toContain('private-body')
    expect(await p.respond(p.allow())).toMatchObject({ ok: true })
  })

  it('understands a complete command request from Codex, but not one that would run elsewhere', () => {
    const args = {
      kind: 'command', itemId: 'call', startedAtMs: 1, environmentId: 'local', cwd: process.cwd(), command: 'git status',
      commandActions: [{ type: 'unknown', command: 'git status' }], proposedExecpolicyAmendment: ['git', 'status'],
      availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } }, 'cancel'],
    }
    for (const [fields, complete] of [
      [{}, true], [{ environmentId: 'remote' }, false], [{ kind: 'stdin' }, false], [{ cwd: path.dirname(process.cwd()) }, false],
      [{ somethingNew: true }, false],
    ] as const) {
      const p = fixture()
      p.add({ ...permission, toolName: 'commandExecution', actionId: 'call', arguments: { ...args, ...fields } })
      expect(p.pending()).toMatchObject({ approval: { complete } })
      expect(p.awaiting()).toBe('call')
      expect(JSON.stringify(p.pending())).not.toContain('"call"')
      p.close()
      expect(p.awaiting()).toBeUndefined()
    }
  })

  it.each([
    'del /q a.txt', 'rd /s /q build', 'cmd /c "del a.txt"', 'Remove-Item -Recurse build', 'ri build', 'gci *.log | ri', 'Clear-Content a.txt',
    '[System.IO.File]::Delete("a.txt")', "[IO.Directory]::Delete('build', $true)", '(Get-Item a.txt).Delete()', 'find . -name "*.log" -delete',
    'node -e "fs.rmSync(1)"', 'python -c "import shutil; shutil.rmtree(1)"', 'robocopy empty build /MIR', 'rsync -a --delete a/ b/',
    '/usr/bin/bash -lc \'rm -r build\'', 'C:\\tools\\rm.exe a.txt', "r''m a.txt", 'r\\m a.txt',
    'git clean -fdx', 'git -C sub reset --hard', 'git -c a=b checkout -- .', 'git checkout .', 'git checkout -f main', 'git restore a.txt',
    'git stash drop', 'git stash clear', 'git branch -D old', 'git switch --discard-changes main', 'git push --force', 'git.exe rm a.txt',
    'git worktree remove x', 'bash -lc "git clean -fd"',
  ])('recognises that %s deletes or throws away work', command => {
    const p = fixture()
    p.add({ ...permission, arguments: { command, description: '整理一下' } })
    expect(p.pending()).toMatchObject({ approval: { complete: false, showCommandReasons: expect.arrayContaining([{ code: 'ambiguous-delete' }]) } })
  })

  it.each([
    'sudo rm -r build', 'xargs -0 rm', 'npx rimraf build', 'yarn rimraf build', 'env A=1 rm a.txt', 'A=1 rm a.txt', 'cd src && rm a.txt', 'if true; then rm a.txt; fi',
    'cmd.exe /c del a.txt', 'powershell -Command "Remove-Item a.txt"', 'gci | % { ri $_ }', 'mkfs.ext4 /dev/x', 'echo `rm a.txt`', 'echo $(rm a.txt)',
  ])('finds the deletion in %s', command => {
    expect(commandReasons(command, '整理一下')).toContainEqual({ code: 'ambiguous-delete' })
  })

  it.each([
    'cd packages/cli && npm test', 'npm run cli', 'git commit -m "fix trash icon"', 'npm install rimraf', 'node cli', 'cat docs/rm.md', 'npm run del',
  ])('does not take a word in %s for a deletion', command => {
    expect(commandReasons(command, '跑一下')).not.toContainEqual({ code: 'ambiguous-delete' })
  })

  it('shows any command in full unless it plainly just reads inside the project', () => {
    function reasons(command: string) {
      const p = fixture()
      p.add({ ...permission, arguments: { command, description: '看一眼' } })
      const request = p.pending()
      return request?.kind === 'permission' ? request.approval.showCommandReasons.map(reason => reason.code) : null
    }
    for (const command of ['git status', 'ls -la src', 'cat package.json', "/usr/bin/bash -lc 'git diff src/app.ts'", 'rg -n useState src',
      'grep -rn "foo bar" src', 'git log --oneline -5', 'head -n 20 a.txt', 'Get-Content -Raw a.txt', '/bin/zsh -lc "git status"', 'echo hello',
      'git show HEAD~1', 'git diff HEAD~2~ src', 'rg --files src', 'cat 文档/说明.md', 'Get-Content src\\app.ts', 'Get-ChildItem "docs\\my-plan"', 'cat src/environment.ts']) {
      expect(reasons(command)).toEqual([])
    }
    for (const command of [
      'npm install left-pad', 'node build.js', 'mv a b', 'echo hi > a.txt', 'cat ~/.ssh/config', 'cat ../other', 'type C:\\secret.txt',
      'git log --output=a.txt', 'rg --pre evil x', 'ls `evil`', 'ls $(evil)', 'git checkout -b topic', 'format-everything', "bash -lc 'curl example.invalid'",
      // Only a shell of the system itself is known to run just what follows.
      './bash -lc "ls"', '/tmp/bash -lc "ls"', 'bash -lc "ls"', 'node_modules/.bin/sh -c ls', '/bin/bash -lc ls -c evil', '/bin/bash -lc "ls !1"',
      // Options that write, start something or read elsewhere, however they are spelled.
      'git log --outp=a.txt', 'git diff --ext-diff', 'git diff --no-index a b', 'git --git-dir=x status', 'git -c a=b status', "rg '--pre' evil x", 'rg "-f" x',
      'grep --file=x a', 'grep -f x a', 'grep -R x .', 'ls -L x', 'tail -f a.txt', 'cat --help', 'wc --files0-from=x', 'rg --p\\re evil x', 'cat a\\ b',
      // Places that cannot be told from the words alone.
      'Get-Content env:PATH', 'Get-ChildItem HKCU:', 'gc a.txt', 'Get-Content -Path:C:/x', 'Get-Content -LiteralPath C:/x', 'Get-Content a.txt,/etc/passwd',
      'Get-Content "..", a', 'Get-ChildItem -Path $home', 'Get-Content @args', 'dir /s', 'type src\\a.txt', 'cat .*/x', 'cat */x', 'cat "a/../../x"', 'cat ~',
      'cat "/etc/passwd"', "cat ''/etc/passwd", 'cat a\u201d b', 'grep 5 /etc/passwd', 'rg -A 5 /etc', 'grep 5 "C:/x"', 'LS', 'constructor', 'git constructor', 'git',
      'git show ~1', 'cat a~1', 'cat src\\a.txt', 'Get-Content ..\\a.txt', 'Get-Content \\\\host\\a', 'Get-Content \\a',
      // Inside the project, but nothing to read behind a folded line.
      'cat .env', 'cat .env.local', 'cat config/.npmrc', 'head -n 5 id_rsa', 'Get-Content keys\\site.PEM', 'cat client_secret.json', 'cat .ssh/config', 'git show auth.json',
    ]) expect([command, reasons(command)]).toEqual([command, ['unrecognized-command']])
  })

  it('shows every command outside the few known ones, with random inputs', () => {
    const word = fc.oneof(fc.constantFrom('ls', 'git', 'log', 'rg', 'cat', 'Get-Content', '-n', '--pre', '..', '/etc', '~', '$x', "'", '"', ';', '\\', ':', '-o'), fc.string({ maxLength: 6 }))
    fc.assert(fc.property(fc.array(word, { maxLength: 6 }), words => {
      const command = words.join(' ')
      fc.pre(command.trim().length > 0)
      if (commandReasons(command, '看一眼').length) return
      expect(command).toMatch(/^\s*(?:ls|pwd|cat|echo|wc|head|tail|grep|rg|dir|type|git|Get-Content|Get-ChildItem|Get-Location)(?:\s|$)/i)
      expect(command).not.toMatch(/[;$`&|<>(){}\n]|--pre|(?:^|\s)[\\/~]/)
      expect(/~/.test(command) && !/^\s*git\s/.test(command)).toBe(false)
      expect(/\\/.test(command) && !/^\s*Get-/i.test(command)).toBe(false)
    }), { numRuns: 2000, examples: [[['wc']], [['pwd']], [['rg', '"', '--pre', '"']], [['rg', '"', 'a', '--pre', '"']]] })
  })

  it('looks through long commands at once, whatever is in them', () => {
    const blanks = ' '.repeat(8000)
    for (const command of [
      blanks + '"', `cat ${blanks}'`, `cat "${blanks}`, `rg "a${blanks}b" ${blanks}'`, `cat <<'E'\n${`${' '.repeat(60)}<p class="a">it's</p>\n`.repeat(90)}E`,
      `Start-Process ${blanks}-Verb`, `git -c ${blanks}`, `git ${'-c '.repeat(2600)}`, `rsync ${blanks}`, `format ${blanks}`, `.${blanks}`,
      '"\' '.repeat(2600), '('.repeat(8000), 'a/'.repeat(4000), `/bin/bash -lc "${blanks}`,
    ]) {
      const started = performance.now()
      commandReasons(command, '看一眼')
      expect([command.slice(0, 20), performance.now() - started < 1000]).toEqual([command.slice(0, 20), true])
    }
  })

  it('understands what DeepSeek asks for in this mode, but nothing beyond the project folder', () => {
    const wider = { sandbox_permissions: 'workspace-write', justification: '保存结果' }
    const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
    function approval(toolName: string, args: Record<string, unknown>) {
      const p = fixture()
      p.add({ ...permission, toolName, arguments: args })
      const request = p.pending()
      return request?.kind === 'permission' ? request.approval : undefined
    }
    for (const toolName of ['pwsh', 'bash']) {
      const args = { command: 'Set-Content a.txt b', description: '写文件', timeoutMs: 1000, workdir: '.', ...wider }
      expect(approval(toolName, args)).toMatchObject({ kind: 'command', command: args.command, aiPurpose: '保存结果', complete: true })
      expect(approval(toolName, { ...args, workdir: 'src' })).toMatchObject({ folderName: 'src', complete: true })
      for (const beyond of [{ workdir: '..' }, { workdir: 'src', cwd: process.cwd() + '/docs' }, { workdir: 1 }, { sandbox_permissions: 'danger-full-access' }, { sandbox_permissions: ['workspace-write'] }]) {
        expect(approval(toolName, { ...args, ...beyond })).toMatchObject({ command: args.command, complete: false })
      }
      expect(approval(toolName, { ...args, sandbox_permissions: 'danger-full-access' })!.showCommandReasons).toContainEqual({ code: 'requires-elevation' })
    }
    expect(approval('write', { file_path: 'new.txt', content: 'a', ...wider }))
      .toMatchObject({ kind: 'edit-file', files: [{ displayName: 'new.txt' }], aiPurpose: '保存结果', complete: true })
    expect(approval('edit', { file_path: 'AGENTS.md', old_string: 'a', new_string: 'b', ...wider })).toMatchObject({ complete: true })
    const beyond = approval('write', { file_path: 'new.txt', content: 'a', ...wider, sandbox_permissions: 'danger-full-access' })
    expect(beyond).toMatchObject({ complete: false, showCommandReasons: [{ code: 'requires-elevation' }] })

    const update = ['*** Update File: AGENTS.md', '@@ # AGENTS.md', ' a', '-b', '+*** Delete File: x', '', '*** End of File']
    expect(approval('apply_patch', { input: patch('*** Add File: new.txt', '+a', ...update), ...wider })).toMatchObject({
      kind: 'edit-file', files: [{ displayName: 'new.txt' }, { displayName: 'AGENTS.md' }], aiPurpose: '保存结果', complete: true,
    })
    expect(approval('apply_patch', { input: patch('*** Add File: new.txt', '+a', ...update), ...wider })!.files).toMatchObject([
      { previewDiff: '+a' }, { previewDiff: ['@@ # AGENTS.md', ' a', '-b', '+*** Delete File: x', ''].join('\n') },
    ])
    expect(approval('apply_patch', { input: patch('*** Delete File: AGENTS.md'), ...wider }))
      .toMatchObject({ kind: 'delete-file', files: [{ displayName: 'AGENTS.md' }], trashDisposition: 'permanent', complete: true })
    expect(approval('apply_patch', { input: patch(...update).replaceAll('\n', '\r\n'), ...wider })).toMatchObject({ complete: true })
    // Each of these changes something that the card would not name, or that cannot be told for sure.
    for (const input of [
      patch(...update, '*** Delete File: AGENTS.md'), patch(...update, ' *** Delete File: README.md'), patch('*** Add File: a.txt', '+a', '\t*** Delete File: README.md'),
      patch('*** Update File: AGENTS.md', '*** Move to: b.md', '@@', '+a'), patch('*** Add File:  a.txt', '+a'), patch('*** Add File: a.txt ', '+a'), patch('*** Add File: ../a.txt', '+a'),
      patch(...update, '*** End Patch', '*** Add File: b.txt'), patch(...update, '\u0085*** Delete File: README.md'), patch(...update, '\r*** Delete File: README.md'),
      patch('*** Environment ID: x', ...update), patch(...update, '+a\u2028b'), patch(), patch('+a', ...update), '<<EOF\n' + patch(...update) + '\nEOF', '', undefined, 1,
    ]) expect([input, approval('apply_patch', { input, ...wider })?.complete]).toEqual([input, false])
    expect(approval('apply_patch', { input: patch(...update), path: 'x', ...wider })).toMatchObject({ complete: false })
  })

  it('treats a patch with anything unknown in it as incomplete', () => {
    const change = { path: path.join(process.cwd(), 'AGENTS.md'), kind: { type: 'update', move_path: null } }
    for (const [changes, complete] of [
      [[change], true], [[{ ...change, mode: 1 }], false], [[{ ...change, kind: { ...change.kind, mode: null } }], false],
      [[change, null], false], [null, false],
    ] as const) {
      const p = fixture()
      p.add({ ...permission, toolName: 'fileChange', arguments: { itemId: 'f', changes } })
      expect(p.pending()).toMatchObject({ approval: { complete } })
    }
  })

  it('shows command warnings without treating a description as the command', () => {
    const p = fixture()
    p.add({ ...permission, arguments: { command: 'sudo git status && git diff' }, summary: '' })
    expect(p.pending()).toMatchObject({ approval: {
      command: 'sudo git status && git diff', complete: true,
      showCommandReasons: [{ code: 'missing-purpose' }, { code: 'chained-commands', commandCount: 2 }, { code: 'requires-elevation' }, { code: 'unrecognized-command' }],
    } })
    const ambiguous = fixture()
    ambiguous.add({ ...permission, arguments: { command: 'rm -r *.tmp' } })
    expect(ambiguous.pending()).toMatchObject({ approval: {
      kind: 'ambiguous-delete', complete: false, showCommandReasons: [{ code: 'ambiguous-delete' }],
    } })
  })

  it('does not reopen a prompt added synchronously when the last item resolves', async () => {
    const events: ChatDomainEvent[] = []
    const p = createNativeChatPrompts({
      lease, guard: fixture().guard, conversationId, turnId: 'public-turn', now: () => '2026-12-20T01:00:00Z',
      isCurrent: () => true, emit(event) {
        events.push(event)
        if (event.type === 'interactive-request-resolved') p.add(question)
      },
    })
    p.add(permission)
    await p.respond({ kind: 'permission', decision: 'deny', conversationId, requestId: p.pending()!.requestId })
    expect(events.map(e => e.type)).toEqual(['interactive-request-opened', 'interactive-request-resolved', 'interactive-request-opened'])
  })

  it('cannot turn a duplicate native id into a second grant, including a changed operation', async () => {
    const p = fixture()
    p.add(permission)
    const old = p.allow()
    p.add({ ...permission, arguments: { command: 'different' } })
    expect(await p.respond(old)).toMatchObject({ ok: false })
    if (p.pending()) expect(await p.respond(p.allow())).toMatchObject({ ok: false })
    expect(p.guard.respondApproval).not.toHaveBeenCalled()
    const finished = fixture()
    finished.add(permission)
    await finished.respond(finished.allow())
    finished.add(permission)
    expect(finished.pending()).toBeNull()
  })

  it('does not accept a stale account or reopen anything after closure while awaiting a reply', async () => {
    const p = fixture()
    p.add(permission)
    p.add(question)
    const replying = p.respond(p.allow())
    p.close()
    p.close()
    p.add(permission)
    expect(await replying).toMatchObject({ ok: false })
    expect(p.pending()).toBeNull()
    expect(p.events.map(e => e.type)).toEqual(['interactive-request-opened', 'interactive-request-resolved'])
    expect(p.guard.respondQuestion).not.toHaveBeenCalled()
    const old = fixture()
    old.add(permission)
    const beforeSwitch = old.allow()
    old.expire()
    expect(await old.respond(beforeSwitch)).toMatchObject({ ok: false })
    expect(old.pending()).toBeNull()
    expect(old.guard.respondApproval).not.toHaveBeenCalled()
  })

  it('rejects invalid or skipped required answers, preserves a private response and never selects a default', async () => {
    const p = fixture()
    p.add({ ...question, questions: [question.questions[0], { ...question.questions[1], required: true }] })
    const card = p.pending()
    if (card?.kind !== 'question') throw new Error('missing prompt')
    const [choice, secret] = card.questions.map(q => q.id)
    const answer = { ...p.ref(), kind: 'question', answers: {}, freeTextAnswers: { [secret]: 'local-secret' } } as const
    for (const invalid of [
      { freeTextAnswers: {} }, { unanswered: true }, { answers: { [choice]: ['甲', '乙'] } },
      { answers: { [choice]: ['丙'] } }, { answers: { unknown: [] } },
      { freeTextAnswers: { [choice]: '文字', [secret]: 'local-secret' } },
    ]) {
      expect(await p.respond({ ...answer, ...invalid })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(p.guard.respondQuestion).not.toHaveBeenCalled()
    const result = await p.respond(answer)
    expect(result.ok).toBe(true)
    expect(p.guard.respondQuestion.mock.calls[0][0]).toMatchObject({
      answers: {}, freeTextAnswers: { ['__proto__']: 'local-secret' },
    })
    expect(JSON.stringify([p.events, result])).not.toContain('local-secret')
  })

  it('never returns provider details or retries an unacknowledged grant', async () => {
    const p = fixture()
    p.add(permission)
    const input = p.allow()
    p.guard.respondApproval.mockRejectedValueOnce(new Error('private-failure'))
    const result = await p.respond(input)
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('private-failure')
    expect(await p.respond(input)).toMatchObject({ ok: false })
    expect(p.guard.respondApproval).toHaveBeenCalledTimes(1)
  })

  it('expires every earlier turn even if a native request id is reused', async () => {
    const first = fixture()
    first.add(permission)
    const stale = first.allow()
    const later = fixture()
    later.add(permission)
    expect(later.allow().requestId).not.toBe(stale.requestId)
    expect(await later.respond(stale)).toMatchObject({ ok: false })
    later.add({ ...question, nativeSessionId: 'different' })
    expect(later.pending()).toMatchObject({ approval: { queueTotal: 1 } })
    expect(later.guard.respondApproval).not.toHaveBeenCalled()
  })

  it('checks the file again at consent time and ignores mutations to public snapshots', async () => {
    const p = fixture()
    p.add({ ...permission, toolName: 'edit', arguments: { path: 'AGENTS.md' } })
    const current = p.pending()
    if (current?.kind !== 'permission') throw new Error('missing permission')
    expect(current.approval.complete).toBe(true)
    Object.assign(current.approval, { files: [], command: 'different' })
    expect(p.pending()).toMatchObject({ approval: { files: [{ displayName: 'AGENTS.md' }] } })
    const changed = vi.spyOn(safeLocal, 'assertSafeDataFile').mockImplementation(() => { throw new Error('internal-path') })
    try {
      const result = await p.respond(p.allow())
      expect(result).toMatchObject({ ok: false, error: {
        code: 'PERMISSION_MODE_UNSUPPORTED', customerMessage: '无法确认这次操作的完整范围或授权方式，请选择拒绝。',
      } })
      expect(JSON.stringify(result)).not.toContain('internal-path')
      expect(p.pending()).toMatchObject({ approval: { complete: false } })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
    } finally {
      changed.mockRestore()
    }
  })

  it('requires a matching affirmative receipt and never echoes private guard messages', async () => {
    for (const mismatch of [{ accepted: false }, { decision: 'deny' as const }, { approvalId: 'other' }]) {
      const p = fixture()
      p.add(permission)
      p.guard.respondApproval.mockResolvedValueOnce({
        ok: true, data: { accepted: true, decision: 'allow-once', approvalId: permission.approvalId, ...mismatch },
      })
      expect(await p.respond(p.allow())).toMatchObject({ ok: false })
    }
    const p = fixture()
    p.add(question)
    p.guard.respondQuestion.mockResolvedValueOnce({
      ok: false,
      error: { code: 'NETWORK_ERROR', chatErrorCode: 'NETWORK_ERROR', customerMessage: 'private-error', retryable: true },
    })
    const result = await p.respond({ kind: 'question', ...p.ref(), answers: {} })
    expect(result).toMatchObject({ ok: false, error: { retryable: false } })
    expect(JSON.stringify(result)).not.toContain('private-error')
  })

  it('cannot acknowledge a completed request after the account is replaced', async () => {
    const p = fixture()
    p.add(permission)
    const pending = p.respond(p.allow())
    p.close('completed')
    p.expire()
    expect(await pending).toMatchObject({ ok: false })
  })

  it('does not dispatch after the owner changes even if turn cleanup has not yet run', async () => {
    const guard = fixture().guard
    let owner = true
    const p = createNativeChatPrompts({
      lease, guard, conversationId, turnId: 'public-turn', now: () => '2026-12-20T01:00:00Z',
      isCurrent: () => true, isAccountCurrent: () => owner, emit: () => undefined,
    })
    p.add(permission)
    const requestId = p.pending()!.requestId
    owner = false
    expect(p.pending()).toBeNull()
    expect(await p.respond({ kind: 'permission', conversationId, requestId, decision: 'allow-once' }))
      .toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(guard.respondApproval).not.toHaveBeenCalled()
  })

  it('preserves the native turn and handles a completion before the real guard acknowledges the answer', async () => {
    const adapter = createFakeNativeChatAdapter({ defaultScript: {
      turnId: native.turnId, requireApproval: permission, requireQuestion: question, completionText: '完成',
    } })
    const guard = createNativeChatGuard(adapter, { initialSessionRevision: lease.sessionRevision })
    let live = true
    const p = createNativeChatPrompts({
      lease, guard, conversationId, turnId: 'public-turn', now: () => '2026-12-20T01:00:00Z',
      isCurrent: () => live, isAccountCurrent: () => true, emit: () => undefined,
    })
    const off = guard.subscribe(event => {
      if (event.type === 'approval-requested' || event.type === 'question-requested') p.add(event)
      if (event.type === 'turn-completed') {
        p.close('completed')
        live = false
      }
    })
    try {
      const session = await guard.openOrResumeSession({ projectFolder: process.cwd(), permissionMode: 'ask' })
      if (!session.ok) throw new Error('no session')
      const sent = guard.sendMessage({ nativeSessionId: session.data.nativeSessionId, text: 'test', requestId: native.requestId })
      await vi.waitFor(() => expect(p.pending()?.kind).toBe('permission'))
      const approved = await p.respond({ kind: 'permission', conversationId, requestId: p.pending()!.requestId, decision: 'allow-once' })
      expect(approved.ok).toBe(true)
      await vi.waitFor(() => expect(p.pending()?.kind).toBe('question'))
      const card = p.pending()
      if (card?.kind !== 'question') throw new Error('no question')
      const answered = await p.respond({
        kind: 'question', conversationId, requestId: card.requestId,
        answers: { [card.questions[0].id]: ['乙'] },
      })
      expect(answered).toMatchObject({ ok: true, data: { accepted: true, runState: 'idle' } })
      expect((await sent).ok).toBe(true)
      expect(adapter.getCalls().respondApproval).toMatchObject([{ turnId: native.turnId, decision: 'allow-once' }])
      expect(adapter.getCalls().respondQuestion).toMatchObject([{ turnId: native.turnId, answers: { 'private-id': ['乙'] } }])
    } finally {
      off()
      await guard.shutdown()
      adapter.disposeTimers()
    }
  })

  it('does not deliver any foreign revision with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.integer().filter(n => n !== lease.sessionRevision), async sessionRevision => {
      const p = fixture()
      p.add(permission)
      expect(await p.respond({ ...p.allow(), sessionRevision })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
    }))
  })

  describe('files and folders', () => {
    let root: string
    beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-prompt-files-'))) })
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })
    function build(toolName: string, args: Record<string, unknown>) {
      return buildNativeApproval({ ...permission, toolName, arguments: args }, root)
    }

    it('names only the outside leaf and never offers it as a write target or preview', () => {
      const file = path.join(root + '-other', 'private', 'index.html')
      for (const [tool, args] of [
        ['Write', { file_path: file, content: 'private text' }],
        ['Edit', { filePath: '../private/index.html', new_string: 'private text' }],
        ['write_file', { path: file, other: true }],
        ['fileChange', { changes: [{ path: file, kind: { type: 'add' }, diff: 'private text' }] }],
        ['apply_patch', { input: '*** Begin Patch\n*** Add File: ../private/index.html\n+private text\n*** End Patch' }],
      ] as const) {
        const result = build(tool, args)
        expect(result).toMatchObject({ writeTargets: null, fileChanges: null, approval: {
          kind: 'edit-file', complete: false, files: [{ displayName: 'index.html', outsideProjectFolder: true }],
        } })
        expect(JSON.stringify(result.approval)).not.toContain('private')
      }
      const moved = build('fileChange', { changes: [{ path: 'old.txt', kind: { type: 'update', move_path: file } }] })
      expect(moved.approval).toMatchObject({ complete: false, files: [], showCommandReasons: [{ code: 'outside-project-folder' }] })
      const mixed = build('fileChange', { changes: [
        { path: 'old.txt', kind: { type: 'delete' } }, { path: file, kind: { type: 'add' } },
      ] })
      expect(mixed).toMatchObject({ writeTargets: null, fileChanges: null, approval: {
        kind: 'edit-file', complete: false, files: [{ displayName: 'index.html', outsideProjectFolder: true }],
      } })
    })

    it.runIf(process.platform === 'win32')('never treats a Windows long path spelling as proof of an outside write or permission to write', () => {
      const file = path.join(root, 'index.html')
      fs.writeFileSync(file, 'old')
      expect(build('Write', { file_path: file, content: 'new' }).approval).toMatchObject({
        complete: true, files: [{ displayName: 'index.html', outsideProjectFolder: false }],
      })
      for (const [project, target] of [
        [root, path.toNamespacedPath(file)], [path.toNamespacedPath(root), file],
        ['\\\\server\\share\\work', '\\\\?\\UNC\\server\\share\\work\\index.html'],
        ['\\\\?\\UNC\\server\\share\\work', '\\\\server\\share\\work\\index.html'],
        [root, path.toNamespacedPath(root) + '\\..\\unknown.txt'],
        [root, '\\\\.\\' + file], [root, '\\\\?\\Volume{unknown}\\index.html'],
      ]) {
        for (const [toolName, args] of [
          ['Write', { file_path: target, content: 'new' }],
          ['fileChange', { changes: [{ path: target, kind: { type: 'update' } }] }],
          ['fileChange', { changes: [{ path: 'old.txt', kind: { type: 'update', move_path: target } }] }],
          ['apply_patch', { input: '*** Begin Patch\n*** Update File: ' + target + '\n@@\n-old\n+new\n*** End Patch' }],
        ] as const) {
          expect(buildNativeApproval({ ...permission, toolName, arguments: args }, project)).toMatchObject({
            writeTargets: null, fileChanges: null, approval: { complete: false, files: [], showCommandReasons: [] },
          })
        }
      }
      const outside = path.join(root + '-other', 'index.html')
      for (const [project, target] of [[root, path.toNamespacedPath(outside)], [path.toNamespacedPath(root), outside]]) {
        expect(buildNativeApproval({ ...permission, toolName: 'Write', arguments: { file_path: target } }, project)).toMatchObject({
          writeTargets: null, fileChanges: null, approval: {
            complete: false, files: [{ displayName: 'index.html', outsideProjectFolder: true }],
          },
        })
      }
    })

    it.runIf(process.platform === 'win32')('keeps ambiguous Windows short names unapproved without claiming an outside write', () => {
      const long = path.join(root, 'Project files')
      const short = path.join(root, 'PROJEC~1')
      fs.mkdirSync(long)
      fs.writeFileSync(path.join(long, 'index.html'), 'old')
      // 关掉短名的卷上也不能拿两种拼法的差别当作位置的证明。
      for (const [project, spelling] of [[long, short], [short, long], [long, path.toNamespacedPath(short)]]) {
        const file = path.join(spelling, 'index.html')
        for (const [toolName, args] of [
          ['Write', { file_path: file, content: 'new' }],
          ['fileChange', { changes: [{ path: file, kind: { type: 'update' } }] }],
          ['fileChange', { changes: [{ path: 'index.html', kind: { type: 'update', move_path: file } }] }],
          ['apply_patch', { input: '*** Begin Patch\n*** Add File: ' + file + '\n+new\n*** End Patch' }],
        ] as const) {
          expect(buildNativeApproval({ ...permission, toolName, arguments: args }, project)).toMatchObject({
            writeTargets: null, fileChanges: null, approval: { complete: false, files: [], showCommandReasons: [] },
          })
        }
      }
      // A short name in a shared ancestor or below an unrelated folder does not obscure the boundary.
      const project = path.join(short, 'work')
      const other = path.join(short, 'other', 'SUBFOL~1', 'file.txt')
      expect(buildNativeApproval({ ...permission, toolName: 'Write', arguments: { file_path: other } }, project).approval)
        .toMatchObject({ complete: false, files: [{ displayName: 'file.txt', outsideProjectFolder: true }] })
    })

    it.runIf(process.platform === 'win32')('never marks random local paths as outside just for their Windows prefix', () => {
      fc.assert(fc.property(fc.array(fc.nat(), { maxLength: 8 }), parts => {
        const file = path.join(root, ...parts.map(String), 'new.txt')
        const result = build('Write', { file_path: path.toNamespacedPath(file) })
        expect(result).toMatchObject({ writeTargets: null, fileChanges: null, approval: { complete: false, files: [], showCommandReasons: [] } })
      }))
    })

    it('refuses a whole mixed patch in either order and only names the blocked leaves', async () => {
      const add = (name: string) => ({ path: name, kind: { type: 'add' }, diff: 'private text' })
      const inside = add('inside.html')
      const outside = add('../private/other.html')
      for (const changes of [[inside, outside], [outside, inside], [outside, inside, add('../private/more.css')]]) {
        const files = changes.filter(change => change !== inside).map(change => ({
          displayName: path.basename(change.path), outsideProjectFolder: true,
        }))
        const input = ['*** Begin Patch', ...changes.flatMap(change => ['*** Add File: ' + change.path, '+' + change.diff]), '*** End Patch'].join('\n')
        for (const [toolName, args] of [['fileChange', { changes }], ['apply_patch', { input }]] as const) {
          const result = build(toolName, args)
          expect(result).toMatchObject({ writeTargets: null, fileChanges: null, approval: { kind: 'edit-file', complete: false } })
          expect(result.approval.files).toEqual(files)
          expect(JSON.stringify(result.approval)).not.toContain('private')
          const p = fixture()
          p.add({ ...permission, toolName, arguments: args })
          expect(await p.respond(p.allow())).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
          expect(p.guard.respondApproval).not.toHaveBeenCalled()
        }
      }
    })

    it('still names blocked writes after a move whose destination cannot be listed', () => {
      const move = { path: 'inside.html', kind: { type: 'update', move_path: '../private/destination.html' } }
      const add = { path: '../private/outside.css', kind: { type: 'add' } }
      for (const changes of [[move, add], [add, move], [move, move, add]]) {
        const result = build('fileChange', { changes })
        expect(result).toMatchObject({ writeTargets: null, fileChanges: null, approval: {
          kind: 'edit-file', complete: false, files: [{ displayName: 'outside.css', outsideProjectFolder: true }],
          showCommandReasons: [{ code: 'outside-project-folder' }],
        } })
        expect(JSON.stringify(result.approval)).not.toMatch(/private|destination|inside/)
      }
    })

    it('does not mistake an unclear local write for an outside one or reveal unsafe names', () => {
      for (const args of [
        { file_path: 'index.html', newOption: true }, { file_path: 'x.html', path: '../outside.html' },
        { file_path: 'sub/../index.html' }, { file_path: 'index.html', content: '[TRUNCATED]' },
      ]) {
        const result = build('Write', args)
        expect(result).toMatchObject({ writeTargets: null, approval: { complete: false, showCommandReasons: [] } })
        expect(result.approval.files.every(file => !file.outsideProjectFolder)).toBe(true)
      }
      const unsafe = build('Write', { file_path: '../private/hidden\u202e.txt', content: 'secret' })
      expect(unsafe.approval.files).toEqual([{ displayName: '项目外文件', outsideProjectFolder: true }])
      expect(JSON.stringify(unsafe.approval)).not.toMatch(/secret|hidden|private/)
      expect(build('Write', { file_path: '..' }).approval.files).toEqual([{ displayName: '项目外文件', outsideProjectFolder: true }])
      const incomplete = build('Write', { file_path: '../index.html', content: '[TRUNCATED]' })
      expect(incomplete).toMatchObject({ writeTargets: null, approval: {
        complete: false, files: [{ displayName: 'index.html', outsideProjectFolder: true }],
      } })
    })

    it('shows a single project-relative target for dotted paths and checks it again before consent', async () => {
      const file = path.join(root, '源码', '测试.ts')
      fs.mkdirSync(path.dirname(file))
      fs.writeFileSync(file, 'before')
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'Edit', arguments: { file_path: './源码/./测试.ts', old_string: 'before', new_string: 'after' } })
      expect(p.pending()).toMatchObject({ approval: { complete: true, files: [{ displayName: '源码/测试.ts', previewDiff: '-before\n+after' }] } })
      fs.writeFileSync(file, 'another edit')
      expect(await p.respond(p.allow())).toMatchObject({ ok: false })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
      expect(build('Write', { file_path: './源码/新建/说明.md' }).writeTargets).toEqual([
        { absolutePath: path.join(root, '源码', '新建', '说明.md'), change: 'create' },
      ])
    })

    it('explains a verified change while a write is pending without granting the stale request', async () => {
      const file = path.join(root, 'notes.txt')
      fs.writeFileSync(file, 'before')
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'Write', arguments: { file_path: file, content: 'proposed edit' } })
      expect(p.pending()).toMatchObject({ approval: { complete: true } })
      fs.writeFileSync(file, 'another edit')
      const result = await p.respond(p.allow())
      expect(result).toMatchObject({ ok: false, error: {
        code: 'PERMISSION_MODE_UNSUPPORTED', retryable: false,
        customerMessage: '文件刚刚有变化，这次没有写入。请点“拒绝”，让 AI 重新读取文件后再修改。',
      } })
      expect(p.pending()).toMatchObject({ approval: { complete: false } })
      expect(await p.respond(p.allow())).toEqual(result)
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
      expect(fs.readFileSync(file, 'utf8')).toBe('another edit')
      expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: true })
      expect(p.guard.respondApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: 'deny' }))
    })

    it('suggests stopping if a file appeared and the tool cannot take a denial', async () => {
      const file = path.join(root, 'notes.txt')
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'Write', allowedDecisions: ['allow-once'], arguments: { file_path: file, content: 'new' } })
      fs.writeFileSync(file, 'created while pending')
      expect(await p.respond(p.allow())).toMatchObject({ ok: false, error: {
        code: 'PERMISSION_MODE_UNSUPPORTED', customerMessage: expect.stringContaining('请点“停止”'),
      } })
      expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: false })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
    })

    it('blocks a newly created parent without claiming the missing file changed', async () => {
      const folder = path.join(root, 'new-folder')
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'Write', arguments: { file_path: path.join(folder, 'notes.txt'), content: 'new' } })
      expect(p.pending()).toMatchObject({ approval: { complete: true } })
      fs.mkdirSync(folder)
      expect(await p.respond(p.allow())).toMatchObject({ ok: false, error: {
        code: 'PERMISSION_MODE_UNSUPPORTED', customerMessage: '无法确认这次操作的完整范围或授权方式，请选择拒绝。',
      } })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
    })

    it('recognises the project and its subfolders with trailing separators and dot segments', () => {
      const folder = path.join(root, '源码')
      fs.mkdirSync(folder)
      const command = { command: 'git status', description: '看状态' }
      const here = build('commandExecution', { ...command, cwd: root + '/./' })
      expect(here.approval).toMatchObject({ complete: true, showCommandReasons: [] })
      expect(here.approval).not.toHaveProperty('folderName')
      expect(build('bash', { ...command, cwd: root, workdir: '.' }).approval.complete).toBe(true)
      const nested = build('commandExecution', { ...command, cwd: root + '/./源码/' })
      expect(nested.approval).toMatchObject({ complete: true, folderName: '源码', showCommandReasons: [] })
      expect(build('exec_command', { ...command, workdir: './源码/' }).approval).toMatchObject({ complete: true, folderName: '源码' })
      fs.renameSync(folder, path.join(root, '原目录'))
      fs.mkdirSync(folder)
      expect(nested.unchanged()).toBe(false)
      expect(here.unchanged()).toBe(true)
    })

    it.runIf(process.platform === 'win32')('verifies drive case, folder case and mixed separators against the original Windows path', () => {
      const dir = path.join(root, 'Source')
      const file = path.join(dir, 'File.ts')
      fs.mkdirSync(dir)
      fs.writeFileSync(file, 'test')
      const alias = root.toLowerCase().replaceAll('\\', '/')
      const edit = build('Edit', { file_path: alias + '/source\\FILE.TS' })
      expect(edit.approval).toMatchObject({ complete: true, files: [{ displayName: 'Source/File.ts' }] })
      expect(edit.writeTargets).toEqual([{ absolutePath: file, change: 'modify' }])
      expect(build('bash', { command: 'git status', cwd: alias + '/' }).approval.complete).toBe(true)
      expect(build('bash', { command: 'git status', cwd: alias + '/source\\' }).approval).toMatchObject({ complete: true, folderName: 'Source' })
      expect(build('Write', { file_path: alias + '/source/New.ts' }).writeTargets).toEqual([{ absolutePath: path.join(dir, 'New.ts'), change: 'create' }])
      const change = (name: string) => ({ path: name, kind: { type: 'update' } })
      expect(build('fileChange', { changes: [change(file), change('./source/FILE.ts')] }).approval.complete).toBe(false)
      expect(edit.unchanged()).toBe(true)
      fs.renameSync(dir, path.join(root, 'original'))
      fs.symlinkSync(path.join(root, 'original'), dir, 'junction')
      expect(edit.unchanged()).toBe(false)
    })

    it('uses the filesystem to decide whether Unicode spellings refer to the same place', () => {
      const folder = path.join(root, '资料é')
      fs.mkdirSync(folder)
      const file = path.join(folder, '说明é.md')
      fs.writeFileSync(file, 'one')
      const alternate = path.join(root, '资料e\u0301', '说明e\u0301.md')
      const same = fs.existsSync(alternate)
      const edit = build('Edit', { file_path: alternate })
      expect(edit.approval.complete).toBe(same)
      expect(build('bash', { command: 'git status', cwd: path.dirname(alternate) + '/' }).approval.complete).toBe(same)
      if (same) {
        expect(edit.writeTargets?.[0].absolutePath).toBe(fs.realpathSync.native(file))
      } else {
        fs.mkdirSync(path.dirname(alternate))
        fs.writeFileSync(alternate, 'two')
        expect(build('Edit', { file_path: alternate }).writeTargets).toEqual([{ absolutePath: alternate, change: 'modify' }])
      }
    })

    it('does not mistake a neighbouring project for a spelling of this one', () => {
      const selected = path.join(root, '项目é')
      const alternate = path.join(root, '项目e\u0301')
      fs.mkdirSync(selected)
      const same = fs.existsSync(alternate)
      if (!same) fs.mkdirSync(alternate)
      const file = path.join(alternate, 'test.txt')
      fs.writeFileSync(file, 'text')
      for (const [toolName, args] of [
        ['Edit', { file_path: file }], ['Write', { file_path: path.join(alternate, 'new.txt') }],
        ['bash', { command: 'git status', cwd: alternate }],
      ] as const) {
        const result = buildNativeApproval({ ...permission, toolName, arguments: args }, selected)
        expect(result.approval.complete).toBe(same)
        if (toolName !== 'bash') expect(result.approval.files.some(item => item.outsideProjectFolder)).toBe(false)
      }
    })

    it('does not infer an outside write from case or Unicode spelling when the target cannot be verified', () => {
      const project = path.join(root, 'Résumé', 'Data')
      const alternate = path.join(root, 're\u0301sume\u0301', 'DATA')
      for (const folder of [project.toUpperCase(), alternate]) {
        const file = path.join(folder, 'report.txt')
        for (const [toolName, args] of [
          ['Edit', { file_path: file }],
          ['fileChange', { changes: [{ path: 'old.txt', kind: { type: 'update', move_path: file } }] }],
          ['apply_patch', { input: '*** Begin Patch\n*** Update File: ' + file + '\n@@\n-old\n+new\n*** End Patch' }],
        ] as const) {
          expect(buildNativeApproval({ ...permission, toolName, arguments: args }, project)).toMatchObject({
            writeTargets: null, fileChanges: null, approval: { complete: false, files: [], showCommandReasons: [] },
          })
        }
      }
      const other = path.join(path.dirname(alternate), 'Elsewhere', 'report.txt')
      expect(buildNativeApproval({ ...permission, toolName: 'Write', arguments: { file_path: other } }, project).approval)
        .toMatchObject({ complete: false, files: [{ displayName: 'report.txt', outsideProjectFolder: true }] })
    })

    it('approves only a single existing notebook and sends the original decision once', async () => {
      const file = path.join(root, '示例.ipynb')
      fs.writeFileSync(file, '{"cells":[]}')
      const args = { notebook_path: file, new_source: 'print(1)', cell_type: 'code', edit_mode: 'insert' }
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'NotebookEdit', arguments: args })
      expect(p.pending()).toMatchObject({ approval: {
        kind: 'edit-file', complete: true, aiPurpose: '在笔记本开头插入一格', files: [{ displayName: '示例.ipynb', previewDiff: '+print(1)' }],
      } })
      expect(JSON.stringify(p.pending())).not.toContain(JSON.stringify(root).slice(1, -1))
      const allow = p.allow()
      expect(await p.respond(allow)).toMatchObject({ ok: true })
      expect(await p.respond(allow)).toMatchObject({ ok: false })
      expect(p.guard.respondApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: 'allow-once' }))
      fs.writeFileSync(file, JSON.stringify({ cells: [{ id: 'cell-1', source: 'print(1)' }] }))
      const replace = build('NotebookEdit', { notebook_path: file, cell_id: 'cell-1', new_source: '[REDACTED]' })
      expect(replace.writeTargets).toEqual([{ absolutePath: file, change: 'modify' }])
      expect(replace.approval.files[0].previewDiff).toBe(' 替换第 1 格\n-print(1)\n+（已隐藏）')
      expect(replace.approval.files[0]).not.toHaveProperty('previewDiffTruncated')
      const long = build('NotebookEdit', { ...args, new_source: 'x\n'.repeat(5000) })
      expect(long.approval.files[0]).toMatchObject({ previewDiffTruncated: true })
      const remove = build('NotebookEdit', { ...args, edit_mode: 'delete', cell_id: 'cell-1', new_source: '' })
      expect(remove.approval).toMatchObject({ kind: 'edit-file', complete: true, aiPurpose: expect.stringContaining('删除') })
      expect(remove.approval.files[0].previewDiff).toBe(' 删除第 1 格\n-print(1)')
      fs.writeFileSync(file, 'changed')
      expect(replace.unchanged()).toBe(false)
    })

    it.each(['delete', 'replace'])('identifies the old cell on both the card and the expanded %s preview', edit_mode => {
      const file = path.join(root, 'notes.ipynb')
      fs.writeFileSync(file, JSON.stringify({ cells: [
        { id: 'first', source: ['甲', '开头\r\n', '甲第二行\n', '尾部'], outputs: ['未公开的结果'] },
        { id: 'second', source: '乙开头\n乙第二行' },
      ] }))
      for (const [cell_id, position, label, other] of [['first', 1, '甲', '乙'], ['second', 2, '乙', '甲']] as const) {
        const new_source = edit_mode === 'replace' ? '相同的新内容' : ''
        const { approval } = build('NotebookEdit', { notebook_path: file, cell_id, edit_mode, new_source })
        const title = (edit_mode === 'delete' ? '删除' : '替换') + '第 ' + position + ' 格'
        expect(approval.complete).toBe(true)
        expect(approval.aiPurpose).toContain(title)
        expect(approval.aiPurpose).toContain(label + '开头')
        expect(approval.aiPurpose).toContain(label + '第二行')
        expect(approval.files[0].previewDiff).toBe(' ' + title + '\n-' + label + '开头\n-' + label + '第二行' + (new_source ? '\n+' + new_source : ''))
        expect(!!approval.files[0].previewDiffTruncated).toBe(position === 1)
        expect(JSON.stringify(approval)).not.toContain(other)
        expect(JSON.stringify(approval)).not.toMatch(/尾部|未公开的结果/)
      }
    })

    it('names the insertion point and withholds consent if the notebook changes while waiting', async () => {
      const file = path.join(root, 'notes.ipynb')
      const cells = [{ id: 'a', source: 'before' }, { id: 'b', source: 'after' }]
      fs.writeFileSync(file, JSON.stringify({ cells }))
      const args = { notebook_path: file, edit_mode: 'insert', cell_type: 'markdown', cell_id: 'b', new_source: '新标题' }
      const p = fixture({ projectPath: root })
      p.add({ ...permission, toolName: 'NotebookEdit', arguments: args })
      expect(p.pending()).toMatchObject({ approval: {
        complete: true, aiPurpose: '在第 2 格后插入一格', files: [{ previewDiff: ' 在第 2 格后插入一格\n+新标题' }],
      } })
      fs.writeFileSync(file, JSON.stringify({ cells: cells.reverse() }))
      expect(await p.respond(p.allow())).toMatchObject({ ok: false })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
    })

    it('only allows refusal for a missing or ambiguous cell and an unreadable notebook', async () => {
      const file = path.join(root, 'notes.ipynb')
      const cell = { id: 'target', source: 'ordinary text' }
      const valid = JSON.stringify({ cells: [cell] })
      for (const [text, cell_id] of [
        [valid, undefined], [valid, 'absent'], [valid, 'TARGET'], ['{', 'target'], ['{}', 'target'],
        [JSON.stringify({ cells: [cell, cell] }), 'target'], [JSON.stringify({ cells: [null, cell] }), 'target'],
        [JSON.stringify({ cells: [{ ...cell, source: ['x', null] }] }), 'target'],
      ] as const) {
        fs.writeFileSync(file, text)
        for (const edit_mode of ['delete', 'replace', 'insert']) {
          if (!cell_id && edit_mode === 'insert') continue
          const args = { notebook_path: file, cell_id, edit_mode, cell_type: 'code', new_source: '' }
          const p = fixture({ projectPath: root })
          p.add({ ...permission, toolName: 'NotebookEdit', arguments: args })
          expect(build('NotebookEdit', args)).toMatchObject({ approval: { complete: false }, writeTargets: null, fileChanges: null })
          expect(await p.respond(p.allow())).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
          expect(p.guard.respondApproval).not.toHaveBeenCalled()
          expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: true })
        }
      }
    })

    it('never approves a notebook outside the preview budget or with undecodable cell text', () => {
      const file = path.join(root, 'notes.ipynb')
      const args = { notebook_path: file, cell_id: 'one', new_source: 'replacement' }
      const notebook = JSON.stringify({ cells: [{ id: 'one', source: 'old' }] })
      const invalid = Buffer.from(notebook)
      invalid[invalid.indexOf('old')] = 0xff
      for (const data of [notebook + ' '.repeat(CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewBytes), invalid]) {
        fs.writeFileSync(file, data)
        expect(build('NotebookEdit', args)).toMatchObject({ approval: { complete: false }, writeTargets: null })
      }
    })

    it('keeps long first lines from pushing the second line out of the card and rejects duplicate IDs', () => {
      const file = path.join(root, 'notes.ipynb')
      const args = { notebook_path: file, cell_id: 'target', new_source: 'replacement' }
      fc.assert(fc.property(fc.integer({ min: 100, max: 300 }), fc.integer({ min: 0, max: 12 }), (length, index) => {
        const cell = { id: args.cell_id, source: '甲'.repeat(length) + '\n第二行' }
        const cells = Array.from({ length: index }, (_, i) => ({ id: 'other-' + i, source: '' }))
        fs.writeFileSync(file, JSON.stringify({ cells: [...cells, cell] }))
        const { approval } = build('NotebookEdit', args)
        expect(approval.aiPurpose).toContain('第 ' + (index + 1) + ' 格')
        expect(approval.aiPurpose).toContain('第二行')
        expect(approval.aiPurpose?.length).toBeLessThan(200)
        fs.writeFileSync(file, JSON.stringify({ cells: [cell, ...cells, cell] }))
        expect(build('NotebookEdit', args).approval.complete).toBe(false)
      }), { numRuns: 20 })
    })

    it('masks sensitive text and invisible controls before publishing either cell excerpt', () => {
      const file = path.join(root, 'notes.ipynb')
      fs.writeFileSync(file, JSON.stringify({ cells: [{ id: 'one', source: 'password="fake-value"\nsecond\u202e\nlast' }] }))
      const { approval } = build('NotebookEdit', { notebook_path: file, cell_id: 'one', new_source: '[REDACTED]' })
      expect(approval.complete).toBe(true)
      for (const text of [approval.aiPurpose, approval.files[0].previewDiff]) {
        expect(text).toContain('（已隐藏）')
        expect(text).toContain('second')
        expect(text).not.toMatch(/fake-value|\u202e|last|REDACTED/)
      }
    })

    it('keeps ambiguous notebook inputs, other tools and unverified notebook targets unapprovable', () => {
      const file = path.join(root, 'a.ipynb')
      fs.writeFileSync(file, JSON.stringify({ cells: [{ id: 'a', source: 'old' }] }))
      const args = { notebook_path: file, cell_id: 'a', new_source: 'x' }
      expect(build('NotebookEdit', args).approval.complete).toBe(true)
      for (const extra of [
        { file_path: file }, { command: 'git status' }, { notebook_path: 'missing.ipynb' }, { notebook_path: '[REDACTED]' },
        { new_source: 2 }, { new_source: '[TRUNCATED]' }, { cell_type: 'other' }, { edit_mode: 'unknown' }, { cell_id: {} },
      ]) expect(build('NotebookEdit', { ...args, ...extra })).toMatchObject({ approval: { complete: false }, writeTargets: null })
      for (const extra of [{ server: 'other' }, { detailsTruncated: true }, { allowedDecisions: ['deny'] as const }]) {
        expect(buildNativeApproval({ ...permission, toolName: 'NotebookEdit', arguments: args, ...extra }, root).approval.complete).toBe(false)
      }
      expect(build('Edit', args).approval.complete).toBe(false)
      expect(build('MultiEdit', args).approval.complete).toBe(false)
      fs.linkSync(file, path.join(root, 'another.ipynb'))
      expect(build('NotebookEdit', args)).toMatchObject({ approval: { complete: false }, writeTargets: null })
    })

    it('never turns a shortcut, link or parent traversal into consent by normalising it', () => {
      const dir = path.join(root, 'folder')
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(root, 'shortcut.lnk'), 'not a target')
      fs.symlinkSync(dir, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
      for (const file_path of ['shortcut.lnk', './link/new.txt', './link/../new.txt', './folder/../new.txt', './folder/.', './new.txt/',
        './folder/../file', 'D:file', 'file.txt:stream', './con.txt', '\\\\host\\folder\\a', '~/file', './[TRUNCATED]']) {
        expect(build('Write', { file_path }).approval.complete, file_path).toBe(false)
      }
      for (const workdir of ['link', 'link/..', '../', 'folder/..']) {
        expect(build('bash', { command: 'git status', workdir }).approval.complete, workdir).toBe(false)
      }
      fc.assert(fc.property(fc.stringMatching(/^[a-z]{1,10}$/), name => {
        expect(build('Write', { file_path: './' + name + '/../file.txt' }).approval.complete).toBe(false)
      }))
    })

    it('lets a new file come with new folders, unless something appears there meanwhile', () => {
      const file = path.join(root, 'site', 'css', 'main.css')
      const write = build('Write', { file_path: file, content: 'a\nb\n' })
      expect(write.approval).toMatchObject({
        complete: true, files: [{ displayName: 'site/css/main.css', previewDiff: '+a\n+b' }],
      })
      expect(write.writeTargets).toEqual([{ absolutePath: file, change: 'create' }])
      const patch = build('fileChange', { changes: [{ path: file, kind: { type: 'add' }, diff: 'a\n' }] })
      expect(patch.approval.complete).toBe(true)
      const text = build('apply_patch', { input: '*** Begin Patch\n*** Add File: site/css/main.css\n+a\n*** End Patch', sandbox_permissions: 'workspace-write' })
      expect(text.approval).toMatchObject({ complete: true, files: [{ displayName: 'site/css/main.css', previewDiff: '+a' }] })
      expect(write.unchanged() && patch.unchanged() && text.unchanged()).toBe(true)
      fs.mkdirSync(path.join(root, 'site'))
      expect(write.unchanged() || patch.unchanged() || text.unchanged()).toBe(false)
      // Editing needs a file that is there.
      expect(build('Edit', { file_path: file, old_string: 'a', new_string: 'b' }).approval.complete).toBe(false)
    })

    it.runIf(process.platform !== 'win32')('never creates anything below a link that leads out of the project', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-prompt-outside-'))
      try {
        fs.symlinkSync(outside, path.join(root, 'link'))
        for (const name of ['link/new.txt', 'link/deep/new.txt']) {
          expect(build('Write', { file_path: path.join(root, name), content: 'x' }).approval.complete).toBe(false)
        }
        expect(build('bash', { command: 'git status', description: '看', cwd: path.join(root, 'link') }).approval.complete).toBe(false)
      } finally {
        fs.rmSync(outside, { recursive: true, force: true })
      }
    })

    it('shows what changes, and says when a new file would replace an old one', () => {
      const file = path.join(root, 'a.txt')
      fs.writeFileSync(file, 'one\ntwo\nthree\n')
      expect(build('Write', { file_path: file, content: 'one\n2\nthree\n' }).approval.files).toEqual([
        { displayName: 'a.txt', outsideProjectFolder: false, overwritesExisting: true, previewDiff: ' one\n-two\n+2\n three' },
      ])
      expect(build('Edit', { file_path: file, old_string: 'two', new_string: 'sk-1234567890abcdefghijklmnop\u202e' }).approval.files[0].previewDiff)
        .not.toMatch(/sk-1234567890|\u202e/)
      const long = build('Write', { file_path: file, content: 'x\n'.repeat(5000) }).approval
      expect(long).toMatchObject({ complete: true, files: [{ previewDiffTruncated: true }] })
      expect(long.files[0].previewDiff!.split('\n').length).toBeLessThanOrEqual(2000)
    })

    it('asks about deleting files only if the patch does nothing else', () => {
      for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, name), 'gone\n')
      const change = (name: string, type: string) => ({ path: path.join(root, name), kind: { type }, diff: 'gone\n' })
      const both = build('fileChange', { changes: [change('a.txt', 'delete'), change('b.txt', 'delete')] })
      expect(both).toMatchObject({
        writeTargets: null, approval: { kind: 'delete-file', complete: true, trashDisposition: 'permanent', files: [{ previewDiff: '-gone' }, {}] },
      })
      for (const changes of [
        [change('a.txt', 'delete'), change('b.txt', 'update')], [change('a.txt', 'delete'), change('a.txt', 'delete')], [change('c.txt', 'delete')],
      ]) expect(build('fileChange', { changes }).approval).toMatchObject({ kind: 'delete-file', complete: false })
    })

    it('names every file of a patch that can only be refused, and what a move would cover', () => {
      for (const name of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(root, name), 'old\n')
      const move = (from: string, to: string) => ({
        path: path.join(root, from), kind: { type: 'update', move_path: path.join(root, to) }, diff: '@@\n-old\n+new\n',
      })
      const mixed = build('fileChange', { changes: [
        { path: path.join(root, 'a.txt'), kind: { type: 'delete' }, diff: 'old\n' }, move('b.txt', 'c.txt'), move('c.txt', 'new/d.txt'),
      ] })
      expect(mixed.approval).toMatchObject({ complete: false, files: [
        { displayName: 'a.txt', change: 'delete' },
        { displayName: 'b.txt', change: 'move', movedToName: 'c.txt', overwritesExisting: true },
        { displayName: 'c.txt', change: 'move', movedToName: 'new/d.txt' },
      ] })
      expect(mixed.approval.files[2]).not.toHaveProperty('overwritesExisting')
      expect(mixed.fileChanges).toEqual([
        { absolutePath: path.join(root, 'a.txt'), change: 'delete' },
        { absolutePath: path.join(root, 'b.txt'), change: 'move', movedTo: path.join(root, 'c.txt'), replaces: true },
        { absolutePath: path.join(root, 'c.txt'), change: 'move', movedTo: path.join(root, 'new', 'd.txt') },
      ])
      // One that leads out of the project leaves nothing certain to name.
      expect(build('fileChange', { changes: [move('b.txt', '../c.txt')] }).approval).toMatchObject({ complete: false, files: [] })
    })

    it('shows every place that the same words are replaced in', () => {
      const file = path.join(root, 'a.txt')
      fs.writeFileSync(file, 'x = 1\r\nkeep\r\nx = 1\r\n')
      const edit = { file_path: file, old_string: 'x = 1', new_string: 'x = $&' }
      expect(build('Edit', edit).approval.files[0].previewDiff).toBe('-x = 1\n+x = $&')
      expect(build('Edit', { ...edit, replace_all: true }).approval.files[0].previewDiff).toBe('-x = 1\n-keep\n-x = 1\n+x = $&\n+keep\n+x = $&')
      expect(build('Edit', { ...edit, old_string: 'gone', replace_all: true }).approval.files[0]).toMatchObject({ previewDiffTruncated: true })
    })

    it('knows a folder inside the project from one outside of it', () => {
      const folder = path.join(root, 'app')
      fs.mkdirSync(folder)
      const command = { command: 'git status', description: '看状态' }
      const inside = build('bash', { ...command, cwd: folder })
      expect(inside.approval).toMatchObject({ complete: true, folderName: 'app', showCommandReasons: [] })
      fs.rmdirSync(folder)
      expect(inside.unchanged()).toBe(false)
      for (const cwd of [folder, path.dirname(root), 'app', root + 'x']) {
        expect(build('bash', { ...command, cwd }).approval).toMatchObject({
          complete: false, showCommandReasons: [{ code: 'outside-project-folder' }],
        })
      }
    })

    it('cannot approve a patch once any of its text has been masked', () => {
      fs.writeFileSync(path.join(root, 'b.txt'), 'b')
      function buildMasked(input: string) {
        const context = { getSensitiveValues: () => [], userHome: os.homedir(), logFailure: vi.fn() }
        const event = buildWhitelistedAdapterEvent({ ...permission, toolName: 'apply_patch', arguments: { input } }, createStreamBuffers(), context)
        if (event?.type !== 'approval-requested') throw new Error('no approval')
        return { event, view: buildNativeApproval(event, root) }
      }
      for (const between of ['*** Delete File: b.txt', '*** Update File: b.txt\n@@\n-b\n+c']) {
        const { event, view } = buildMasked(['*** Begin Patch', '*** Add File: c.txt', '+-----BEGIN PRIVATE KEY-----', between, '*** Add File: d.txt', '+-----END PRIVATE KEY-----', '*** End Patch'].join('\n'))
        expect(JSON.stringify(event)).toContain('REDACTED')
        expect(view).toMatchObject({ writeTargets: null, approval: { complete: false } })
      }
      expect(buildMasked('*** Begin Patch\n*** Add File: c.txt\n+a\n*** End Patch').view.approval.complete).toBe(true)
    })

    it('can approve a search only if it is clear what is looked for', () => {
      expect(build('WebSearch', { query: '天气' }).approval).toMatchObject({ kind: 'other', complete: true, aiPurpose: '在网上搜索“天气”' })
      for (const args of [{}, { query: ' ' }, { query: '天气', upload: 'x' }]) expect(build('WebSearch', args).approval.complete).toBe(false)
    })
  })

  it('refuses deletions and plans of turns that nobody watches at this computer', async () => {
    const deletion = { ...permission, toolName: 'fileChange', arguments: { changes: [{ path: path.join(process.cwd(), 'package.json'), kind: { type: 'delete' } }] } }
    const plan = { ...permission, toolName: 'ExitPlanMode', arguments: { plan: '计划' } }
    const home = fixture()
    home.add(deletion)
    expect(home.pending()).toMatchObject({ approval: { kind: 'delete-file', complete: true } })
    for (const event of [deletion, plan]) {
      const p = fixture({ unattended: true, plans: false })
      p.add(event)
      expect(p.pending()).toMatchObject({ kind: 'permission', approval: { complete: false } })
      expect(await p.respond(p.allow())).toMatchObject({ ok: false })
      expect(p.guard.respondApproval).not.toHaveBeenCalled()
      expect(await p.respond({ ...p.allow(), decision: 'deny' })).toMatchObject({ ok: true })
    }
  })

  it('masks what looks like a key in a file, and still lets the customer agree to its place', () => {
    for (const [toolName, args] of [
      ['Write', { file_path: 'settings.env', content: 'KEY=[REDACTED]\n' }],
      ['Edit', { file_path: 'package.json', old_string: '[REDACTED]', new_string: 'home = "%USERPROFILE%"' }],
    ] as const) {
      const p = fixture()
      p.add({ ...permission, toolName, arguments: args })
      expect(p.pending(), toolName).toMatchObject({ approval: { kind: 'edit-file', complete: true, files: [{ previewDiff: expect.stringContaining('（已隐藏）') }] } })
      expect(JSON.stringify(p.pending())).not.toContain('REDACTED')
    }
    for (const args of [
      { file_path: '[REDACTED].env', content: 'x' }, { file_path: 'a.env', content: 'x', justification: '[REDACTED]' }, { file_path: 'a.env', content: '[TRUNCATED]' },
    ]) {
      const p = fixture()
      p.add({ ...permission, toolName: 'Write', arguments: args })
      expect(p.pending()).toMatchObject({ approval: { complete: false } })
    }
  })

  it('lets teamwork and group chats delete a named file after a yes, but has no card for their plans', async () => {
    const p = fixture({ plans: false })
    p.add({ ...permission, toolName: 'fileChange', arguments: { changes: [{ path: path.join(process.cwd(), 'package.json'), kind: { type: 'delete' } }] } })
    expect(p.pending()).toMatchObject({ approval: { kind: 'delete-file', complete: true } })
    expect(await p.respond(p.allow())).toMatchObject({ ok: true })
    const other = fixture({ plans: false })
    other.add({ ...permission, toolName: 'ExitPlanMode', arguments: { plan: '计划' } })
    expect(other.pending()).toMatchObject({ kind: 'permission', approval: { complete: false } })
  })

  it('puts a plan before the customer, and turns it into nothing but leaving plan mode', async () => {
    const plan = { ...permission, toolName: 'ExitPlanMode', arguments: { plan: '# 计划\n1. 新建网页' } }
    for (const [decision, native] of [['start-execution', 'allow-once'], ['continue-refining', 'deny']] as const) {
      const p = fixture()
      p.add(plan)
      expect(p.pending()).toMatchObject({ kind: 'plan', planMarkdown: '# 计划\n1. 新建网页' })
      expect(await p.respond({ ...p.ref(), kind: 'permission', decision: 'allow-once' })).toMatchObject({ ok: false })
      expect(await p.respond({ ...p.ref(), kind: 'plan', decision })).toMatchObject({ ok: true })
      expect(p.guard.respondApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: native }))
    }
    const p = fixture()
    p.add({ ...plan, detailsTruncated: true })
    expect(p.pending()).toMatchObject({ kind: 'permission', approval: { complete: false } })
  })
})
