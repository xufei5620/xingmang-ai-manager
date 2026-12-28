import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ApprovalCard } from './ApprovalCard'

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
    expect(html).toContain('>在项目文件夹以外，不能批准<')
    expect(html).toContain('拒绝')
    expect(html).not.toMatch(/内容不完整|允许一次|请直接批准|修改 \d+ 个文件/)
  })

  it('keeps the incomplete warning for an ordinary edit with missing details', () => {
    const html = renderBlockedEdit(false)
    expect(html).toContain('>内容不完整，无法批准<')
    expect(html).not.toMatch(/项目文件夹以外|允许一次|请直接批准|不能修改/)
  })
})
