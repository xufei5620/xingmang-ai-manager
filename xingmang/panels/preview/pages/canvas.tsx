import { useState } from 'react'
import {
  canvasScreens, idleAssistant, sampleAssets, sampleAssistant, sampleBackgrounds, sampleBoard, sampleBoards, sampleEditable, sampleFeatured, sampleImageProviders, sampleKit, sampleKitItems, samplePrompts,
  sampleSelections, sampleTemplates, sampleTurns, sampleUpscale, sampleUpscaleRecent, sampleVersions, sampleVideoProviders, sampleVideoTurns, sampleWideImage, withPlannedNodes, type CanvasScreen,
} from '../../fixtures/canvas'
import { startHistory, type BoardHistory } from '../../pages/canvas/board/board-history'
import { createNode } from '../../pages/canvas/board/board-model'
import { CanvasBoard, type CanvasBoardProps } from '../../pages/canvas/board/CanvasBoard'
import { CanvasPage } from '../../pages/canvas/CanvasPage'
import { EditImagePage } from '../../pages/canvas/EditImagePage'
import { ImageGenerationPage, VideoGenerationPage } from '../../pages/canvas/GenerationPages'
import { AllBoardsPage, AssetsPage, PromptLibraryPage, TemplatesPage } from '../../pages/canvas/LibraryPages'
import { ProductKitPage } from '../../pages/canvas/ProductKitPage'
import { UpscalePage } from '../../pages/canvas/UpscalePage'
import type { AssistantState, CanvasSection, EditTool, GenerationOptions, GenerationTurn } from '../../pages/canvas/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function openBoard(id: string | undefined, planned?: CanvasScreen['planned']): { history: BoardHistory; prompt: string } {
  const { document, prompt } = sampleBoard(id ?? '')
  return { prompt, history: startHistory(planned ? withPlannedNodes(document, planned === 'done' ? undefined : planned) : document) }
}

/** 点着看用的：生成、存盘都是假的，只在这个窗口里记着。 */
function CanvasPreview({ screen, context }: { screen: CanvasScreen; context: PreviewContext }) {
  const { notify, notYet } = context
  const [section, setSection] = useState<CanvasSection>(screen.section)
  const [boards, setBoards] = useState(sampleBoards)
  const [boardId, setBoardId] = useState(screen.boardId)
  const [board, setBoard] = useState(() => openBoard(screen.boardId, screen.planned))
  const [assistant, setAssistant] = useState<AssistantState>(screen.assistant ?? idleAssistant)
  const [assistantOpen, setAssistantOpen] = useState(screen.assistant !== undefined)
  const [selections, setSelections] = useState(sampleSelections)
  const [turns, setTurns] = useState<ReadonlyArray<GenerationTurn>>(() => sampleTurns(screen.output))
  const [prompt, setPrompt] = useState('')
  const [videoPrompt, setVideoPrompt] = useState('')
  const [editTool, setEditTool] = useState<EditTool>()
  const [assets, setAssets] = useState(sampleAssets)
  const [assetId, setAssetId] = useState(screen.assetId)
  const [kitItems, setKitItems] = useState(sampleKitItems)

  const options: GenerationOptions = { image: sampleImageProviders, video: sampleVideoProviders, selections, onSelectionChange: (task, selection) => setSelections((current) => ({ ...current, [task]: selection })) }
  const setHistory: CanvasBoardProps['onHistoryChange'] = (update) => setBoard((current) => ({ ...current, history: update(current.history) }))
  const entry = boards.find(({ id }) => id === boardId)

  function showBoard(id: string | undefined) {
    setBoardId(id)
    setBoard(openBoard(id))
    setAssistantOpen(false)
    setAssistant(idleAssistant)
    setSection('board')
  }
  function editImage(tool: EditTool = 'mask') {
    setEditTool(tool)
    setSection('edit')
  }
  function askAssistant(question: string) {
    setAssistant({ ...sampleAssistant('planning'), question })
    window.setTimeout(() => setAssistant(sampleAssistant('planned', question)), 900)
  }
  function addPlan() {
    setHistory((current) => startHistory(withPlannedNodes(current.present, 'planned')))
    setAssistant(sampleAssistant('added', assistant.question))
    notify({ text: '已添加 3 个节点', actionLabel: '撤销', onAction: () => { showBoard(boardId); setAssistantOpen(true) } })
  }
  function generatePlan() {
    const setStates = (state: 'running' | undefined) => setHistory((current) => ({ ...current, present: { ...current.present, nodes: current.present.nodes.map((node) => node.state ? { ...node, state } : node) } }))
    setStates('running')
    setAssistant(sampleAssistant('generating', assistant.question))
    window.setTimeout(() => {
      setStates(undefined)
      setAssistant(sampleAssistant('done', assistant.question))
      notify({ text: '已生成 3 张图片' })
    }, 1800)
  }
  function submitTurn() {
    const id = `turn-${turns.length}`
    setTurns([...turns, { id, prompt: prompt.trim(), detail: 'GPT Image 2.6 Flare', outputs: Array.from({ length: selections.image.amount }, (_, index) => ({ id: `${id}-${index}`, status: 'running' as const })) }])
    setPrompt('')
  }

  const page = {
    all: () => <AllBoardsPage boards={boards} onNew={() => showBoard(undefined)} onOpen={showBoard} />,
    board: () => (
      <CanvasBoard
        key={boardId ?? 'new'}
        name={entry?.name ?? '新画布'}
        history={board.history}
        onHistoryChange={setHistory}
        prompt={board.prompt}
        onPromptChange={(text) => setBoard((current) => ({ ...current, prompt: text }))}
        options={options}
        initialView={boardId === screen.boardId ? screen.view : undefined}
        initialSelection={['poster']}
        assistantOpen={assistantOpen}
        onAssistantToggle={setAssistantOpen}
        assistant={{ state: assistant, provider: { name: 'DeepSeek', logo: 'deepseek' }, onAsk: askAssistant, onAdd: addPlan, onGenerate: generatePlan, onVoice: notYet }}
        onRetrySave={notYet}
        onRename={(name) => setBoards((current) => current.map((item) => item.id === boardId ? { ...item, name } : item))}
        onDuplicate={notYet}
        onSaveTemplate={() => notify({ text: '已保存为模板' })}
        onDelete={notYet}
        onGenerate={({ center }) => {
          const node = createNode('image', crypto.randomUUID(), center, { state: 'running' })
          setHistory((current) => ({ ...current, past: [...current.past, current.present], present: { ...current.present, nodes: [...current.present.nodes, node] } }))
        }}
        onImport={(files, center) => {
          for (const [index, file] of (files ?? []).entries()) {
            if (!file.type.startsWith('image/')) continue
            const node = createNode('image', crypto.randomUUID(), { x: center.x + index * 30, y: center.y + index * 30 }, { title: file.name, previewUrl: URL.createObjectURL(file) })
            setHistory((current) => ({ ...current, past: [...current.past, current.present], present: { ...current.present, nodes: [...current.present.nodes, node] } }))
          }
          if (!files) notYet()
        }}
        onVoice={notYet}
        onEditImage={(_, tool) => editImage(tool)}
        onUpscaleImage={() => setSection('upscale')}
        onExport={notYet}
      />
    ),
    image: () => (
      <ImageGenerationPage
        turns={turns}
        options={options}
        prompt={{ text: prompt, references: [], onTextChange: setPrompt, onAddReference: notYet, onRemoveReference: notYet, onVoice: notYet, onSubmit: submitTurn }}
        actions={{ onRegenerate: notYet, onStop: notYet, onCheck: notYet, onRecharge: () => context.goTo('recharge') }}
        onAddToBoard={() => showBoard('perfume')}
        onEdit={(_, tool) => editImage(tool)}
        onUpscale={() => setSection('upscale')}
        onDownload={notYet}
      />
    ),
    video: () => (
      <VideoGenerationPage
        turns={sampleVideoTurns}
        options={options}
        prompt={{ text: videoPrompt, references: [], onTextChange: setVideoPrompt, onAddReference: notYet, onRemoveReference: notYet, onVoice: notYet, onSubmit: notYet }}
        actions={{ onRegenerate: notYet, onStop: notYet, onCheck: notYet, onRecharge: () => context.goTo('recharge') }}
        onAddToBoard={() => showBoard('perfume')}
        onGrabFrame={notYet}
        onDownload={notYet}
      />
    ),
    edit: () => (
      <EditImagePage
        key={editTool}
        image={screen.edit?.wide && !editTool ? sampleWideImage : sampleEditable}
        versions={sampleVersions}
        currentVersionId="current"
        backgrounds={sampleBackgrounds}
        options={options}
        start={editTool ? { tool: editTool } : screen.edit}
        onPickImage={notYet}
        onSubmit={notYet}
        onCrop={() => {}}
        onUndo={notYet}
        onOpenVersion={notYet}
        onAddToBoard={() => showBoard('perfume')}
        onDownload={notYet}
        onNotify={notify}
      />
    ),
    kit: () => (
      <ProductKitPage
        {...sampleKit}
        items={kitItems}
        options={options}
        onPickPicture={notYet}
        onGenerate={(ids) => setKitItems((current) => [...current.filter(({ id }) => !ids.includes(id)), ...ids.map((id) => ({ id, output: { id: `kit-${id}`, status: 'running' as const } }))])}
        onEdit={() => editImage()}
        onDownload={notYet}
        onAddToBoard={() => showBoard('perfume')}
        onDownloadAll={notYet}
        onRecharge={() => context.goTo('recharge')}
        onCheck={notYet}
      />
    ),
    upscale: () => <UpscalePage image={sampleUpscale} recent={sampleUpscaleRecent} onPickImage={notYet} onChoose={notYet} onUpscale={notYet} />,
    assets: () => (
      <AssetsPage
        assets={assets}
        openId={assetId}
        onOpen={setAssetId}
        onUpload={notYet}
        onAddToBoard={() => showBoard('perfume')}
        onEdit={() => editImage()}
        onDownload={notYet}
        onDelete={(id) => {
          const before = assets
          const index = assets.findIndex((asset) => asset.id === id)
          const left = assets.filter((asset) => asset.id !== id)
          setAssets(left)
          setAssetId(left[Math.min(index, left.length - 1)]?.id)
          notify({ text: '已删除', actionLabel: '撤销', onAction: () => setAssets(before) })
        }}
      />
    ),
    prompts: () => <PromptLibraryPage prompts={samplePrompts} onUse={({ text }) => { setPrompt(text); setSection('image') }} onCopy={() => notify({ text: '已复制' })} />,
    templates: () => <TemplatesPage featured={sampleFeatured} templates={sampleTemplates} onUse={() => showBoard('perfume')} onSaveCurrent={notYet} />,
  } satisfies Record<CanvasSection, () => React.ReactNode>

  return (
    <CanvasPage back={screen.fromApps ? context.back : { ...context.back, label: '首页' }} section={section} boardId={boardId} boards={boards} onOpen={(next) => { setEditTool(undefined); setSection(next) }} onOpenBoard={showBoard}>
      {page[section]()}
    </CanvasPage>
  )
}

export default definePreviewPage<CanvasScreen>({
  id: 'canvas',
  place: 'main',
  data: canvasScreens.board,
  scenarios: {
    应用2_无限画布: { data: canvasScreens.board },
    应用2_无限画布_更多操作: { open: '更多操作', data: canvasScreens.boardMenu },
    应用2_全部画布: { data: canvasScreens.all },
    应用2_新建画布: { data: canvasScreens.newBoard },
    应用2_生成图片: { data: canvasScreens.image },
    应用2_生成图片_未通过审核: { data: canvasScreens.imageRejected },
    应用2_生成图片_失败: { data: canvasScreens.imageFailed },
    应用2_生成视频: { data: canvasScreens.video },
    应用2_修改图片1_圈选: { data: canvasScreens.editMask },
    应用2_修改图片2_裁剪: { data: canvasScreens.editCrop },
    应用2_修改图片3_已裁剪: { data: canvasScreens.editCropped },
    应用2_修改图片4_调整角度: { data: canvasScreens.editAngle },
    应用2_修改图片5_更换背景: { data: canvasScreens.editBackground },
    应用2_修改图片6_扩展画面: { data: canvasScreens.editExtend },
    应用2_修改图片_深色: { theme: 'dark', data: canvasScreens.editBrush },
    应用2_商品套图: { data: canvasScreens.kit },
    应用2_高清放大: { data: canvasScreens.upscale },
    应用2_我的素材: { data: canvasScreens.assets },
    应用2_我的素材_查看大图: { data: canvasScreens.assetOpen },
    应用2_提示词库: { data: canvasScreens.prompts },
    应用2_画布模板: { data: canvasScreens.templates },
    应用2_创作助手1_打开: { data: canvasScreens.assistantOpen },
    应用2_创作助手2_规划: { data: canvasScreens.assistantPlanned },
    应用2_创作助手3_添加到画布: { data: canvasScreens.assistantAdded },
    应用2_创作助手4_已生成: { data: canvasScreens.assistantDone },
  },
  draw: (screen, context) => <CanvasPreview screen={screen} context={context} />,
})
