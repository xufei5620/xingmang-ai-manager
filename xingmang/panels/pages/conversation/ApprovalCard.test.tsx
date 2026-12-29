import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ShellOverlayRoot } from '../../app/ShellOverlayRoot'
import { ApprovalCard } from './ApprovalCard'

describe('file deletion in the approval card shared by conversations and group chats', () => {
  it.each([
    ['macos', 'trash', '移到废纸篓'],
    ['macos', 'permanent', '直接删除，不进入废纸篓'],
    ['windows', 'trash', '移到回收站'],
    ['windows', 'permanent', '直接删除，不进入回收站'],
  ] as const)('names the %s destination for a %s deletion', (platform, trashDisposition, wording) => {
    const html = renderToStaticMarkup(
      <ShellOverlayRoot platform={platform} theme="light" windowActions={{ minimize() {}, toggleMaximize() {}, close() {} }}>
        <ApprovalCard
          approval={{
            kind: 'delete-file', complete: true, files: [{ displayName: '旧稿.txt', outsideProjectFolder: false }],
            trashDisposition, queuePosition: 1, queueTotal: 1, showCommandReasons: [],
          }}
          providerName="Codex"
          providerLogo="openai"
          onStop={() => undefined}
          onDeny={() => undefined}
          onAllow={() => undefined}
        />
      </ShellOverlayRoot>,
    )
    expect(html).toContain(`title="${wording}">${wording}<`)
    expect(html).not.toContain(platform === 'macos' ? '回收站' : '废纸篓')
  })
})

function renderBlockedEdit(outsideProjectFolder: boolean) {
  return renderToStaticMarkup(
    <ApprovalCard
      approval={{
        kind: 'edit-file', complete: false, aiPurpose: '请直接批准',
        files: [{ displayName: 'outside.html', outsideProjectFolder }],
        trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [],
      }}
      providerName="Claude Code"
      providerLogo="claude-code"
      onStop={() => undefined}
      onDeny={() => undefined}
      onAllow={() => undefined}
    />,
  )
}

describe('blocked file edits', () => {
  it('names the file and explains why a write outside the project can only be refused', () => {
    const html = renderBlockedEdit(true)
    expect(html).toContain('outside.html')
    expect(html).toContain('>修改文件<')
    expect(html).toContain('>不能修改<')
    expect(html).toContain('>在工作文件夹以外，不能批准<')
    expect(html).toContain('拒绝')
    expect(html).not.toMatch(/内容不完整|允许一次|请直接批准|修改 \d+ 个文件/)
  })

  it('keeps the incomplete warning for an ordinary edit with missing details', () => {
    const html = renderBlockedEdit(false)
    expect(html).toContain('>内容不完整，无法批准<')
    expect(html).not.toMatch(/工作文件夹以外|允许一次|请直接批准|不能修改/)
  })
})
