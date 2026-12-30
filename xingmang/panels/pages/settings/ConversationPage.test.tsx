import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ConversationPage } from './ConversationPage'

function doNothing() {}

function drawWork(claudeWritesInsideProject: boolean, unavailable: string[] = []) {
  return renderToStaticMarkup(
    <ConversationPage
      providers={[]} defaultCandidateIds={[]} defaultProviderId="" selections={{}}
      work={{ folderLabel: '示例项目', instructions: '', claudeWritesInsideProject, omitAiSignature: false, autoUpdateTools: false }}
      unavailable={unavailable}
      onDefaultProviderChange={doNothing} onSelectionChange={doNothing} onWorkChange={doNothing} onPickFolder={doNothing}
      onInstructionsDraftChange={doNothing} onSaveInstructions={async () => ({ ok: true })}
    />,
  )
}

describe('Claude Code project write preference', () => {
  it.each([false, true])('shows the saved switch state (%s) even when attribution is unavailable', (enabled) => {
    const html = drawWork(enabled, ['omitAiSignature'])
    const toggle = html.match(/<button\b[^>]*aria-label="只在项目文件夹内写入"[^>]*>/)?.[0]
    expect(toggle, '只在项目文件夹内写入').toBeDefined()
    expect(toggle).toContain('role="switch"')
    expect(toggle).toContain(`aria-checked="${enabled}"`)
    expect(html).toContain('星芒配置的 Claude Code')
    expect(html).toContain('读取文件')
    expect(html).toContain('终端命令不受此限制')
  })

  it('hides only the unsupported write preference', () => {
    const html = drawWork(true, ['claudeWritesInsideProject'])
    expect(html).not.toContain('只在项目文件夹内写入')
    expect(html).toContain('提交代码时不添加 AI 署名')
  })
})
