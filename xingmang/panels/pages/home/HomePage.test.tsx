import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { composerFolders, composerProviders, composerSelections, composerSkills, heroCities, heroPreferences, quickStartItems, recentWorks } from '../../fixtures/home'
import type { ComposerProps } from './Composer'
import { HomePage } from './HomePage'

function doNothing() {}

const composer: ComposerProps = {
  text: '',
  providers: composerProviders,
  providerId: 'deepseek',
  selection: composerSelections['deepseek'] ?? { usedPercent: null },
  attachments: [],
  folders: composerFolders,
  folderId: null,
  skills: composerSkills,
  chosenSkillIds: [],
  desktopControl: 'off',
  teamworkEnabled: true,
  voice: { status: 'ready' },
  onTextChange: doNothing,
  onProviderChange: doNothing,
  onSelectionChange: doNothing,
  onSend: doNothing,
  onUpload: doNothing,
  onRemoveAttachment: doNothing,
  onTeamworkChange: doNothing,
  onFolderChange: doNothing,
  onBrowseFolder: doNothing,
  onSkillToggle: doNothing,
  onDesktopControl: doNothing,
  onInspiration: doNothing,
  onVoiceDownload: doNothing,
  onVoiceCancelDownload: doNothing,
  onVoiceStart: doNothing,
  onVoiceFinish: doNothing,
  onMicrophoneSettings: doNothing,
  onCompact: doNothing,
}

function render(composerChange: Partial<ComposerProps> = {}, works = recentWorks): string {
  return renderToStaticMarkup(
    <HomePage
      dark={false}
      now={new Date(2026, 11, 14, 12)}
      hero={heroPreferences}
      cities={heroCities}
      composer={{ ...composer, ...composerChange }}
      quickStart={quickStartItems}
      recentWorks={works}
      onHeroChange={doNothing}
      onHeroUpload={doNothing}
      onQuickStart={doNothing}
      onOpenWork={doNothing}
      onMoreIdeas={doNothing}
      onAllWorks={doNothing}
    />,
  )
}

describe('home page', () => {
  it('starts with DeepSeek and cannot send an empty message', () => {
    const html = render()
    expect(html).toContain('placeholder="向 DeepSeek 描述你的任务"')
    expect(html).toMatch(/aria-label="开始"[^>]*disabled/)
    expect(render({ text: '  \n' })).toMatch(/aria-label="开始"[^>]*disabled/)
    expect(render({ text: '制作网页' })).not.toMatch(/aria-label="开始"[^>]*disabled/)
  })

  it('shows neither prices nor spending estimates', () => {
    expect(render()).not.toMatch(/预计花费|最多花费|预估/)
  })

  it('warns that images stay in this app only when an image is attached', () => {
    const file = { id: '1', name: '上课时间表.xlsx', icon: 'table-2' } as const
    expect(render({ attachments: [file] })).not.toContain('图片仅在星芒中可见')
    expect(render({ attachments: [file, { id: '2', name: '照片.jpg', icon: 'image', image: true }] })).toContain('图片仅在星芒中可见')
  })

  it('shows a lost permission as unchosen and cannot send, instead of showing the first one', () => {
    const html = render({ text: '制作网页', selection: { modelId: 'DeepSeek Flash', effortId: 'high', permissionId: 'removed-upstream', usedPercent: null } })
    expect(html).toContain('选择权限')
    expect(html).not.toContain('每次询问')
    expect(html).toMatch(/role="status">.*请选择权限后再发送/)
    expect(html).toMatch(/aria-label="开始"[^>]*disabled/)
  })

  it('says so when the effort is left to the tool, and can still send', () => {
    const html = render({ text: '制作网页', selection: { modelId: 'DeepSeek Flash', permissionId: 'ask', usedPercent: null } })
    expect(html).toContain('思考强度未选择，将使用 DeepSeek 的默认设置')
    expect(html).not.toMatch(/aria-label="开始"[^>]*disabled/)
  })

  it('never shows another tool in place of one it does not know', () => {
    const html = render({ text: '制作网页', providerId: 'removed-upstream', selection: { usedPercent: null } })
    expect(html).toContain('请选择 AI 后再发送')
    expect(html).not.toContain('向 DeepSeek 描述你的任务')
    expect(html).toMatch(/aria-label="开始"[^>]*disabled/)
  })

  it('replaces the microphone with the dictation bar while listening', () => {
    const html = render({ voice: { status: 'listening', elapsedSeconds: 65 } })
    expect(html).toContain('1:05')
    expect(html).not.toContain('aria-label="语音输入"')
  })

  it('leaves out recent works for a new customer', () => {
    expect(render()).toContain('最近作品')
    expect(render({}, [])).not.toContain('最近作品')
  })
})
