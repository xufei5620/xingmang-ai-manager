import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ConversationPage, type WorkPreferences } from './ConversationPage'

function doNothing() {}

function drawWork(claudeWritesInsideProject: boolean, unavailable: string[] = [], claudeWriteBoundary?: WorkPreferences['claudeWriteBoundary']) {
  return renderToStaticMarkup(
    <ConversationPage
      providers={[]} defaultCandidateIds={[]} defaultProviderId="" selections={{}}
      work={{ folderLabel: '示例项目', instructions: '', claudeWritesInsideProject, claudeWriteBoundary, omitAiSignature: false, autoUpdateTools: false }}
      unavailable={unavailable}
      onDefaultProviderChange={doNothing} onSelectionChange={doNothing} onWorkChange={doNothing} onPickFolder={doNothing}
      onInstructionsDraftChange={doNothing} onSaveInstructions={async () => ({ ok: true })}
    />,
  )
}

describe('Claude Code project write preference', () => {
  it.each([
    [true, 'enabled', '已应用，写入限制已开启'],
    [false, 'disabled', '已应用，写入限制已关闭'],
    [true, 'personal-disabled', '沿用个人设置，写入限制已关闭'],
    [false, 'personal-enabled', '沿用个人设置，写入限制已开启'],
    [true, 'later', '仅保存了偏好'],
    [true, 'unknown', '无法确认写入限制'],
  ] as const)('separates the saved preference (%s) from the verified state (%s)', (enabled, state, expected) => {
    const html = drawWork(enabled, [], state)
    expect(html).toContain(expected)
    expect(html.match(/<button\b[^>]*aria-label="只在项目文件夹内写入"[^>]*>/)?.[0]).toContain(`aria-checked="${enabled}"`)
    if (state !== 'enabled' && state !== 'disabled') expect(html).not.toContain('已应用')
  })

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
