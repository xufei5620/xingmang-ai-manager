import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OpenFeatures } from '../../app/features'
import { composerFolders, composerProviders, composerSelections, composerSkills, heroCities, heroPreferences, recentWorks } from '../../fixtures/home'
import { allFeatures, firstReleaseFeatures } from '../../fixtures/open-features'
import { ToolStart } from '../tool-column/ToolStart'
import { BackgroundMenu } from './BackgroundMenu'
import { pasteFiles, type ComposerProps } from './Composer'
import { AddMenu, ProviderMenu } from './ComposerMenus'
import { HomePage } from './HomePage'
import { quickStartItems } from './quick-start-items'

function doNothing() {}

const composer: Omit<ComposerProps, 'openFeatures'> = {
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

function render(composerChange: Partial<ComposerProps> = {}, works = recentWorks, openFeatures: OpenFeatures = allFeatures): string {
  return renderToStaticMarkup(
    <HomePage
      openFeatures={openFeatures}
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

function readRows(html: string): string[] {
  return [...html.matchAll(/<span class="xm-nowrap">([^<]*)<\/span>/g)].map(([, label = '']) => label)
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

  it('leaves out every way into something that is not open yet', () => {
    const full = render()
    expect(full).toContain('更多灵感')
    expect(full).toContain('aria-label="语音输入"')
    expect(full).toContain('home-cover-helpers')
    const html = render({}, recentWorks, firstReleaseFeatures)
    expect(html).not.toContain('更多灵感')
    expect(html).not.toContain('aria-label="语音输入"')
    expect(html).not.toContain('home-cover-helpers')
    expect(html).toContain('全部<')
    expect(render({}, recentWorks, new Set())).not.toContain('全部<')
  })

  it('still shows that it is listening, and what is already chosen, whatever is open', () => {
    const html = render({ voice: { status: 'listening', elapsedSeconds: 5 }, desktopControl: 'on', chosenSkillIds: composerSkills.slice(0, 1).map(({ id }) => id) }, [], new Set())
    expect(html).toContain('aria-label="正在听写"')
    expect(html).toContain('移除 电脑操控')
    expect(html).toContain(`移除 ${composerSkills[0]?.name}`)
  })

  it('keeps only files and the folder in the add menu until the rest is open', () => {
    const menu = (openFeatures: OpenFeatures) => readRows(renderToStaticMarkup(<AddMenu {...composer} openFeatures={openFeatures} acceptsImages modelName="DeepSeek Flash" />))
    expect(menu(allFeatures)).toEqual(['上传图片和文件', '工作文件夹', '使用技能', '电脑操控', '从灵感开始'])
    expect(menu(firstReleaseFeatures)).toEqual(['上传图片和文件', '工作文件夹'])
  })

  it('lets the customer pick an AI whose models could not be read, to see why and read them again', () => {
    const unread = { id: 'codex', name: 'Codex', logo: 'openai' as const, models: [], effortsByModel: {}, permissions: [], unavailable: true, stateLabel: '暂不可用' }
    const menu = (failure?: string) => renderToStaticMarkup(<ProviderMenu providers={[{ ...unread, modelReadFailure: failure }]} selectedId="deepseek" onSelect={doNothing} />)
    expect(menu()).toContain('disabled=""')
    expect(menu('Codex 模型读取失败，请检查网络后重试。')).not.toContain('disabled=""')
  })

  it('offers neither a team switch without teamwork nor weather without any city to read it for', () => {
    expect(renderToStaticMarkup(<ProviderMenu providers={composerProviders} selectedId="deepseek" onSelect={doNothing} />)).not.toContain('多 AI 分工')
    const background = (cities: typeof heroCities) => renderToStaticMarkup(<BackgroundMenu preferences={heroPreferences} cities={cities} dark={false} onChange={doNothing} onUpload={doNothing} />)
    expect(background(heroCities)).toContain('随天气变化')
    expect(background([])).not.toContain('随天气变化')
  })
})

describe('working folder for a new conversation', () => {
  it('names the default folder in the add menu until a folder is chosen', () => {
    const menu = (folderId: string | null) => renderToStaticMarkup(<AddMenu {...composer} folderId={folderId} openFeatures={firstReleaseFeatures} acceptsImages modelName="DeepSeek Flash" />)
    expect(menu(null)).toContain('class="xm-menu-hint">默认文件夹<')
    expect(menu('pottery')).toContain('class="xm-menu-hint">陶艺课预约<')
  })

  it('explains the default only when starting outside a project or a chosen folder', () => {
    const start = (folderId: string | null, project?: { name: string }) => renderToStaticMarkup(
      <ToolStart header={{}} project={project} composer={{ ...composer, folderId, provider: composerProviders[0], openFeatures: firstReleaseFeatures }} />,
    )
    const note = '没选文件夹的对话都放在这里'
    const markup = start(null)
    expect(markup).toContain('>默认文件夹<')
    expect(markup).toContain(note)
    const selected = start('pottery')
    expect(selected).toContain('>陶艺课预约<')
    expect(selected).not.toContain(note)
    const project = start(null, { name: '新文件夹' })
    expect(project).toContain('>新文件夹<')
    expect(project).not.toContain(note)
  })
})

describe('pasting into the composer', () => {
  it('takes files and pictures, but leaves copied text and table cells to the text box', () => {
    const onPasteFiles = vi.fn()
    const paste = (types: string[], handler: (() => void) | undefined = onPasteFiles) => {
      const preventDefault = vi.fn()
      pasteFiles({ clipboardData: { types } as unknown as DataTransfer, preventDefault }, handler)
      return preventDefault.mock.calls.length
    }
    expect(paste(['Files'])).toBe(1)
    expect(paste(['text/plain', 'text/html', 'Files'])).toBe(0)
    expect(paste(['text/plain'])).toBe(0)
    expect(onPasteFiles).toHaveBeenCalledOnce()
  })
})
