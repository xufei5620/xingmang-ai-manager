import type { ComponentProps, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { sampleAssets, sampleBoards, sampleEditable, sampleImageProviders, sampleKit, samplePrompts, sampleSelections, sampleTurns, sampleVersions, sampleVideoProviders } from '../../fixtures/canvas'
import { CanvasBoard, type CanvasBoardProps } from './board/CanvasBoard'
import { startHistory } from './board/board-history'
import type { BoardNode } from './board/board-model'
import { CreationAssistant } from './board/CreationAssistant'
import { CanvasColumn } from './CanvasColumn'
import { EditImagePage, type EditImagePageProps } from './EditImagePage'
import { PromptBar } from './GenerationControls'
import { ImageGenerationPage, VideoGenerationPage } from './GenerationPages'
import { AllBoardsPage, AssetsPage, PromptLibraryPage, TemplatesPage } from './LibraryPages'
import { listCategories, matchesPrompt } from './prompt-list'
import { ProductKitPage } from './ProductKitPage'
import type { CanvasFeatures, GenerationOptions, GenerationOutput } from './types'
import { UnresolvedDialog } from './UnresolvedDialog'
import { UpscalePage } from './UpscalePage'

const nothing = vi.fn()
const everything: CanvasFeatures = { image: true, video: true, kit: true, upscale: true, cutout: true, prompts: true, templates: true, assistant: true, audio: true, videoFiles: true }
const options: GenerationOptions = { image: sampleImageProviders, video: sampleVideoProviders, selections: sampleSelections, onSelectionChange: nothing, onRecharge: nothing, onChooseFolder: nothing }
const picture: BoardNode = { id: 'a', kind: 'image', title: '海报', x: 0, y: 0, width: 240, height: 180, assetId: 'asset-a', previewUrl: 'a.webp' }

function draw(element: ReactNode): string {
  return renderToStaticMarkup(element)
}
/** 那个字样的按钮能不能点。 */
function button(html: string, label: string): string {
  return html.match(new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}</button>`))?.[0] ?? ''
}
function drawBoard(change: Partial<CanvasBoardProps> = {}, nodes: ReadonlyArray<BoardNode> = [picture]): string {
  const props: CanvasBoardProps = {
    platform: 'windows', clipboard: { current: null }, name: '香水新品', features: everything, history: startHistory({ nodes, edges: [] }), onHistoryChange: nothing, prompt: '改成傍晚', onPromptChange: nothing, options, initialSelection: ['a'], assistantOpen: false,
    assistant: { prompts: samplePrompts, onFavorite: nothing, onDeletePrompt: nothing }, onSavePrompt: nothing,
    onAssistantToggle: nothing, onRetrySave: nothing, onRename: nothing, onDuplicate: nothing, onSaveTemplate: nothing, onDelete: nothing, onGenerate: nothing, onCancelNode: nothing, onRetryNode: nothing, onCheckNode: nothing, onImport: nothing,
    onEditImage: nothing, onUpscaleImage: nothing, onExport: nothing, onNotify: nothing, ...change,
  }
  return draw(<CanvasBoard {...props} />)
}
it.each([
  ['charged', '图找不回来，请联系客服', '已扣费'],
  ['not-charged', '没找到图', '未扣费'],
  ['refunded', '没找到图', '已退款，实际扣费为零'],
] as const)('shows a checked %s receipt on both the image page and board', (charge, message, label) => {
  const output = drawTurn({ id: 'o', status: 'failed', charge, message })
  const board = drawBoard({}, [{ ...picture, assetId: undefined, previewUrl: undefined, state: 'failed', charge, failureMessage: message }])
  for (const html of [output, board]) {
    expect(html).toContain(message)
    expect(html).toContain(label)
    expect(html).not.toContain('可能已扣费')
    expect(button(html, '查询结果')).toBe('')
  }
})

it('explains that a missing picture has no receipt yet and offers a lookup on both surfaces', () => {
  const message = '图片已无法找回，扣费还没确认。'
  const output = drawTurn({ id: 'o', status: 'unconfirmed', message })
  const board = drawBoard({}, [{ ...picture, assetId: undefined, previewUrl: undefined, state: 'unconfirmed', failureMessage: message }])
  for (const html of [output, board]) {
    expect(html).toContain(message)
    expect(button(html, '查询结果')).not.toBe('')
    expect(html).not.toMatch(/已生成并扣费|已经生成并扣费|重新保存/)
  }
})

it('shows where the pictures already saved from a partial reply went', () => {
  const message = '已保存 2 张图片，可在「我的素材」查看。'
  for (const status of ['unsaved', 'unconfirmed'] as const) {
    const html = drawTurn({ id: 'o', status, message })
    expect(html).toContain(message)
    expect(html).toContain(status === 'unsaved' ? '重新保存' : '查询结果')
    expect(button(html, '重试')).toBe('')
  }
})

it('offers free cancellation only for queued pictures on the board and in a product kit', () => {
  for (const status of ['queued', 'running'] as const) {
    const board = drawBoard({ onCancelNode: nothing }, [{ ...picture, assetId: undefined, previewUrl: undefined, state: status, operationId: 'o' }])
    const kit = draw(<ProductKitPage {...sampleKit} items={[{ id: 'main', output: { id: 'o', status } }]} options={options} onPickPicture={nothing} onGenerate={nothing} onEdit={nothing} onDownload={nothing} onAddToBoard={nothing} onDownloadAll={nothing} onCheck={nothing} onCancel={nothing} />)
    for (const html of [board, kit]) {
      expect(html).toContain(status === 'queued' ? '排队中' : '已提交，做好后扣费')
      expect(Boolean(button(html, '取消排队'))).toBe(status === 'queued')
      expect(html).not.toContain('>停止<')
    }
  }
})

it('says on a picture without an image where it is, and nothing once it is there', () => {
  const lost: BoardNode = { ...picture, previewUrl: undefined, pictureProblem: 'elsewhere' }
  expect(drawBoard({}, [lost])).toMatch(/图片在原来的素材文件夹里.*那块硬盘接回来后自动显示/)
  expect(drawBoard({}, [lost])).not.toContain('拖入图片')
  expect(drawBoard({}, [{ ...lost, pictureProblem: 'missing' }])).toContain('没有找到这张图片')
  expect(drawBoard({}, [picture])).not.toContain('原来的素材文件夹')
})
it('keeps an unreadable clip or picture distinct from a blank node and offers a local read only', () => {
  for (const kind of ['image', 'video'] as const) {
    const node = { ...picture, kind, previewUrl: undefined }
    const waiting = drawBoard({}, [node])
    expect(waiting).toContain('正在读取')
    expect(waiting).not.toContain('拖入')
    const failed = drawBoard({ onRetryPicture: nothing }, [{ ...node, pictureProblem: 'unreadable' }])
    expect(failed).toContain('读取失败')
    expect(button(failed, '重新读取')).toContain('data-board-control')
    expect(failed).not.toContain('拖入')
    expect(drawBoard({}, [{ ...node, assetId: undefined }])).toContain('拖入')
  }
})
it('offers to store a paid picture again instead of saying that it may have cost something', () => {
  const html = drawBoard({}, [{ ...picture, previewUrl: undefined, assetId: undefined, state: 'unconfirmed', unsaved: true }])
  expect(html).toMatch(/图片没有存下来.*已经生成并扣费，重新保存不会再扣.*重新保存/)
  expect(html).not.toContain('可能已扣费')
})
/** 选中「海报」，再连上一段文字。 */
function drawLinked(text: string, prompt: string): string {
  const note: BoardNode = { id: 'note', kind: 'text', title: '画面描述', x: 0, y: 300, width: 200, height: 88, text }
  return drawBoard({ prompt, history: startHistory({ nodes: [picture, note], edges: [{ id: 'e', from: 'note', to: 'a' }] }) })
}
function drawEdit(change: Partial<EditImagePageProps> = {}): string {
  const props: EditImagePageProps = {
    features: everything, image: sampleEditable, versions: sampleVersions, currentVersionId: 'current', backgrounds: [], options, onPickImage: nothing, onStop: nothing, onRetry: nothing, onCheck: nothing, onSubmit: nothing,
    onCrop: nothing, onRecrop: nothing, onUndo: nothing, onOpenVersion: nothing, onAddToBoard: nothing, onDownload: nothing, onNotify: nothing, ...change,
  }
  return draw(<EditImagePage {...props} />)
}
function drawTurn(output: GenerationOutput, change: Partial<GenerationOptions> = {}): string {
  return draw(
    <ImageGenerationPage
      features={everything} turns={[{ id: 'turn', prompt: '水面', detail: '', outputs: [output] }]} options={{ ...options, ...change }}
      prompt={{ text: '', references: [], onTextChange: nothing, onAddReference: nothing, onRemoveReference: nothing, onSubmit: nothing }}
      actions={{ onRegenerate: nothing, onRetry: nothing, onStop: nothing, onCheck: nothing }}
      onAddToBoard={nothing} onEdit={nothing} onUpscale={nothing} onDownload={nothing}
    />,
  )
}

describe('canvas copy and template progress', () => {
  it('keeps the progress visible after closing the board menu', () => {
    expect(drawBoard({ duplicating: true })).toContain('正在创建副本…')
    expect(drawBoard({ savingTemplate: true })).toContain('正在保存模板…')
    expect(drawBoard()).not.toMatch(/正在创建副本|正在保存模板/)
  })

  it('disables only the template buttons in use', () => {
    const featured = { id: 'featured', title: '电商', description: [] }
    const templates = [{ id: 'mine', name: '海报', savedLabel: '昨天' }, { id: 'other', name: '封面', savedLabel: '前天' }]
    const html = draw(<TemplatesPage featured={featured} templates={templates} usingTemplates={new Set(['featured', 'mine'])} savingTemplate onUse={nothing} onSaveCurrent={nothing} />)
    expect(button(html, '正在保存模板…')).toContain('disabled=""')
    expect(button(html, '正在使用…')).toContain('disabled=""')
    expect(button(html, '<b>海报</b><small>正在使用…</small></span>')).toContain('disabled=""')
    const other = button(html, '<b>封面</b><small>前天</small></span>')
    expect(other).not.toBe('')
    expect(other).not.toContain('disabled=""')
  })
})

describe('generating from words that are already on the board', () => {
  it('needs no typing when the selected picture or text already has words, and still needs some otherwise', () => {
    expect(button(drawLinked('橙香，傍晚的水面', ''), '生成')).not.toContain('disabled=""')
    expect(button(drawLinked('  ', ''), '生成')).toContain('disabled=""')
    expect(button(drawLinked('  ', '改成傍晚'), '生成')).not.toContain('disabled=""')
    const note: BoardNode = { id: 'note', kind: 'text', title: '文字', x: 0, y: 0, width: 200, height: 88, text: '橙香' }
    expect(button(drawBoard({ prompt: '', initialSelection: ['note'] }, [note]), '生成')).not.toContain('disabled=""')
    expect(button(drawBoard({ prompt: '' }), '生成')).toContain('disabled=""')
    expect(button(drawBoard({ prompt: '', initialSelection: [] }, [picture, note]), '生成')).toContain('disabled=""')
    const standalone = drawTurn({ id: 'o', status: 'done', url: 'a.webp' })
    expect(button(standalone.slice(standalone.indexOf('canvas-floating-prompt')), '生成')).toContain('disabled=""')
  })
})

describe('canvas features switched off from outside', () => {
  const off: CanvasFeatures = { ...everything, video: false, audio: false }

  it('lists only the pages that work, and no heading without pages', () => {
    const column = (features: CanvasFeatures) => draw(<CanvasColumn section="all" boardId={undefined} boards={sampleBoards} features={features} onOpen={nothing} onOpenBoard={nothing} />)
    expect(column(everything)).toContain('生成视频')
    expect(column(off)).not.toContain('视频')
    expect(column({ ...off, image: false, kit: false, upscale: false, prompts: false, templates: false })).not.toMatch(/生成图片|商品套图|高清放大|提示词库|画布模板/)
  })

  it('shows no way into video on the board, in the assistant, or among the assets', () => {
    expect(drawBoard()).toContain('视频')
    expect(drawBoard({ features: off })).not.toMatch(/视频|声音/)
    expect(drawBoard({ features: off, assistantOpen: true })).not.toContain('视频')
    expect(draw(<AssetsPage kinds={['image']} assets={sampleAssets.filter(({ kind }) => kind === 'image')} onOpen={nothing} onFindVideo={nothing} onUpload={nothing} onAddToBoard={nothing} onEdit={nothing} onDownload={nothing} onDelete={nothing} />)).not.toContain('素材类型')
  })

  it('keeps cropping when nothing else works', () => {
    const bare: CanvasFeatures = { image: false, video: false, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false }
    expect(drawEdit({ features: bare })).toContain('裁剪')
    expect(drawEdit({ features: bare })).not.toMatch(/抠图<|局部修改|生成<\/button>/)
    expect(drawBoard({ features: bare })).not.toMatch(/创作助手|描述你想生成的图片|局部修改|放大<\/button>/)
  })
})

describe('canvas model list notices', () => {
  it('offers an explicit switch without displaying or paying for another model in place of an unread one', () => {
    const [openai, google] = sampleImageProviders
    const selections = { ...sampleSelections, image: { ...sampleSelections.image, providerId: 'google', modelIds: { google: 'nano-banana-2' } } }
    const prompt = (image: GenerationOptions['image']) => draw(
      <PromptBar task="image" options={{ ...options, image, selections }} text="山间" references={[]} onTextChange={nothing} onAddReference={nothing} onSubmit={nothing} />,
    )
    for (const partial of [[openai], [{ ...google, models: google.models.slice(0, 1) }]]) {
      const waiting = prompt(partial)
      expect(waiting).toContain('原模型没读到')
      expect(waiting).toContain('另选模型')
      expect(waiting).not.toMatch(/GPT Image|Nano Banana 3/)
      expect(button(waiting, '生成')).toContain('disabled=""')
    }
    const ready = prompt([google])
    expect(ready).toContain('Nano Banana 2')
    expect(button(ready, '生成')).not.toContain('disabled=""')
  })

  it('shows the in-flight submission when returning to the canvas and disables another click', () => {
    const status = draw(<CanvasColumn section="image" boardId={undefined} boards={[]} features={everything} onOpen={nothing} onOpenBoard={nothing} submitting />)
    expect(status).toContain('正在提交')
    expect(button(drawBoard({ submitting: true }), '生成')).toContain('disabled=""')
  })

  it('labels a partial group read explicitly and offers only the read-only retry', () => {
    const status = draw(<CanvasColumn section="all" boardId={undefined} boards={[]} features={everything} onOpen={nothing} onOpenBoard={nothing} modelProblem={{ loading: false, videoOnly: false, groupsIncomplete: true, onReload: nothing }} />)
    expect(status).toContain('有一组没读到，点一下重试')
    expect(status.match(/>重新读取<\/button>/g)).toHaveLength(1)
    expect(button(status, '重新读取')).not.toMatch(/disabled|按用量扣费/)
  })

  it('offers a single read-only retry as soon as the canvas opens and keeps it separate from the generation buttons', () => {
    const column = (loading: boolean, videoOnly = false) => draw(
      <CanvasColumn section="all" boardId={undefined} boards={sampleBoards} features={everything} onOpen={nothing} onOpenBoard={nothing} modelProblem={{ loading, videoOnly, onReload: nothing }} />,
    )
    const failed = column(false)
    expect(failed).toContain('没有读到模型，请检查网络后再试。')
    expect(failed.match(/>重新读取<\/button>/g)).toHaveLength(1)
    expect(button(failed, '重新读取')).not.toMatch(/disabled|按用量扣费/)
    expect(column(true)).toContain('正在读取模型')
    expect(button(column(true), '重新读取')).toContain('disabled=""')
    expect(column(false, true)).toContain('没有读到视频模型')
    expect(draw(<CanvasColumn section="image" boardId={undefined} boards={sampleBoards} features={everything} onOpen={nothing} onOpenBoard={nothing} />)).not.toContain('重新读取')
  })

  it('distinguishes a failed read from a genuinely empty model list and blocks repeat orders', () => {
    const unread = { ...options, image: [], block: 'models-not-read' as const }
    const board = drawBoard({ options: unread })
    expect(board).toContain('模型读取失败')
    expect(board).not.toContain('暂无可用模型')
    expect(button(board, '生成')).toContain('disabled=""')
    const reading = drawBoard({ options: { ...unread, loading: true } })
    expect(reading).toContain('正在读取模型')
    expect(reading).not.toContain('模型读取失败')
    expect(button(reading, '生成')).toContain('disabled=""')
    expect(button(drawTurn({ id: 'o', status: 'done', url: 'a.webp' }, unread), '重新生成')).toContain('disabled=""')
    expect(button(drawTurn({ id: 'o', status: 'failed', charge: 'unknown' }, unread), '重试')).toContain('disabled=""')
  })
})

describe('canvas money wording', () => {
  it('says what a paid button will do before it is clicked', () => {
    expect(button(drawBoard(), '生成')).toContain('title="生成 4 张图片，按用量扣费"')
    expect(button(drawEdit({ start: { tool: 'angle' } }), '生成')).toContain('按用量扣费')
    expect(button(draw(<UpscalePage image={sampleEditable} recent={[]} onPickImage={nothing} onChoose={nothing} onUpscale={nothing} />), '放大并下载')).toContain('在本机处理，不扣费')
    expect(drawEdit({ start: { tool: 'cutout' } })).toContain('在本机处理，不扣费')
  })

  it('turns every paid button off and says why when offline or out of money', () => {
    for (const [block, reason] of [['offline', '网络已断开'], ['insufficient-balance', '余额不足'], ['folder-not-ready', '素材文件夹']] as const) {
      const stopped = { ...options, block }
      const kit = draw(<ProductKitPage {...sampleKit} items={[]} options={stopped} onPickPicture={nothing} onGenerate={nothing} onEdit={nothing} onDownload={nothing} onAddToBoard={nothing} onDownloadAll={nothing} onCheck={nothing} onCancel={nothing} />)
      for (const [html, label] of [[drawBoard({ options: stopped }), '生成'], [drawEdit({ options: stopped, start: { tool: 'angle' } }), '生成'], [kit, '生成套图'], [drawTurn({ id: '1', status: 'failed', charge: 'unknown' }, { block }), '重试']] as const) {
        expect(html).toContain(reason)
        expect(button(html, label)).toContain('disabled=""')
      }
    }
  })

  it('cannot be submitted without a model that does the job', () => {
    expect(button(drawBoard({ options: { ...options, image: [] } }), '生成')).toContain('disabled=""')
    expect(drawBoard({ options: { ...options, image: [] } })).toContain('暂无可用模型')
  })

  it('never says nothing was charged unless that is known', () => {
    expect(drawTurn({ id: '1', status: 'failed', charge: 'not-charged' })).toContain('未扣费')
    for (const html of [drawTurn({ id: '1', status: 'failed', charge: 'unknown' }), drawTurn({ id: '1', status: 'unconfirmed' }), drawBoard({}, [{ ...picture, state: 'failed' }]), drawBoard({}, [{ ...picture, state: 'unconfirmed' }])]) {
      expect(html).toContain('可能已扣费')
      expect(html).not.toContain('未扣费')
    }
    expect(drawTurn({ id: '1', status: 'unsaved' })).toMatch(/已经生成并扣费.*重新保存/)
    expect(drawTurn({ id: '1', status: 'failed', charge: 'not-charged', message: '图片太大' })).toContain('图片太大（未扣费）')
  })

  it('explains a refusal on a board, a picture and an edit without offering a paid retry', () => {
    const refused: GenerationOutput = { id: '1', status: 'rejected', charge: 'unknown' }
    for (const html of [
      drawBoard({}, [{ ...picture, state: 'rejected', charge: 'unknown', assetId: undefined, previewUrl: undefined }]),
      drawTurn(refused),
      drawEdit({ start: { tool: 'mask' }, outputs: [refused] }),
    ]) {
      expect(html).toContain('描述没通过审核，换个说法再试')
      expect(html).toContain('可能已扣费')
      expect(button(html, '改描述')).not.toBe('')
      expect(button(html, '重试')).toBe('')
      expect(button(html, '重新生成')).toBe('')
    }
    const failed = drawBoard({}, [{ ...picture, state: 'failed', failureMessage: '参考图过大。', charge: 'not-charged' }])
    expect(failed).toContain('参考图过大。')
    expect(failed).toContain('未扣费')
    expect(button(failed, '重试')).not.toBe('')
  })

  it('asks only to look the result up when it is unclear, never to generate again', () => {
    const html = drawEdit({ start: { tool: 'angle' }, outputs: [{ id: '1', status: 'unconfirmed' }, { id: '2', status: 'running' }] })
    expect(html).toContain('查询结果')
    expect(html).not.toContain('重试')
    expect(html).toContain('正在生成，还有 1 张')
    expect(button(html, '生成')).toContain('disabled=""')
  })
})

describe('canvas pictures shown as they are', () => {
  const upscale = (change: Partial<ComponentProps<typeof UpscalePage>> = {}) => draw(<UpscalePage image={{ id: 'room', url: 'room.webp', width: 700, height: 467 }} recent={[]} onPickImage={nothing} onChoose={nothing} onUpscale={nothing} {...change} />)

  it('compares nothing before the picture is enlarged, then uses the size that was really made', () => {
    const before = upscale()
    expect(before).toContain('原图，700 × 467')
    expect(before).toContain('放大后会变成 2800 × 1868')
    expect(before).not.toMatch(/放大前|拖动对比/)
    expect(before.match(/<img/g)).toHaveLength(1)
    const after = upscale({ enlarged: { url: 'large.webp', width: 1400, height: 934 } })
    expect(after).toContain('放大前，700 × 467')
    expect(after).toContain('放大后，1400 × 934')
    // 倍数还停在 4 倍，那是下一次的事，不改眼前这张的尺寸。
    expect(after).toContain('放大后会变成 2800 × 1868')
    expect(upscale({ enlarged: { url: 'large.webp', width: 2800, height: 1868 } })).not.toContain('会变成')
  })

  it('shows the cropped picture without the old frame, and cannot crop twice at once', () => {
    const crop = { x: 0, y: 0, width: 300, height: 300 }
    expect(drawEdit({ start: { tool: 'crop', crop } })).toContain('300 × 300')
    const cropped = drawEdit({ start: { tool: 'crop', crop }, cropped: true })
    expect(cropped).toContain('已裁剪为 1024 × 1536')
    expect(cropped).toContain('重新裁剪')
    expect(cropped).not.toContain('300 × 300')
    expect(button(drawEdit({ start: { tool: 'crop' }, cropping: true }), '正在裁剪')).toContain('disabled=""')
  })

  it('offers a way out of a refused picture that really exists on that page', () => {
    const refused: GenerationOutput = { id: '1', status: 'rejected', charge: 'not-charged' }
    const kit = (styleUrl: string | undefined) => draw(<ProductKitPage {...sampleKit} styleUrl={styleUrl} items={[{ id: 'main', output: refused }]} options={options} onPickPicture={nothing} onGenerate={nothing} onEdit={nothing} onDownload={nothing} onAddToBoard={nothing} onDownloadAll={nothing} onCheck={nothing} onCancel={nothing} />)
    expect(button(kit('style.webp'), '更换参考风格')).not.toBe('')
    expect(button(kit(undefined), '更换商品图')).not.toBe('')
    expect(kit('style.webp')).not.toContain('修改描述')
    expect(kit('style.webp')).not.toContain('改描述')
    expect(button(drawTurn(refused), '改描述')).not.toBe('')
    expect(button(drawEdit({ start: { tool: 'mask' }, outputs: [refused] }), '改描述')).not.toBe('')
    expect(button(drawEdit({ start: { tool: 'angle' }, outputs: [refused] }), '更换图片')).not.toBe('')
  })

  it('keeps an earlier kit picture that is still unclear within reach', () => {
    const html = draw(<ProductKitPage {...sampleKit} items={[{ id: 'main', output: { id: 'new', status: 'done', url: 'a.webp' }, earlierIds: ['old'] }]} options={options} onPickPicture={nothing} onGenerate={nothing} onEdit={nothing} onDownload={nothing} onAddToBoard={nothing} onDownloadAll={nothing} onCheck={nothing} onCancel={nothing} />)
    expect(html).toContain('之前有 1 张没拿到')
    expect(html).toContain('可能已扣费，查询不会再扣')
    expect(button(html, '查询结果')).not.toBe('')
  })
})

describe('canvas saving', () => {
  it('never claims to be saved, and says so when it is not', () => {
    expect(drawBoard()).not.toMatch(/已保存|未能保存/)
    expect(drawBoard({ saveProblem: 'failed' })).toContain('未能保存，点此重试')
    expect(drawBoard({ saveProblem: 'changed-elsewhere' })).toContain('点此另存这份')
  })

  it('lists boards that cannot be opened instead of hiding them', () => {
    const html = draw(<AllBoardsPage boards={[{ id: 'x', name: '旧画布', editedLabel: '昨天', problem: 'damaged' }]} onNew={nothing} onOpen={nothing} />)
    expect(html).toContain('旧画布')
    expect(html).toContain('原文件还留着')
    expect(html).toMatch(/canvas-board-card" disabled=""/)
  })
})

describe('old canvases', () => {
  it('offers the ones that are not imported yet and promises to leave them alone', () => {
    const classic = { boards: [{ id: 'old', name: '春季海报', editedLabel: '11 月 3 日', nodeCount: 18 }], onImport: nothing }
    const html = draw(<AllBoardsPage boards={[]} classic={classic} onNew={nothing} onOpen={nothing} />)
    expect(html).toContain('春季海报')
    expect(html).toContain('旧的不会改动')
    expect(button(draw(<AllBoardsPage boards={[]} classic={{ ...classic, importingId: 'old' }} onNew={nothing} onOpen={nothing} />), '正在导入')).toContain('disabled=""')
    expect(draw(<AllBoardsPage boards={[]} classic={{ ...classic, boards: [] }} onNew={nothing} onOpen={nothing} />)).not.toContain('旧版画布')
  })
})

describe('canvas board', () => {
  it('gives all nodes one Tab stop and names them for screen readers', () => {
    const html = drawBoard({}, [picture, { ...picture, id: 'b', x: 300 }, { ...picture, id: 'c', x: 600 }])
    expect(html.match(/data-node="\w+" role="group" tabindex="0"/gi)).toHaveLength(1)
    expect(html).toContain('海报，已选中')
  })

  it('writes shortcuts the way the system does', () => {
    expect(drawBoard()).toContain('title="撤销 Ctrl Z"')
    expect(drawBoard({ platform: 'linux' })).toContain('title="撤销 Ctrl Z"')
    expect(drawBoard({ platform: 'macos' })).toContain('title="撤销 ⌘Z"')
    expect(drawBoard({ platform: 'macos' })).not.toContain('Ctrl')
  })

  it('hides the prompt when a video, a sound or a group is selected', () => {
    for (const kind of ['video', 'audio', 'group'] as const) expect(drawBoard({}, [{ ...picture, kind }])).not.toContain('描述你想生成')
    expect(drawBoard({}, [{ ...picture, kind: 'text' }])).toContain('描述你想生成的图片')
  })

  it('lets prompts be kept', () => {
    const html = draw(<PromptLibraryPage prompts={samplePrompts.map((prompt, index) => ({ ...prompt, favorite: index === 0 }))} onUse={nothing} onCopy={nothing} onFavorite={nothing} onDeletePrompt={nothing} />)
    expect(html.match(/aria-label="取消收藏"/g)).toHaveLength(1)
    expect(sampleTurns().length).toBeGreaterThan(0)
  })
})

describe('canvas prompts', () => {
  const assistant = (change: Partial<ComponentProps<typeof CreationAssistant>> = {}) => draw(<CreationAssistant prompts={samplePrompts} onFavorite={nothing} onDeletePrompt={nothing} onAdd={nothing} onClose={nothing} {...change} />)

  it('offers the prompts beside the board without any button that pays', () => {
    const html = assistant()
    expect(html.match(/aria-label="添加到画布，/g)).toHaveLength(samplePrompts.length)
    expect(html).not.toMatch(/生成 \d 张|扣费|发送/)
  })

  it('distinguishes deleting saved words from unfavoriting a preset in both lists', () => {
    const prompts = [
      { id: 'own', origin: 'mine' as const, title: '自己写的', category: '场景', text: '湖面', favorite: true },
      { id: 'preset', origin: 'official' as const, title: '现成的', category: '我的', text: '海边', favorite: true },
    ]
    const list = { prompts, onFavorite: nothing, onDeletePrompt: nothing }
    for (const html of [assistant(list), draw(<PromptLibraryPage {...list} onUse={nothing} onCopy={nothing} />)]) {
      expect(html.match(/aria-label="删除提示词"/g)).toHaveLength(1)
      expect(html.match(/aria-label="取消收藏"/g)).toHaveLength(1)
      expect(html.indexOf('aria-label="删除提示词"')).toBeLessThan(html.indexOf('现成的'))
    }
  })

  it('can be opened on an empty board', () => {
    const html = drawBoard({ assistantOpen: true }, [])
    expect(html).toContain('搜索提示词')
    expect(button(html, '创作助手')).not.toContain('disabled')
  })

  it('offers to keep the selected text only when a text with words is selected', () => {
    const text = { ...picture, kind: 'text' as const, assetId: undefined, previewUrl: undefined }
    expect(drawBoard({ assistantOpen: true }, [{ ...text, text: '暖橙背景' }])).toContain('收藏选中的文字')
    expect(drawBoard({ assistantOpen: true }, [{ ...text, text: '  ' }])).not.toContain('收藏选中的文字')
    expect(drawBoard({ assistantOpen: true })).not.toContain('收藏选中的文字')
  })

  it('writes the words on a card that has no picture', () => {
    const html = draw(<PromptLibraryPage prompts={[{ id: 'a', category: '插画', title: '水彩小镇', text: '水彩插画，依山而建' }]} onUse={nothing} onCopy={nothing} onFavorite={nothing} onDeletePrompt={nothing} />)
    expect(html).toContain('class="words"')
    expect(html).not.toContain('<img')
  })

  it('finds a prompt by several words in any order, and lists only categories that have something', () => {
    const find = (search: string) => samplePrompts.filter((prompt) => matchesPrompt(prompt, search)).map(({ title }) => title)
    expect(find('草莓 食物')).toEqual(['奶油蛋糕'])
    expect(find('  ')).toHaveLength(samplePrompts.length)
    expect(find('没有这个词')).toEqual([])
    expect(listCategories(samplePrompts)).toEqual(['全部', '商品图', '海报', '场景', '食物', '我的收藏'])
  })

  it('says when the prompts could not be read and lets the customer try again', () => {
    expect(button(assistant({ prompts: [], status: 'failed', onReload: nothing }), '重试')).not.toBe('')
    expect(assistant({ prompts: [], status: 'loading' })).toContain('正在读取')
  })
})

describe('canvas video page', () => {
  function drawClip(output: GenerationOutput | null, unavailable?: string, text = '跑鞋', grabbing?: string): string {
    return draw(
      <VideoGenerationPage
        turns={output ? [{ id: 'turn', prompt: text, detail: '', durationLabel: '0:05', output }] : []} unavailable={unavailable} options={options} grabbing={grabbing}
        prompt={{ text: '跑鞋', references: [], onTextChange: nothing, onAddReference: nothing, onRemoveReference: nothing, onSubmit: nothing }}
        actions={{ onRegenerate: nothing, onRetry: nothing, onStop: nothing, onCheck: nothing }} onEditAgain={nothing} onFindVideo={nothing} onAddToBoard={nothing} onGrabFrame={nothing} onDownload={nothing}
      />,
    )
  }

  it('does not call it "no model" while the models are still being read', () => {
    const bar = (loading: boolean) => draw(<VideoGenerationPage turns={[]} options={{ ...options, video: [], loading }} prompt={{ text: '', references: [], onTextChange: nothing, onAddReference: nothing, onRemoveReference: nothing, onSubmit: nothing }} actions={{ onRegenerate: nothing, onRetry: nothing, onStop: nothing, onCheck: nothing }} onEditAgain={nothing} onFindVideo={nothing} onAddToBoard={nothing} onGrabFrame={nothing} onDownload={nothing} />)
    expect(bar(true)).toContain('正在读取模型')
    expect(bar(true)).not.toContain('暂无可用模型')
    expect(bar(false)).toContain('暂无可用模型')
  })

  it('offers only to edit the description of a rejected video', () => {
    const refused = drawClip({ id: 'o', status: 'rejected', charge: 'unknown' })
    expect(refused).toContain('描述没通过审核，换个说法再试')
    expect(button(refused, '改描述')).not.toBe('')
    expect(button(refused, '重试')).toBe('')
    expect(button(refused, '重新生成')).toBe('')
  })

  it('disables editing a rejected prompt only while the video prompt is unavailable', () => {
    const output = { id: 'clip', status: 'rejected', charge: 'unknown' } as const
    expect(button(drawClip(output, '当前账号没有能用的视频模型。'), '改描述')).toContain('disabled')
    expect(button(drawClip(output), '改描述')).not.toContain('disabled')
  })

  it('labels only the clip being captured and keeps other clips from starting a second capture', () => {
    const output = { id: 'clip', status: 'done', url: 'cover.webp' } as const
    expect(button(drawClip(output, undefined, '竖屏', 'clip'), '正在截取')).toContain('disabled')
    expect(button(drawClip(output, undefined, '横屏', 'other'), '截取画面')).toContain('disabled')
    expect(button(drawClip(output), '截取画面')).not.toContain('disabled')
  })

  it('says that a failed clip may have been charged and where to check', () => {
    const failed = drawClip({ id: 'o', status: 'failed', charge: 'unknown' })
    expect(failed).toContain('<b>生成失败</b><span>可能已扣费，请到用量明细核对</span>')
    expect(button(failed, '重试')).toContain('重做这一段，按用量扣费')
    expect(drawClip({ id: 'o', status: 'failed', charge: 'not-charged', message: '没有发出去' })).toContain('没有发出去（未扣费）')
    expect(drawClip({ id: 'o', status: 'unsaved' })).toContain('<b>视频没有存下来</b><span>已经做好，可能已扣费；重新保存不会再扣</span>')
    expect(drawClip({ id: 'o', status: 'unconfirmed' })).toContain('可能已扣费，请到用量明细核对；查询不会再扣')
    expect(drawClip({ id: 'o', status: 'insufficient-balance', charge: 'unknown' })).toContain('已暂停生成（可能已扣费，请到用量明细核对）')
    expect(drawClip({ id: 'o', status: 'insufficient-balance', charge: 'not-charged' })).toContain('已暂停生成（未扣费）')
    expect(drawClip({ id: 'o', status: 'queued', ahead: 2 })).toContain('前面还有 2 段')
  })

  it('says so when the description of a clip was not kept', () => {
    expect(drawClip({ id: 'o', status: 'running' }, undefined, '')).toContain('描述没有留下来</b>')
    expect(drawClip({ id: 'o', status: 'running' })).toContain('跑鞋</b>')
  })

  // The main process names these buttons in what it tells the customer, see outputMessages in canvas-turns.ts.
  it.each([
    ['unconfirmed', '查询结果'],
    ['unsaved', '重新保存'],
  ] as const)('offers one way on for a clip that is %s, and no second order', (status, label) => {
    const html = drawClip({ id: 'o', status })
    expect(button(html, label)).not.toBe('')
    expect(button(html, '重试')).toBe('')
    expect(button(html, '重新生成')).toBe('')
  })

  it('says while waiting that it takes minutes and that the app may be closed', () => {
    const running = drawClip({ id: 'o', status: 'running' })
    expect(running).toContain('正在生成，可能要几分钟')
    expect(running).toContain('提交后可以关掉软件，下次打开接着取')
    expect(drawClip({ id: 'o', status: 'queued' })).not.toContain('关掉软件')
  })

  it('offers to stop only what has not been sent yet', () => {
    expect(button(drawClip({ id: 'o', status: 'queued' }), '停止')).not.toBe('')
    expect(button(drawClip({ id: 'o', status: 'running' }), '停止')).toBe('')
  })

  it('gives the reason instead of a prompt when no model can be used, and keeps what was made', () => {
    const empty = drawClip(null, '当前账号暂时不能生成视频。')
    expect(empty).toContain('当前账号暂时不能生成视频。')
    expect(empty).not.toContain('描述你想生成的视频')
    expect(button(empty, '生成')).toBe('')
    const kept = drawClip({ id: 'o', status: 'failed', charge: 'unknown' }, '当前账号没有能用的视频模型。')
    expect(kept).toContain('当前账号没有能用的视频模型。')
    expect(button(kept, '重试')).toContain('disabled')
    const made = drawClip({ id: 'o', status: 'done', url: 'cover.webp' }, '当前账号没有能用的视频模型。')
    expect(button(made, '重新生成')).toContain('disabled')
    expect(button(made, '导出 MP4')).not.toContain('disabled')
  })

  it('offers no empty video box while files cannot be dropped in, and still shows a clip on a board', () => {
    const film: BoardNode = { ...picture, kind: 'video', title: '短片', mediaUrl: 'film.mp4', durationLabel: '0:05' }
    const html = drawBoard({ features: { ...everything, videoFiles: undefined } }, [film])
    expect(html).not.toContain('title="视频"')
    expect(html).toContain('播放短片')
    expect(html).toContain('0:05')
  })
})
