import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { tutorialTopics } from '../../registry/tutorials'
import { videoStudioPlanLimits } from '../../../../electron/video-studio-plan'
import { addVideoStudioShot, createVideoStudioProject } from '../video-studio/project'
import {
  CanvasProjectPane,
  CreateIntro,
  CreateStartCards,
  VideoPaneHeader,
  createVideoFilm,
  isBlankUnsavedVideoDraft,
  openVideoInCanvasErrorMessage,
  openVideoInCanvasFailureMessage,
  videoClipRefusal,
  videoToCanvasNotOpenedMessage,
} from './CreatePage'

function nothing() { /* a static render never calls back */ }

function text(html: string): string {
  return html.replace(/<[^>]+>/g, '')
}

function tutorialWords(id: string): string {
  const topic = tutorialTopics.find((entry) => entry.id === id)
  if (!topic) throw new Error(`no tutorial called ${id}`)
  return JSON.stringify(topic)
}

describe('the pieces of the create page that are its own', () => {
  // 名字和关键词照全面方案第 30 件方案甲（yoyo 11-28 回「功能名入口」）。
  it('offers a film and the canvas under the examples as advanced creation, named the way the customer has seen elsewhere', () => {
    const html = renderToStaticMarkup(<CreateStartCards video onVideo={nothing} onCanvas={nothing} />)
    expect(html).toContain('data-testid="create-start"')
    expect(text(html)).toBe('进阶创作'
      + '分镜视频分镜编写 · 分段生成 · 字幕合成'
      + '创作工坊多图组合 · 精修 · 模板 · 角色一致独立窗口')
    expect(html.indexOf('data-testid="create-card-video"')).toBeLessThan(html.indexOf('data-testid="create-card-canvas"'))
    // 两张卡都是按钮：键盘走得到、读屏念得出。
    expect(html.match(/<button type="button" class="create-card"/g)).toHaveLength(2)
  })

  // 融合第 3 步：作品库里有视频、这个账号又能做视频时多第三张卡。
  it('adds a third card that joins clips already in the library, only when asked to', () => {
    const html = renderToStaticMarkup(<CreateStartCards video clips onVideo={nothing} onCanvas={nothing} onClips={nothing} />)
    expect(html.match(/<button type="button" class="create-card"/g)).toHaveLength(3)
    expect(html.indexOf('data-testid="create-card-canvas"')).toBeLessThan(html.indexOf('data-testid="create-card-clips"'))
    expect(text(html)).toContain('片段合成作品库片段 · 字幕 · 配乐本机合成，不产生费用')
    // 往外的箭头只说「另开一个窗口」：画布那张有，本机合成那张没有。
    expect(html.match(/<small><svg/g)).toHaveLength(1)
    expect(html).toContain('<small>本机合成，不产生费用</small>')
    // 没人接这张卡的地方不出它，免得点了没反应。
    expect(renderToStaticMarkup(<CreateStartCards video clips onVideo={nothing} onCanvas={nothing} />)).not.toContain('create-card-clips')
    expect(renderToStaticMarkup(<CreateStartCards video clips={false} onVideo={nothing} onCanvas={nothing} onClips={nothing} />)).not.toContain('create-card-clips')
  })

  it('leaves the film card out for an account that cannot start a film right now, and keeps the canvas', () => {
    const html = renderToStaticMarkup(<CreateStartCards video={false} onVideo={nothing} onCanvas={nothing} />)
    expect(html).not.toContain('create-card-video')
    expect(html).not.toContain('分镜视频')
    expect(html).toContain('data-testid="create-card-canvas"')
  })

  it('shows a canvas project as its name, when it was last changed, and one button that opens the canvas', () => {
    const now = new Date(2026, 10, 20, 15, 0).getTime()
    const html = renderToStaticMarkup(<CanvasProjectPane project={{ id: 'p1', name: '双 11 主图', updatedAt: new Date(2026, 10, 19, 21, 14).getTime() }} opening={false} onOpen={nothing} now={now} />)
    expect(html).toContain('data-testid="create-canvas-pane"')
    expect(html).toContain('<strong data-testid="create-canvas-name">双 11 主图</strong>')
    expect(html).toContain('<span data-testid="create-canvas-time">画布项目 · 昨天 21:14 修改</span>')
    expect(html).toContain('data-testid="create-canvas-open"')
    expect(text(html)).toContain('打开画布')
    expect(text(html)).toContain('画布在独立窗口中打开，运行期间可返回此处继续其他操作。')
    expect(text(html)).toContain('重命名、复制、归档和删除请在画布窗口的「项目中心」中操作。')
    // 项目卡上只有「打开画布」一颗：往项目里放图的「添加到画布」在图下面，改名、删除画布项目也不在这里。
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).not.toContain('放进画布')
  })

  // 融合第 5 步：项目卡上有封面，下面摆这个项目里做出来的。
  it('shows the cover the main process named by id, and the canvas icon when there is none', () => {
    const assetId = 'a'.repeat(43)
    const project = { id: 'p1', name: '双 11 主图', updatedAt: 1 }
    const covered = renderToStaticMarkup(<CanvasProjectPane project={{ ...project, cover: { assetId, mediaType: 'image' } }} opening={false} onOpen={nothing} />)
    expect(covered).toMatch(new RegExp(`data-cover="true"[^>]*data-testid="create-canvas-cover"><img src="xingmang-asset://thumb/v2/image/${assetId}" alt=""`))
    const film = renderToStaticMarkup(<CanvasProjectPane project={{ ...project, cover: { assetId, mediaType: 'video' } }} opening={false} onOpen={nothing} />)
    expect(film).toContain(`src="xingmang-asset://thumb/v2/video/${assetId}"`)
    // 只走缩略图那个地址，不读原图、不读整段视频。
    expect(covered + film).not.toMatch(/xingmang-asset:\/\/(image|video)\//)
    const bare = renderToStaticMarkup(<CanvasProjectPane project={project} opening={false} onOpen={nothing} />)
    expect(bare).toContain('data-testid="create-canvas-cover"')
    expect(bare).not.toContain('data-cover')
    expect(bare).not.toContain('<img')
  })

  it('puts what the project made between the card and the note about the project centre', () => {
    const html = renderToStaticMarkup(<CanvasProjectPane project={{ id: 'p1', name: '海报', updatedAt: 1 }} opening={false} onOpen={nothing}><section data-testid="works">此项目中的作品</section></CanvasProjectPane>)
    expect(html.indexOf('data-testid="create-canvas-open"')).toBeLessThan(html.indexOf('data-testid="works"'))
    expect(html.indexOf('data-testid="works"')).toBeLessThan(html.indexOf('重命名、复制、归档和删除'))
  })

  it('writes a canvas project name as plain text, whatever the canvas stored', () => {
    const html = renderToStaticMarkup(<CanvasProjectPane project={{ id: 'p1', name: '<img src=x onerror=alert(1)>', updatedAt: 0 }} opening={false} onOpen={nothing} />)
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    // 没有时间的项目不编一个时间出来。
    expect(html).toContain('<span data-testid="create-canvas-time">画布项目</span>')
  })

  it('marks the open button busy while the canvas window is being opened', () => {
    const html = renderToStaticMarkup(<CanvasProjectPane project={{ id: 'p1', name: '海报', updatedAt: 1 }} opening onOpen={nothing} />)
    expect(html).toMatch(/data-testid="create-canvas-open"[^>]*aria-busy="true"|aria-busy="true"[^>]*data-testid="create-canvas-open"/)
  })

  it('shows a clear back-to-create button in the canvas pane header when onBack is given', () => {
    const html = renderToStaticMarkup(<CanvasProjectPane project={{ id: 'p1', name: '海报', updatedAt: 1 }} opening={false} onOpen={nothing} onBack={nothing} />)
    expect(html).toMatch(/data-testid="create-canvas-back"[^>]*>[^]*?返回创作/)
    expect(html).toContain('aria-label="返回创作起始页"')
  })

  it('recognizes a freshly opened blank video draft as unsaved and non-deletable until written or listed', () => {
    const blank = { id: 'draft-1', updatedAt: 1, project: createVideoStudioProject() }
    const withIdea = { id: 'draft-2', updatedAt: 1, project: { ...createVideoStudioProject(), settings: { ...createVideoStudioProject().settings, idea: '橘猫回家' } } }
    const withShot = { id: 'draft-3', updatedAt: 1, project: addVideoStudioShot(createVideoStudioProject(), () => 's1') }
    expect(isBlankUnsavedVideoDraft(null, [])).toBe(false)
    expect(isBlankUnsavedVideoDraft(blank, [])).toBe(true)
    // 已经落盘在列表里的草稿即使清空了文字也照样允许删除。
    expect(isBlankUnsavedVideoDraft(blank, [blank])).toBe(false)
    expect(isBlankUnsavedVideoDraft(withIdea, [])).toBe(false)
    expect(isBlankUnsavedVideoDraft(withShot, [])).toBe(false)
  })

  it('says once that the three pages were merged, and nothing before that is decided or after it is closed', () => {
    const shown = renderToStaticMarkup(<CreateIntro state="shown" ready hasEarlierWork onDecide={nothing} onDismiss={nothing} />)
    expect(shown).toContain('data-testid="create-intro"')
    expect(text(shown)).toBe('聊天、画布和视频剪辑已合并至此页历史对话、画布项目和视频草稿均已保留在左侧列表中。生成的图片和视频可在左下角「作品库」中查看。')
    expect(shown).toContain('<button')
    expect(renderToStaticMarkup(<CreateIntro state="undecided" ready hasEarlierWork onDecide={nothing} onDismiss={nothing} />)).toBe('')
    expect(renderToStaticMarkup(<CreateIntro state="gone" ready hasEarlierWork onDecide={nothing} onDismiss={nothing} />)).toBe('')
  })

  // 教程里带「」的按钮名要和界面上的一字不差：视频教程从「创作」进，引的是这一页的卡。
  it('carries the card title the video tutorial tells the customer to click', () => {
    const html = renderToStaticMarkup(<CreateStartCards video onVideo={nothing} onCanvas={nothing} />)
    const words = tutorialWords('video')
    expect(words).toContain('左侧创作 › 分镜视频 › 想法')
    expect(words).toContain('「创作」中没有「分镜视频」？')
    expect(html).toContain('<strong>分镜视频</strong>')
    expect(words).not.toContain('左侧视频剪辑')
    // 画布窗口统一叫「创作工坊」，跟视频页「在创作工坊中打开」同一个名字（yoyo 12-15 回「创作工坊」，复查 J-3）。
    expect(tutorialWords('canvas')).toContain('左侧创作 › 创作工坊 › 项目中心')
    expect(html).toContain('<strong>创作工坊</strong>')
    // 改名以前的卡名一处都不留，不然教程让客户去点一张页面上没有的卡。
    for (const old of ['做一条带字幕的短视频', '在画布中分步创作', '用已有片段合成视频', '无限画布']) {
      expect(tutorialWords('video')).not.toContain(old)
      expect(tutorialWords('canvas')).not.toContain(old)
    }
  })
})

describe('a film in the 添加到视频 menu', () => {
  function film(shots: number, name?: string) {
    let project = createVideoStudioProject()
    for (let index = 0; index < shots; index += 1) project = addVideoStudioShot(project, () => `shot-${index}`)
    return { id: 'film-1', updatedAt: 1, project, ...(name ? { name } : {}) }
  }

  it('reads as the name and how many shots it has', () => {
    expect(createVideoFilm(film(4, '橘猫回家'))).toEqual({ id: 'film-1', title: '橘猫回家', detail: '4 个镜头' })
    expect(createVideoFilm(film(0))).toEqual({ id: 'film-1', title: '新视频', detail: '尚未编写分镜' })
  })

  it('is greyed out with the reason once every shot slot is taken', () => {
    const full = createVideoFilm(film(videoStudioPlanLimits.maximumShots, '新品口红'))
    expect(full).toEqual({ id: 'film-1', title: '新品口红', detail: `${videoStudioPlanLimits.maximumShots} 个镜头，已满`, full: true })
    expect(createVideoFilm(film(videoStudioPlanLimits.maximumShots - 1))).not.toHaveProperty('full')
  })

  it('takes a clip unless it is gone, busy, or full', () => {
    expect(videoClipRefusal(film(4, '橘猫回家'), false, false)).toBeNull()
    expect(videoClipRefusal(null, false, false)).toBe('该视频已删除，请选择其他视频。')
    // The open workbench hangs finished work back on its own copy: a write from outside while it works would be lost.
    expect(videoClipRefusal(film(4, '橘猫回家'), false, true)).toBe('「橘猫回家」正在进行其他操作（编写分镜、生成或合成），请待其完成后再添加。')
    expect(videoClipRefusal(film(videoStudioPlanLimits.maximumShots, '新品口红'), false, false)).toBe('「新品口红」的镜头数量已达上限，请选择其他视频，或新建视频。')
  })

  it('does not ask whether a film made for this clip is full', () => {
    // 新建的那一条照最近一条的设置起，里面的镜头会整份换成这一段：看它原来几个镜头没有意义。
    expect(videoClipRefusal(film(videoStudioPlanLimits.maximumShots), true, false)).toBeNull()
  })
})

describe('opening a video project in the unified canvas studio (5A fallback)', () => {
  it('shows the 在创作工坊中打开 button in the video header when supported and keeps rename/remove intact', () => {
    const html = renderToStaticMarkup(<VideoPaneHeader name="橘猫回家" canOpenInCanvas openingInCanvas={false} removeDisabled={false} onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    expect(html).toContain('data-testid="create-video-name"')
    expect(html).toContain('data-testid="create-video-open-canvas"')
    expect(text(html)).toContain('在创作工坊中打开')
    expect(html).toContain('data-testid="create-video-rename"')
    expect(html).toContain('data-testid="create-video-remove"')

    const loading = renderToStaticMarkup(<VideoPaneHeader name="橘猫回家" canOpenInCanvas openingInCanvas removeDisabled={false} onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    expect(loading).toMatch(/data-testid="create-video-open-canvas"[^>]*aria-busy="true"|aria-busy="true"[^>]*data-testid="create-video-open-canvas"/)

    const fallback = renderToStaticMarkup(<VideoPaneHeader name="橘猫回家" canOpenInCanvas={false} openingInCanvas={false} removeDisabled={false} onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    expect(fallback).not.toContain('create-video-open-canvas')
    expect(fallback).toContain('data-testid="create-video-rename"')
    expect(fallback).toContain('data-testid="create-video-remove"')
  })

  // 0.2.27 发版前复查 C4-12：编写分镜、生成或合成时转进工坊，没出来的镜头只是空格子；跟删除一样灰着，悬停说原因。
  it('greys out 在创作工坊中打开 while the video is being generated or joined', () => {
    const html = renderToStaticMarkup(<VideoPaneHeader name="橘猫回家" canOpenInCanvas openingInCanvas={false} removeDisabled openInCanvasDisabled onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    const busy = html.match(/<button[^>]*data-testid="create-video-open-canvas"[^>]*>/)?.[0] ?? ''
    expect(busy).toContain('title="视频正在生成或合成，完成后可在创作工坊中打开"')
    expect(busy).toContain('disabled=""')
    const idle = renderToStaticMarkup(<VideoPaneHeader name="橘猫回家" canOpenInCanvas openingInCanvas={false} removeDisabled={false} onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    const ready = idle.match(/<button[^>]*data-testid="create-video-open-canvas"[^>]*>/)?.[0] ?? ''
    expect(ready).toContain('title="无损转入创作工坊继续剪辑与创作，原视频工程保持不变"')
    expect(ready).not.toContain('disabled')
  })

  it('keeps the back button and greys out rename and remove for a blank new video', () => {
    const html = renderToStaticMarkup(<VideoPaneHeader name="新视频" canOpenInCanvas={false} openingInCanvas={false} removeDisabled={false} blankDraft onBack={nothing} onOpenInCanvas={nothing} onRename={nothing} onRemove={nothing} />)
    expect(html).toContain('data-testid="create-video-back"')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="create-video-rename"|data-testid="create-video-rename"[^>]*disabled=""/)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="create-video-remove"|data-testid="create-video-remove"[^>]*disabled=""/)
    expect(html).toContain('填写想法后可重命名')
    expect(html).toContain('尚未保存的新视频无需删除')
  })

  it('formats error and not-opened notices clearly in Chinese without leaking paths', () => {
    expect(videoToCanvasNotOpenedMessage('橘猫回家')).toBe('已将「橘猫回家」转入创作工坊并保留在左侧列表，可随时点击打开。')
    expect(openVideoInCanvasErrorMessage(new Error("Error invoking remote method 'canvas:open-video-project': Error: 该工程暂无可导入内容。"))).toBe('该工程暂无可导入内容。')
    expect(openVideoInCanvasErrorMessage(new Error("EPERM: C:\\Users\\yoyo\\secret"))).toBe(openVideoInCanvasFailureMessage)
  })
})
