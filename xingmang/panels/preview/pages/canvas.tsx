import { useEffect, useRef, useState } from 'react'
import {
  canvasExtraScreens, canvasScreens, idleAssistant, sampleAssets, sampleAssistant, sampleBackgrounds, sampleBoard, sampleBoards, sampleEditable, sampleFeatured, sampleImageProviders, sampleKit, sampleKitItems, samplePrompts,
  sampleSelections, sampleTemplates, sampleTurns, sampleUpscale, sampleUpscaleRecent, sampleVersions, sampleVideoProviders, sampleVideoTurns, sampleWideImage, withPlannedNodes, type CanvasScreen,
} from '../../fixtures/canvas'
import { addGenerated, applyResult, record, startHistory, type BoardHistory } from '../../pages/canvas/board/board-history'
import { placePictures, type NewPicture } from '../../pages/canvas/board/board-model'
import { CanvasBoard, type BoardClip, type CanvasBoardProps } from '../../pages/canvas/board/CanvasBoard'
import { CanvasPage } from '../../pages/canvas/CanvasPage'
import { EditImagePage } from '../../pages/canvas/EditImagePage'
import { ImageGenerationPage, VideoGenerationPage } from '../../pages/canvas/GenerationPages'
import { AllBoardsPage, AssetsPage, PromptLibraryPage, TemplatesPage } from '../../pages/canvas/LibraryPages'
import { ProductKitPage } from '../../pages/canvas/ProductKitPage'
import { UnresolvedDialog } from '../../pages/canvas/UnresolvedDialog'
import { UpscalePage } from '../../pages/canvas/UpscalePage'
import type { AssistantState, CanvasFeatures, CanvasSection, CropBox, EditableImage, EditTool, GenerationOptions, GenerationTurn } from '../../pages/canvas/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

const everything: CanvasFeatures = { image: true, video: true, kit: true, upscale: true, cutout: true, prompts: true, templates: true, assistant: true, audio: true }

function openBoard(id: string | undefined, planned?: CanvasScreen['planned']): { history: BoardHistory; prompt: string } {
  const { document, prompt } = sampleBoard(id ?? '')
  return { prompt, history: startHistory(planned ? withPlannedNodes(document, planned === 'done' ? undefined : planned) : document) }
}

/** 界面稿没有画的几种（断网、没余额、五百格），网址后面加 `&canvas=名字` 打开。 */
function extraScreen(): CanvasScreen | undefined {
  const name = new URLSearchParams(window.location.search).get('canvas')
  return name === null ? undefined : canvasExtraScreens[name]
}

/** 真的裁一张出来，跟装好的软件里一样是新的一版。 */
async function cropSample({ url, width: across }: EditableImage, { x, y, width, height }: CropBox): Promise<EditableImage> {
  const source = new Image()
  source.src = url
  await source.decode()
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(width), height: Math.round(height) })
  const scale = source.naturalWidth / across
  canvas.getContext('2d')?.drawImage(source, x * scale, y * scale, width * scale, height * scale, 0, 0, canvas.width, canvas.height)
  return { id: 'cropped', url: canvas.toDataURL(), width: canvas.width, height: canvas.height }
}

/** 点着看用的：生成、存盘都是假的，只在这个窗口里记着。 */
function CanvasPreview({ screen, context }: { screen: CanvasScreen; context: PreviewContext }) {
  const { notify, notYet } = context
  const submissions = useRef(0)
  const clipboard = useRef<BoardClip | null>(null)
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
  const [assets, setAssets] = useState(screen.pagedAssets ? sampleAssets.slice(0, 5) : sampleAssets)
  const [assetId, setAssetId] = useState(screen.assetId)
  const [kitItems, setKitItems] = useState(() => screen.kitEarlier ? sampleKitItems.map((item) => item.id === 'banner' ? { ...item, earlierIds: ['kit-banner-old'] } : item) : sampleKitItems)
  const [cropped, setCropped] = useState<EditableImage>()
  const [versionId, setVersionId] = useState('current')
  const [prompts, setPrompts] = useState(samplePrompts)

  const features: CanvasFeatures = { ...everything, ...screen.features }
  const options: GenerationOptions = { block: screen.block, onRecharge: () => context.goTo('recharge'), onChooseFolder: notYet, image: sampleImageProviders, video: sampleVideoProviders, selections, onSelectionChange: (task, selection) => setSelections((current) => ({ ...current, [task]: selection })) }
  const setHistory: CanvasBoardProps['onHistoryChange'] = (update) => setBoard((current) => ({ ...current, history: update(current.history) }))
  const entry = boards.find(({ id }) => id === boardId)

  function showBoard(id: string | undefined) {
    setBoardId(id)
    setBoard(openBoard(id))
    setAssistantOpen(false)
    setAssistant(idleAssistant)
    setSection('board')
  }
  const sampleImage = screen.edit?.wide && !editTool ? sampleWideImage : sampleEditable
  const version = sampleVersions.find(({ id }) => id === versionId)
  const editing = cropped ?? (version && versionId !== 'current' ? { ...sampleImage, id: versionId, url: version.url } : sampleImage)
  const startCrop = screen.edit?.cropped ? screen.edit.crop : undefined
  useEffect(() => {
    if (startCrop) void cropSample(sampleEditable, startCrop).then(setCropped)
  }, [startCrop])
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
  const [unresolved, setUnresolved] = useState(Boolean(screen.unresolved))
  /** 演示里不真的发，只让点了几次看得出来。 */
  function submitted() {
    submissions.current += 1
    notify({ text: `已提交 ${submissions.current} 次` })
  }
  const [editOutputs, setEditOutputs] = useState(screen.editOutputs)
  function stopTurn() {
    if (!screen.finishesOnStop) return notYet()
    setTurns((current) => current.map((turn) => ({ ...turn, outputs: turn.outputs.map((output) => output.status === 'done' ? output : { id: output.id, status: 'done', url: sampleEditable.url }) })))
  }
  function submitTurn() {
    const id = `turn-${turns.length}`
    setTurns([...turns, { id, prompt: prompt.trim(), detail: 'GPT Image 2.6 Flare', outputs: Array.from({ length: selections.image.amount }, (_, index) => ({ id: `${id}-${index}`, status: 'running' as const })) }])
    setPrompt('')
  }

  const page = {
    all: () => <AllBoardsPage boards={boards} classic={screen.classic && { boards: screen.classic, onImport: () => submitted() }} onNew={() => showBoard(undefined)} onOpen={showBoard} />,
    board: () => (
      <CanvasBoard
        key={boardId ?? 'new'}
        features={features}
        platform={context.platform}
        clipboard={clipboard}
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
        saveProblem={screen.saveProblem}
        onDelete={() => {
          const before = boards
          setBoards(boards.filter(({ id }) => id !== boardId))
          setSection('all')
          notify({ text: '画布已删除', actionLabel: '撤销', onAction: () => setBoards(before) })
        }}
        onNotify={notify}
        onGenerate={({ task, targetId, fromIds, center }) => {
          const pictures = Array.from({ length: selections[task].amount }, (): NewPicture => ({ id: crypto.randomUUID(), state: 'running', ratio: task === 'image' ? selections.image.ratio : undefined }))
          const filled = board.history.present.nodes.some(({ id, previewUrl }) => id === targetId && previewUrl === undefined)
          setHistory((current) => addGenerated(current, { pictures, targetId, fromIds, center }, () => crypto.randomUUID()))
          window.setTimeout(() => setHistory((current) => pictures.reduce((history, { id }, index) => applyResult(history, index === 0 && filled && targetId ? targetId : id, { state: undefined, assetId: `asset-${id}`, previewUrl: sampleEditable.url }), current)), 1200)
        }}
        onRetryNode={(id) => setHistory((current) => applyResult(current, id, { state: 'running', charge: undefined }))}
        onCheckNode={(id) => setHistory((current) => applyResult(current, id, { state: undefined, assetId: `asset-${id}`, previewUrl: sampleEditable.url }))}
        onImport={(files, center) => {
          if (!files) return notYet()
          const pictures = files.filter(({ type }) => type.startsWith('image/')).map((file): NewPicture => ({ id: crypto.randomUUID(), title: file.name, assetId: `file-${file.name}`, previewUrl: URL.createObjectURL(file) }))
          setHistory((current) => record(current, placePictures(current.present, { pictures, center }, () => crypto.randomUUID())))
        }}
        onVoice={notYet}
        onEditImage={(_, tool) => editImage(tool)}
        onUpscaleImage={() => setSection('upscale')}
        onExport={notYet}
      />
    ),
    image: () => (
      <ImageGenerationPage
        features={features}
        turns={turns}
        options={options}
        prompt={{ text: prompt, references: [], onTextChange: setPrompt, onAddReference: notYet, onRemoveReference: notYet, onVoice: notYet, onSubmit: submitTurn }}
        actions={{ onRegenerate: submitted, onRetry: submitted, onStop: stopTurn, onCheck: notYet }}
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
        prompt={{ text: videoPrompt, references: [], onTextChange: setVideoPrompt, onAddReference: notYet, onRemoveReference: notYet, onVoice: notYet, onSubmit: submitted }}
        actions={{ onRegenerate: submitted, onRetry: submitted, onStop: notYet, onCheck: notYet }}
        onAddToBoard={() => showBoard('perfume')}
        onGrabFrame={notYet}
        onDownload={notYet}
      />
    ),
    edit: () => (
      <EditImagePage
        features={features}
        key={editTool}
        image={editing}
        cropped={cropped !== undefined}
        versions={sampleVersions}
        currentVersionId={versionId}
        backgrounds={sampleBackgrounds}
        options={options}
        start={editTool ? { tool: editTool } : screen.edit}
        outputs={editOutputs}
        onPickImage={notYet}
        onStop={() => setEditOutputs((current) => current?.map((output) => output.status === 'queued' ? { id: output.id, status: 'failed', charge: 'not-charged' } : output))}
        onRetry={submitted}
        onCheck={notYet}
        onSubmit={submitted}
        onCrop={(box) => void cropSample(editing, box).then((image) => {
          setCropped(image)
          notify({ text: '已裁剪', actionLabel: '撤销', onAction: () => setCropped(undefined) })
        })}
        onRecrop={() => setCropped(undefined)}
        onUndo={notYet}
        onOpenVersion={(id) => { setCropped(undefined); setVersionId(id) }}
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
        onCheck={notYet}
      />
    ),
    upscale: () => <UpscalePage image={sampleUpscale} enlarged={screen.upscaled ? { url: sampleUpscale.url, width: sampleUpscale.width * 4, height: sampleUpscale.height * 4 } : undefined} recent={sampleUpscaleRecent} onPickImage={notYet} onChoose={notYet} onUpscale={notYet} />,
    assets: () => (
      <AssetsPage
        kinds={(['image', 'video', 'audio', 'text'] as const).filter((kind) => kind !== 'video' || features.video)}
        assets={assets}
        openId={assetId}
        onOpen={setAssetId}
        onUpload={notYet}
        onReachEnd={screen.pagedAssets && assets.length < 80 ? () => setAssets([...assets, ...sampleAssets.slice(0, 5).map((asset, index) => ({ ...asset, id: `${asset.id}-${assets.length + index}` }))]) : undefined}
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
    prompts: () => <PromptLibraryPage prompts={prompts} onFavorite={({ id }, favorite) => setPrompts(prompts.map((item) => item.id === id ? { ...item, favorite } : item))} onUse={({ text }) => { setPrompt(text); setSection('image') }} onCopy={() => notify({ text: '已复制' })} />,
    templates: () => <TemplatesPage featured={sampleFeatured} templates={sampleTemplates} onUse={() => showBoard('perfume')} onSaveCurrent={notYet} />,
  } satisfies Record<CanvasSection, () => React.ReactNode>

  return (
    <CanvasPage back={screen.fromApps ? context.back : { ...context.back, label: '首页' }} section={section} features={features} boardId={boardId} boards={boards} onOpen={(next) => { setEditTool(undefined); setSection(next) }} onOpenBoard={showBoard}>
      {page[section]()}
      {unresolved && <UnresolvedDialog onCancel={() => setUnresolved(false)} onStartNew={() => { setUnresolved(false); submitted() }} />}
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
  draw: (screen, context) => <CanvasPreview screen={extraScreen() ?? screen} context={context} />,
})
