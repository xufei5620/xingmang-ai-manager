import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { CanvasBoard } from '../../pages/canvas/board/CanvasBoard'
import { GenerationHistory } from '../../pages/canvas/board/GenerationHistory'
import { CanvasPage } from '../../pages/canvas/CanvasPage'
import { EditImagePage } from '../../pages/canvas/EditImagePage'
import { ImageGenerationPage, VideoGenerationPage } from '../../pages/canvas/GenerationPages'
import { AllBoardsPage, AssetsPage, PromptLibraryPage, TemplatesPage } from '../../pages/canvas/LibraryPages'
import { ProductKitPage } from '../../pages/canvas/ProductKitPage'
import { UnresolvedDialog } from '../../pages/canvas/UnresolvedDialog'
import { UpscalePage } from '../../pages/canvas/UpscalePage'
import type { PromptListProps } from '../../pages/canvas/prompt-list'
import type { CanvasFeatures, EditableImage, EditBackground, GenerationOptions } from '../../pages/canvas/types'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import { CanvasFolderGate } from './canvas/CanvasFolderGate'
import { createCanvasController, needsFolder, type CanvasController, type CanvasViewState } from './canvas/canvas-controller'
import {
  blankPicture, listVersions, pendingEdits, toCanvasAssets, toCanvasEntries, toCanvasTemplates, toClassicBoards, toGenerationOutput, toGenerationTurns, toImageVersions, toKitItems, toVideoTurns,
} from './canvas/canvas-mapping'
import type {} from './canvas/domains'
import { canvasOf, showCanvas } from './canvas/kept-canvas'
import { toPromptSample } from './canvas/prompt-shelf'
import { copyText } from '../settings/billing/copy'
import { defineHostPage, type HostPageProps } from './define'

/** 没读到开关之前什么入口都不给，免得闪一下又没了。 */
const nothingReady: CanvasFeatures = { image: false, video: false, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false }
const noBackgrounds: readonly EditBackground[] = []
const recentPictures = 8

function CanvasNotice({ text, detail, actionLabel, onAction }: { text: string; detail?: string; actionLabel?: string; onAction?(): void }) {
  return (
    <div className="canvas-section">
      <PageHeader title="无限画布" />
      <div className="canvas-nothing" role="status"><Icon name="frame" size={34} /><b>{text}</b>{detail && <span>{detail}</span>}{actionLabel && <Button variant="primary" onClick={onAction}>{actionLabel}</Button>}</div>
    </div>
  )
}

interface CanvasScreenProps {
  controller: CanvasController
  state: CanvasViewState
  platform: HostPageProps['platform']
  navigate: HostPageProps['navigate']
  notify(message: ToastMessage): void
}

/** 右边那一页。每次画的时候才去要这一页看得见的图。 */
function CanvasScreen({ controller, state, platform, navigate, notify }: CanvasScreenProps): ReactNode {
  const { picture, clip } = controller
  const now = new Date()
  const { section, overview, turns } = state
  const features: CanvasFeatures = overview?.features ?? nothingReady
  const historyActions = { picture, onDownload: controller.assets.download, onAddToBoard: controller.assets.addToBoard }
  const missingModels = section === 'video'
    ? state.optionsFailure !== undefined && !state.options.video.length
    : state.optionsFailure === 'all' && !state.options.image.length
  const options: GenerationOptions = {
    block: !state.online ? 'offline' : overview && !overview.folderReady ? 'folder-not-ready'
      : state.optionsFailure === 'prepare' && section !== 'video' ? 'prepare-models' : missingModels ? 'models-not-read' : undefined,
    onPrepareGeneration: controller.prepareOptions,
    onRecharge: () => navigate('recharge'),
    onChooseFolder: controller.chooseFolder,
    loading: state.readingOptions,
    image: state.options.image,
    video: state.options.video,
    selections: state.selections,
    onSelectionChange: controller.select,
  }

  const promptList: PromptListProps = {
    prompts: state.prompts.prompts.map(toPromptSample),
    status: state.prompts.status,
    onReload: controller.prompts.reload,
    onFavorite: ({ id }, favorite) => controller.prompts.setFavorite(id, favorite),
    onDeletePrompt: ({ id }) => controller.prompts.remove(id),
  }

  function editable(assetId: string | undefined): EditableImage | undefined {
    if (assetId === undefined) return undefined
    const { width, height } = controller.describePicture(assetId) ?? { width: 1024, height: 1024 }
    return { id: assetId, url: picture(assetId, 'preview') ?? picture(assetId) ?? blankPicture, width, height }
  }

  switch (section) {
    case 'board': {
      const { board } = state
      if (!board) return null
      return (
        <CanvasBoard
          key={board.key}
          features={features}
          platform={platform}
          clipboard={controller.clipboard}
          beforePaste={() => controller.board.beginPaste(board.key)}
          name={board.name}
          history={controller.paintBoard(board.history)}
          generationHistory={<GenerationHistory {...historyActions} turns={board.turns} onCheck={controller.board.checkRecord} />}
          onHistoryChange={controller.board.update}
          prompt={board.prompt}
          onPromptChange={controller.board.setPrompt}
          options={options}
          submitting={state.submitting}
          duplicating={state.duplicatingBoards.has(board.key)}
          savingTemplate={state.savingTemplates.has(board.key)}
          saveProblem={board.saveProblem}
          initialSelection={state.arrivedNodeId === undefined ? undefined : [state.arrivedNodeId]}
          assistantOpen={state.assistantOpen}
          assistant={promptList}
          onAssistantToggle={controller.prompts.toggleAssistant}
          onSavePrompt={controller.prompts.save}
          onRetrySave={() => void controller.board.retrySave()}
          onRename={(name) => void controller.board.rename(name)}
          onDuplicate={() => void controller.board.duplicate()}
          onSaveTemplate={() => void controller.board.saveTemplate()}
          onDelete={() => void controller.board.remove()}
          onGenerate={(request) => void controller.board.generate(request)}
          onCancelNode={controller.board.cancelNode}
          onRetryNode={(id) => void controller.board.retryNode(id)}
          onRetryPicture={controller.retryPicture}
          onEditNodePrompt={controller.board.editNodePrompt}
          onCheckNode={controller.board.checkNode}
          onImport={(files, center, targetId) => void controller.board.importPictures(files, center, targetId)}
          onEditImage={controller.edit.open}
          onUpscaleImage={controller.upscale.choose}
          onExport={(ids) => void controller.board.exportPictures(ids)}
          onNotify={notify}
        />
      )
    }
    case 'image':
      return (
        <ImageGenerationPage
          features={features}
          turns={toGenerationTurns(turns.image, picture)}
          options={options}
          prompt={{
            text: state.prompt,
            references: state.references.map(({ assetId, title }) => ({ id: assetId, name: title, url: picture(assetId) ?? blankPicture })),
            submitting: state.submitting,
            onTextChange: controller.image.setPrompt,
            onAddReference: () => void controller.image.addReference(),
            onRemoveReference: controller.image.removeReference,
            onSubmit: () => void controller.image.submit(),
          }}
          actions={{
            redone: controller.image.redone(),
            onRegenerate: (turnId) => void controller.image.regenerate(turnId),
            onRetry: (turnId, outputId) => void controller.image.retry(turnId, outputId),
            onStop: (turnId) => void controller.image.stop(turnId),
            onCheck: controller.image.check,
          }}
          onAddToBoard={(id) => void controller.image.addToBoard(id)}
          onEdit={controller.image.edit}
          onUpscale={controller.image.upscale}
          onDownload={(id) => void controller.image.download(id)}
        />
      )
    case 'video':
      return (
        <VideoGenerationPage
          turns={toVideoTurns(turns.video, picture, clip)}
          unavailable={state.options.videoUnavailable}
          grabbing={state.grabbing}
          options={options}
          prompt={{
            text: state.videoPrompt,
            references: state.frames.map(({ assetId }, index) => ({ id: assetId, name: index === 0 ? '首帧' : '尾帧', url: picture(assetId) ?? blankPicture })),
            submitting: state.submitting,
            onTextChange: controller.video.setPrompt,
            onAddReference: () => void controller.video.addFrame(),
            onRemoveReference: controller.video.removeFrame,
            onSubmit: () => void controller.video.submit(),
          }}
          actions={{
            redone: controller.video.redone(),
            onRegenerate: (turnId) => void controller.video.repeat(turnId),
            onRetry: (turnId) => void controller.video.repeat(turnId),
            onStop: (turnId) => void controller.video.stop(turnId),
            onCheck: (turnId, outputId) => void controller.video.check(turnId, outputId),
          }}
          onEditAgain={(turnId) => void controller.video.editAgain(turnId)}
          onFindVideo={controller.video.find}
          onAddToBoard={(id) => void controller.video.addToBoard(id)}
          onGrabFrame={(id, seconds) => void controller.video.grabFrame(id, seconds)}
          onDownload={(id) => void controller.video.download(id)}
        />
      )
    case 'edit': {
      const { rootId, currentId, tool, local, cutout, cropping } = state.edit
      const versions = rootId === undefined ? [] : listVersions(rootId, turns.edit, local)
      return (
        <EditImagePage
          key={rootId ?? 'none'}
          features={features}
          image={editable(currentId)}
          generationHistory={<GenerationHistory {...historyActions} turns={turns.edit} onCheck={(_, id, checkCharge) => controller.edit.check(id, checkCharge)} />}
          versions={currentId === undefined ? [] : toImageVersions(versions, currentId, picture)}
          currentVersionId={currentId}
          backgrounds={noBackgrounds}
          options={options}
          submitting={state.submitting}
          outputs={pendingEdits(turns.edit, versions).map((output) => toGenerationOutput(output, picture))}
          cutout={cutout}
          cropping={cropping}
          cropped={local.some((version) => version.assetId === currentId && version.tool === 'crop')}
          start={{ tool }}
          onPickImage={() => void controller.edit.pick()}
          onStop={() => void controller.edit.stop()}
          onRetry={(id) => void controller.edit.retry(id)}
          onCheck={controller.edit.check}
          onSubmit={(request) => void controller.edit.submit(request)}
          onCrop={(box) => void controller.edit.crop(box)}
          onRecrop={controller.edit.recrop}
          onUndo={controller.edit.undo}
          onOpenVersion={controller.edit.openVersion}
          onAddToBoard={() => void controller.edit.addToBoard()}
          onDownload={() => void controller.edit.download()}
          onNotify={notify}
        />
      )
    }
    case 'kit': {
      const { productId, styleId } = state.kit
      return (
        <ProductKitPage
          productUrl={productId && (picture(productId) ?? blankPicture)}
          styleUrl={styleId && (picture(styleId) ?? blankPicture)}
          items={toKitItems(turns.kit, productId, picture)}
          options={options}
          submitting={state.submitting}
          onPickPicture={(slot) => void controller.kit.pick(slot)}
          onGenerate={(items) => void controller.kit.generate(items)}
          onCancel={controller.kit.cancel}
          onEdit={controller.kit.edit}
          onDownload={(id) => void controller.kit.download(id)}
          onAddToBoard={() => void controller.kit.addToBoard()}
          onDownloadAll={() => void controller.kit.downloadAll()}
          onCheck={controller.kit.check}
        />
      )
    }
    case 'upscale': {
      const { assetId, enlarged, running, problem } = state.upscale
      const enlargedUrl = enlarged && picture(enlarged.assetId, 'preview')
      return (
        <UpscalePage
          image={editable(assetId)}
          enlarged={enlarged && enlargedUrl ? { url: enlargedUrl, width: enlarged.width, height: enlarged.height } : undefined}
          recent={state.assets.filter(({ kind }) => kind === 'image').slice(0, recentPictures).map((asset) => ({ id: asset.assetId, url: picture(asset.assetId) ?? blankPicture }))}
          running={running}
          problem={problem}
          onPickImage={() => void controller.upscale.pick()}
          onChoose={controller.upscale.choose}
          onUpscale={(factor) => void controller.upscale.start(factor)}
        />
      )
    }
    case 'assets':
      return (
        <AssetsPage
          kinds={features.video ? ['image', 'video'] : ['image']}
          assets={toCanvasAssets(state.assets, state.openAssetId, picture, clip, now)}
          library={{
            query: state.assetQuery ?? {}, capacity: state.assetCapacity, reading: state.readingAssets, problem: state.assetProblem,
            search: controller.assets.search, retry: controller.assets.retry, thumbnail: picture,
          }}
          openId={state.openAssetId}
          onOpen={controller.assets.open}
          onFindVideo={controller.assets.find}
          onUpload={() => void controller.assets.upload()}
          onReachEnd={!state.assetsCursor || state.readingAssets || state.assetProblem ? undefined : () => void controller.assets.more()}
          onAddToBoard={(id) => void controller.assets.addToBoard(id)}
          onEdit={controller.assets.edit}
          onDownload={(id) => void controller.assets.download(id)}
          onDelete={(id) => void controller.assets.remove(id)}
        />
      )
    case 'templates': {
      const { featured, mine } = toCanvasTemplates(state.templates, picture, now)
      return (
        <TemplatesPage
          featured={featured}
          templates={mine}
          usingTemplates={state.usingTemplates}
          savingTemplate={state.board && state.savingTemplates.has(state.board.key)}
          onUse={(id) => void controller.templates.use(id)}
          onSaveCurrent={() => void controller.templates.saveCurrent()}
        />
      )
    }
    case 'prompts':
      return <PromptLibraryPage {...promptList} onUse={({ text }) => void controller.prompts.use(text)} onCopy={({ text }) => copyText(text, notify)} />
    default:
      return (
        <AllBoardsPage
          boards={toCanvasEntries(state.projects, picture, now, undefined, state.unsaved)}
          classic={{ boards: toClassicBoards(state.classic, now), importingId: state.importingClassicId, onImport: (id) => void controller.board.importClassic(id) }}
          onNew={controller.board.create}
          onOpen={controller.board.open}
        />
      )
  }
}

export function CanvasHostPage({ domains, accountScope, signedIn, platform, openFeatures, showToast, navigate }: HostPageProps<'canvas' | 'storage'>) {
  // 上次离开时有没存上的，接着用手上那一份。
  const [controller] = useState(() => canvasOf(accountScope) ?? createCanvasController({ notify: showToast }))
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const { canvas, storage } = domains

  useEffect(() => showCanvas(accountScope, controller), [accountScope, controller])
  useEffect(() => {
    const update = () => controller.setOnline(navigator.onLine !== false)
    // 有没存好的画布时会沿用上一次的控制器。离开期间网络可能已经恢复。
    update()
    // 关窗口、切到别的程序时，不等那一小会儿了，马上存。
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    window.addEventListener('blur', controller.flush)
    window.addEventListener('pagehide', controller.flush)
    window.addEventListener('focus', controller.lookForPictures)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
      window.removeEventListener('blur', controller.flush)
      window.removeEventListener('pagehide', controller.flush)
      window.removeEventListener('focus', controller.lookForPictures)
    }
  }, [controller])
  useEffect(() => signedIn ? controller.connect(canvas) : undefined, [controller, canvas, signedIn])

  // 素材文件夹选好了、换了、找不到了，画布跟着重新看一眼。复制作品时一直报进度，只认换了样子的。
  useEffect(() => {
    if (!signedIn) return undefined
    let seen: string | undefined
    return storage.subscribe((event) => {
      if (event.type !== 'storage-changed') return
      const { state: folder, displayLocation } = event.snapshot
      const now = `${folder} ${displayLocation}`
      if (now === seen) return
      seen = now
      void controller.checkFolder()
    })
  }, [controller, storage, signedIn])

  let content: ReactNode
  // 登录过期时密码框盖在上面，下面还是客户正看着的那一页；续上以后没存的会接着存。
  if (!signedIn && !state.overview) content = <CanvasNotice text="登录后使用无限画布" detail="画布和图片按账号分开保存" />
  else if (state.problem !== undefined) content = <CanvasNotice text={state.problem} actionLabel="重试" onAction={controller.retry} />
  else if (!state.overview) content = null
  else if (needsFolder(state)) {
    content = (
      <CanvasFolderGate
        storage={storage}
        isWindows={platform === 'windows'}
        unsavedCount={state.unsaved.length}
        onRecheck={controller.checkFolder}
        onBackToBoard={state.board?.history.present.nodes.length ? () => controller.open('board') : undefined}
        onSupport={openFeatures.has('help') ? () => navigate('help') : undefined}
      />
    )
  }
  else content = <CanvasScreen controller={controller} state={state} platform={platform} navigate={navigate} notify={showToast} />

  return (
    <CanvasPage
      back={{ label: '首页', onBack: () => navigate('home') }}
      section={state.section}
      features={state.overview?.features ?? nothingReady}
      submitting={state.submitting}
      modelProblem={signedIn && state.overview?.folderReady && state.optionsFailure ? {
        videoOnly: state.optionsFailure === 'video', needsPreparation: state.optionsFailure === 'prepare',
        // 断网时视频那半是跟着一起没读到的，不算「缺一组」，要提醒看网络。
        groupsIncomplete: state.optionsFailure === 'video' ? state.options.videoGroupsIncomplete : state.options.imageGroupsIncomplete,
        loading: state.readingOptions, onReload: controller.retryOptions,
      } : undefined}
      boardId={state.board?.projectId ?? state.board?.key}
      boardName={state.board?.name}
      boards={toCanvasEntries(state.projects, controller.picture, new Date(), state.section === 'all' ? undefined : 3, state.unsaved)}
      onOpen={controller.open}
      onOpenBoard={controller.board.open}
    >
      {content}
      {state.unresolved && <UnresolvedDialog failed={state.unresolved === 'failed'} charged={state.unresolved === 'charged'} onCancel={() => controller.answerUnresolved(false)} onStartNew={() => controller.answerUnresolved(true)} />}
    </CanvasPage>
  )
}

export const canvasPage = defineHostPage({ id: 'canvas', requires: ['canvas', 'storage'], entry: { label: '无限画布', icon: 'brush' }, insideApp: true, Page: CanvasHostPage })
