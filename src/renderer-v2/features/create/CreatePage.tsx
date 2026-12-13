import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowUpRight, Infinity as InfinityIcon, Info, Pencil, Trash2 } from 'lucide-react'
import { assetThumbnailUrl } from '../../../../electron/asset-thumbnail'
import type { CanvasProjectListEntry, XingmangApi } from '../../../../electron/ipc-contract'
import { videoStudioPlanLimits } from '../../../../electron/video-studio-plan'
import { Button, Confirm, Dialog, Input, Notice, Pill, useToast } from '../../ui'
import { dollars } from '../../business-common'
import { useLatestRequest } from '../../latest-request'
import { useSharedBalanceSelector } from '../app/balance-context'
import { diagnosticFolderUnavailableMessage } from '../app/diagnostic-folder'
import { lazyPanel, PanelRetry } from '../app/lazy-panel'
import { PageLoading } from '../app/PageLoading'
import { ChatPage, type ChatPageCreate, type ChatPageProps, type ChatPageVideo } from '../chat/ChatPage'
import type { ChatVideoFilm } from '../chat/ChatVideo'
import { chatAssetSaveErrorMessage, type ChatSite } from '../chat/state'
import { createVideoStudioCatalogCache } from '../video-studio/catalog-cache'
import { cleanVideoStudioItemName, maxVideoStudioItemNameLength, maxVideoStudioProjects, videoStudioItemName, type VideoStudioItem } from '../video-studio/library'
import { useVideoStudioPriceList, videoStudioPerCallUsd, videoStudioQuoteText } from '../video-studio/prices'
import { appendVideoStudioClip, canAddVideoStudioShot, createVideoStudioProjectFromClip, createVideoStudioProjectFromClips, isVideoStudioProjectEmpty, videoStudioDraftProgress, type VideoStudioClipSource } from '../video-studio/project'
import { videoStudioErrorMessage } from '../video-studio/useVideoStudio'
import { useVideoStudioLibrary, useVideoStudioSession } from '../video-studio/useVideoStudioLibrary'
import type { VideoStudioAccess, VideoStudioLibraryPicker } from '../video-studio/VideoStudioPage'
import { CanvasProjectWorks, CreateLibraryPane, LibraryPicker, measureLibraryVideo, type CreateLibraryActions, type LibraryPicked } from './CreateLibrary'
import { libraryClipMade, libraryClipSource, libraryFilmAssetIds, libraryKindCount, type LibraryOrigin } from './library'
import { createTimeText, type CreateExtraItem, type CreateExtraKind, type CreateSelection } from './list'
import { useCreateLibrary } from './useCreateLibrary'
import { canvasIntakeDoneMessage, canvasIntakeErrorMessage, canvasIntakeProjects, sameCanvasIntakeProjects, submitCanvasMediaIntake, type CanvasIntakeMediaType, type CanvasIntakeProject } from './canvas-intake'
import { newCanvasErrorMessage, newCanvasNotOpenedMessage } from './new-canvas'
import './create.css'

// 视频工作台连着拼片那一套（WebCodecs、后台线程）比较重，打开第一条视频时才读。
const ProductStudio = lazyPanel(
  () => import('../product/ProductStudio'),
  import.meta.glob<typeof import('../product/ProductStudio')>('../product/ProductStudio.tsx', { query: '?panel-retry' }),
  module => module.default,
  (props, retry) => props.active ? <PanelRetry retry={retry} onBack={props.onBack} /> : null)
const VideoStudioPage = lazyPanel(
  () => import('../video-studio/VideoStudioPage'),
  import.meta.glob<typeof import('../video-studio/VideoStudioPage')>('../video-studio/VideoStudioPage.tsx', { query: '?panel-retry' }),
  module => module.VideoStudioPage,
  (props, retry) => props.active ? <PanelRetry retry={retry} /> : null)

export interface OpenVideoProjectInCanvasPayload {
  projectKey: string
  name: string
  project: unknown
}

export interface OpenVideoProjectInCanvasOutcome {
  projectId: string
  projectName: string
  opened: boolean
  shotCount: number
}

export interface OpenVideoProjectBridge {
  openVideoProjectInCanvas?: (input: OpenVideoProjectInCanvasPayload) => Promise<OpenVideoProjectInCanvasOutcome>
}

export const openVideoInCanvasFailureMessage = '打开创作工坊失败，请稍后重试。'

export function openVideoInCanvasErrorMessage(reason: unknown): string {
  return videoStudioErrorMessage(reason, openVideoInCanvasFailureMessage)
}

export function videoToCanvasNotOpenedMessage(projectName: string): string {
  return `已将「${projectName}」转入创作工坊并保留在左侧列表，可随时点击打开。`
}

export interface VideoPaneHeaderProps {
  name: string
  headerLeading?: ReactNode
  canOpenInCanvas: boolean
  openingInCanvas: boolean
  removeDisabled: boolean
  /** 还没填想法的新视频：没有可改的名字，也没有要删的东西，两个按钮灰着。 */
  blankDraft?: boolean
  onBack: () => void
  onOpenInCanvas: () => void
  onRename: () => void
  onRemove: () => void
}

/** 视频项目顶栏：提供转入统一创作工坊的轻量入口，同时保留原视频工作台重命名与删除控制（5A 兜底）。 */
export function VideoPaneHeader({ name, headerLeading, canOpenInCanvas, openingInCanvas, removeDisabled, blankDraft = false, onBack, onOpenInCanvas, onRename, onRemove }: VideoPaneHeaderProps) {
  return <header className="chat-bar">{headerLeading}<span className="chat-bar-back"><Button icon={ArrowLeft} variant="ghost" size="sm" aria-label="返回创作起始页" title="返回创作起始页" onClick={onBack} testId="create-video-back">返回创作</Button></span><span className="chat-bar-badge"><Pill tone="neutral">视频</Pill></span><strong title={name} data-testid="create-video-name">{name}</strong><div className="chat-bar-actions">
    {canOpenInCanvas && <Button icon={InfinityIcon} variant="ghost" size="sm" loading={openingInCanvas} title="在创作工坊中新建副本，保留原视频工程。工坊未显示时间轴时，可回到「分镜视频」剪辑和合成" onClick={onOpenInCanvas} testId="create-video-open-canvas">在创作工坊中打开</Button>}
    <Button icon={Pencil} variant="ghost" size="sm" aria-label="重命名" title={blankDraft ? '填写想法后可重命名' : '重命名'} disabled={blankDraft} onClick={() => { if (!blankDraft) onRename() }} testId="create-video-rename" />
    <Button icon={Trash2} variant="ghost" size="sm" aria-label="删除此视频" title={blankDraft ? '尚未保存的新视频无需删除' : removeDisabled ? '视频正在处理中，暂不可删除' : '删除此视频'} disabled={removeDisabled || blankDraft} onClick={() => { if (!blankDraft) onRemove() }} testId="create-video-remove" />
  </div></header>
}

export interface CreatePageProps extends Omit<ChatPageProps, 'create'> {
  site: ChatSite
  /** 这个账号能不能做视频：历史账号没有视频模型是 unsupported；状态文件临时关掉是 suspended（以前做的照样列着）。 */
  videoAccess: Exclude<VideoStudioAccess, 'guest'>
  /** 从教程、引导点「打开视频剪辑」过来：接着最近那一条视频，一条都没有就新开一条。接住以后调 onVideoOpened 放下。 */
  openVideo?: boolean
  onVideoOpened?: () => void
  /** 顶部搜索的「作品库」：为 true 时右边换成作品库，接住以后调 onLibraryOpened 放下。 */
  openLibrary?: boolean
  onLibraryOpened?: () => void
  /** 打开画布窗口（落在它的项目中心）。 */
  onOpenCanvas: () => void
  /**
   * 把画布窗口开在这个项目上；开没开成都交回，这边好重读一遍项目。交回 false：没开成（画布那边客户选了留在原来的项目上，
   * 或者出错了，出错时错误框已经弹了）。
   */
  onOpenCanvasProject: (projectId: string) => Promise<boolean>
}

/**
 * 「创作」：聊天、画布、视频剪辑合成的一页（融合第 1 步，方案见 0.2.25 三块融合）。左边一列是做过的东西，
 * 对话、视频、画布项目排在一起；右边是点开的那一样。对话那一半还是 ChatPage，这里管视频、画布项目和作品库（第 3 步）。
 */
export function CreatePage(props: CreatePageProps) {
  return <CreateScope key={props.accountScope} {...props} />
}

const videoKinds: readonly CreateExtraKind[] = ['video', 'canvas']
const canvasOnlyKinds: readonly CreateExtraKind[] = ['canvas']
// 只出现一次的那条提示看没看过。记在这台电脑上，不分账号：说的是界面换了样子。
const introSeenKey = 'xingmang-ui-v2:create-intro-seen'

function introSeen(): boolean {
  // 读不了本机存储就当看过了：不然每次打开都说一遍。
  try { return window.localStorage.getItem(introSeenKey) === '1' } catch { return true }
}

function rememberIntroSeen() {
  try { window.localStorage.setItem(introSeenKey, '1') } catch { /* 记不下就算了，最多下次再说一遍。 */ }
}

/**
 * 从作品库里选东西的那个框开着是为了什么：给一个镜头选图、选一段现成的片段（选完交回视频工作台），
 * 或者起始页第三张卡挑几段新建一条视频。
 */
type Picking = { kind: 'image', done: (assetId: string | null) => void } | { kind: 'clip', done: (source: VideoStudioClipSource | null) => void } | { kind: 'film' }

// 关掉没选：等着的那一头拿到 null。
function settlePicking(picking: Picking | null) {
  if (picking?.kind === 'image') picking.done(null)
  else if (picking?.kind === 'clip') picking.done(null)
}

interface CanvasProjects {
  /** unreadable：这一次没读出来，先不列画布项目。 */
  status: 'loading' | 'ready' | 'unreadable'
  projects: CanvasProjectListEntry[]
}

/**
 * 当前账号的画布项目（名字、时间和封面）。项目在画布窗口里新建、改名、删除，这边没有事件可听，
 * 所以这一页每次露面、窗口每次回到前台时重读一遍；读不出来时留着上一次读到的。
 */
function useCanvasProjects(bridge: Pick<XingmangApi, 'listCanvasProjects'>, active: boolean) {
  const latest = useLatestRequest()
  const [state, setState] = useState<CanvasProjects>({ status: 'loading', projects: [] })
  // 回的是这一次读到、已经记下的清单；被更新的一次读顶掉了、或者没读出来，回 null。
  const refresh = (): Promise<CanvasProjectListEntry[] | null> => {
    const current = latest.begin()
    return bridge.listCanvasProjects().then(
      (projects) => {
        if (!current()) return null
        setState({ status: 'ready', projects })
        return projects
      },
      () => {
        if (current()) setState((previous) => previous.status === 'ready' ? previous : { status: 'unreadable', projects: [] })
        return null
      },
    )
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    if (!active) return
    refreshRef.current()
    const onFocus = () => refreshRef.current()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [active, bridge])
  return { ...state, refresh }
}

function CreateScope({ bridge, accountScope, active = true, site, videoAccess, openVideo, onVideoOpened, openLibrary, onLibraryOpened, onOpenCanvas, onOpenCanvasProject, ...chat }: CreatePageProps) {
  const toast = useToast()
  // 第一次主动打开才加载。返回对话或切到别页时不拆掉已在等待的单张任务。
  const [product, setProduct] = useState<'closed' | 'open' | 'idle'>('closed')
  const jump = Boolean(openVideo || openLibrary || chat.openParameters)
  const showingProduct = product === 'open' && !jump
  useEffect(() => {
    if (jump) setProduct(previous => previous === 'open' ? 'idle' : previous)
  }, [jump])
  const library = useVideoStudioLibrary(bridge, accountScope)
  const session = useVideoStudioSession(library)
  // 换着开几条视频时共用一份模型表；这一层按账号挂（CreatePage 的 key），换账号自然丢掉。
  const [studioOptions] = useState(() => ({ catalog: createVideoStudioCatalogCache() }))
  const canvas = useCanvasProjects(bridge, active)
  const canvasProjectsRef = useRef(canvas.projects)
  canvasProjectsRef.current = canvas.projects
  const addingToCanvas = useRef(false)
  const openingVideoInCanvasRef = useRef(false)
  const [openingVideoInCanvas, setOpeningVideoInCanvas] = useState<string | null>(null)
  const creatingCanvasRef = useRef(false)
  const [creatingCanvas, setCreatingCanvas] = useState(false)
  const videoToCanvasBridge: OpenVideoProjectBridge = bridge
  const canOpenVideoInCanvas = typeof videoToCanvasBridge.openVideoProjectInCanvas === 'function'
  // 提示上的「打开画布」可能过一会儿才点：点的时候用当时最新的那个 openCanvasProject。
  const openCanvasProjectRef = useRef<(projectId: string) => void>(() => undefined)
  const owner = useLatestRequest()
  const [retryingSave, setRetryingSave] = useState(false)
  function retryVideoSave() {
    if (retryingSave) return
    const ticket = owner.capture()
    setRetryingSave(true)
    // 只交还没写下来的变更。重读列表会把本次已经移除的项目读回来。
    void library.flush().finally(() => { if (ticket()) setRetryingSave(false) })
  }
  const [selected, setSelected] = useState<CreateSelection | null>(null)
  const [renaming, setRenaming] = useState<{ id: string, text: string } | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [intro, setIntro] = useState<'undecided' | 'shown' | 'gone'>(() => introSeen() ? 'gone' : 'undecided')
  const videosListed = videoAccess !== 'unsupported'
  const videos = useStableList(videosListed ? library.items : noVideos)
  // 主窗口的作品库（融合第 3 步）：右边换成它时对话、视频那一块只藏不卸，跟点一条视频一样。
  const assets = useCreateLibrary(bridge, active, useStableList(libraryFilmAssetIds(videos)))
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [picking, setPicking] = useState<Picking | null>(null)
  const pickingRef = useRef(picking)
  pickingRef.current = picking
  // 输入框「生成视频」那一档发送前问价用的价目和余额，同视频工作台的确认框。价目不随这一页露面就读：
  // 切到那一档、打开确认框时对话页来要（refresh），不做视频的客户不用白读一次。
  const balance = useSharedBalanceSelector((state) => state.scope === accountScope ? state.balance : null)
  const prices = useVideoStudioPriceList(bridge, accountScope, false)
  // 列表的行是 memo 的：同一条视频、同一个项目没变时交出去的还是同一个对象。
  const rows = useRef({ videos: new WeakMap<VideoStudioItem, CreateExtraItem>(), busyVideos: new WeakMap<VideoStudioItem, CreateExtraItem>(), projects: new WeakMap<CanvasProjectListEntry, CreateExtraItem>(), films: new WeakMap<VideoStudioItem, ChatVideoFilm>() })
  // 正在编写分镜、出片或合成的视频，左侧第二行统一写「正在处理…」（支持多条并发同时显示）。
  const items: CreateExtraItem[] = [
    ...videos.map((item) => {
      const busy = session.busyIds.has(item.id)
      return cached<VideoStudioItem, CreateExtraItem>(busy ? rows.current.busyVideos : rows.current.videos, item, () => {
        const clip = item.project.exported ?? item.project.shots.find((shot) => shot.clip)?.clip
        return { kind: 'video', id: item.id, title: videoStudioItemName(item), detail: busy ? '正在处理…' : videoStudioDraftProgress(item.project), updatedAt: item.updatedAt,
          cover: clip ? { assetId: clip.assetId, mediaType: 'video' } : undefined }
      })
    }),
    ...canvas.projects.map((entry) => cached<CanvasProjectListEntry, CreateExtraItem>(rows.current.projects, entry, () => ({ kind: 'canvas', id: entry.id, title: entry.name, detail: '画布项目', updatedAt: entry.updatedAt, cover: entry.cover }))),
  ]
  const stableItems = useStableList(items)
  // 「添加到视频」菜单里列的视频：一行一条，「橘猫回家　4 个镜头」；镜头放满了的灰着。
  const films = useStableList(videos.map((item) => cached<VideoStudioItem, ChatVideoFilm>(rows.current.films, item, () => createVideoFilm(item))))
  // 「添加到画布」菜单里列的画布项目。项目清单每次重读都是新的一份，内容没变就交出去原来那一份：
  // 对话里每张图下面都拿着它，换一份新的会让那些行白画一遍。
  const canvasTargets = useSameCanvasTargets(canvasIntakeProjects(canvas.projects))

  const openItem = session.openId ? library.get(session.openId) : null
  const openItemBlankDraft = isBlankUnsavedVideoDraft(openItem, library.items)
  const openName = openItem ? videoStudioItemName(openItem) : ''
  const videoShown = selected?.kind === 'video' && selected.id === session.openId && Boolean(openItem)
  const project = selected?.kind === 'canvas' ? canvas.projects.find((entry) => entry.id === selected.id) ?? null : null
  // 仅锁定正在处理中的具体视频条目，不再阻塞切换到其他视频或新建视频。
  const sayRemoveBusy = (id: string) => {
    const item = library.get(id)
    const name = item ? videoStudioItemName(item) : openName
    toast.show(`「${name}」正在处理中（编写分镜、生成或合成），请待其完成后再删除。`, 'warn')
  }
  const showVideo = (id: string) => {
    if (session.open(id) === 'opened') { setLibraryOpen(false); setSelected({ kind: 'video', id }) }
  }
  const startVideo = () => {
    const started = session.start()
    if (started === 'full') toast.show(`最多保存 ${maxVideoStudioProjects} 条视频，请先删除不需要的视频后再新建。`, 'warn')
    else { setLibraryOpen(false); setSelected({ kind: 'video', id: started.id }) }
  }
  // 每次点开都再读一遍：视频工作台里刚出的片段、刚拼好的成片要在里面。
  const showLibrary = () => { setSelected(null); setLibraryOpen(true); assets.refresh() }
  // 作品库里点「查看画布项目」：右边换成那个项目。先重读一遍项目清单再看它还在不在：项目可能刚在画布窗口里归档、
  // 删掉了，而把主窗口点回前台的往往正是这一下，手上的清单还是旧的，照它换过去会先闪出那个项目、接着又被收回起始页。
  // 新的没读到（没读出来，或被更新的一次读顶掉）就照手上的。
  const showCanvasProject = (id: string) => {
    const ticket = owner.capture()
    void canvas.refresh().then((fresh) => {
      if (!ticket()) return
      if (!(fresh ?? canvasProjectsRef.current).some((entry) => entry.id === id)) { toast.show('未找到该画布项目，可能已归档或删除。', 'warn'); return }
      setLibraryOpen(false)
      setSelected({ kind: 'canvas', id })
    })
  }
  const leave = () => { setSelected(null); setLibraryOpen(false) }
  // 对话里的一段视频「添加到视频」：接到选的那一条最后（null 是新建一条）。开着的正是那一条时，写完它按新的重新读
  // （library.replace 换版本号，下面工作台的 key 跟着换）；它手上有事（写分镜、生成、拼片）就先不加，等它停下。
  const addClip: ChatPageVideo['addClip'] = (filmId, source, made) => {
    const id = filmId ?? library.create()
    if (!id) return { error: `最多保存 ${maxVideoStudioProjects} 条视频，请先删除不需要的视频后再新建。` }
    const item = library.get(id)
    const refusal = videoClipRefusal(item, filmId === null, session.isBusy(id))
    if (!item || refusal) return { error: refusal ?? '' }
    library.replace(id, filmId === null ? createVideoStudioProjectFromClip(source, made, item.project.settings) : appendVideoStudioClip(item.project, source))
    return { id, title: videoStudioItemName(library.get(id) ?? item) }
  }
  // 作品库里要这一页办的几件事。另存、打开的结果用右下角那条提示说：对话那一块这时藏着，它顶上的横条看不到。
  const copyImage = (assetId: string) => {
    const ticket = owner.capture()
    bridge.copyAiChatAsset(assetId).then(() => { if (ticket()) toast.show('图片已复制', 'ok') }, (reason) => { if (ticket()) toast.show(chatAssetSaveErrorMessage(reason), 'bad') })
  }
  const saveImage = (assetId: string) => {
    const ticket = owner.capture()
    bridge.saveAiChatAsset(assetId).then((result) => { if (ticket() && result.saved) toast.show('图片已保存', 'ok') }, (reason) => { if (ticket()) toast.show(chatAssetSaveErrorMessage(reason), 'bad') })
  }
  const saveVideo = (assetId: string, suggestedName: string) => {
    const ticket = owner.capture()
    bridge.saveAiVideo(assetId, suggestedName || undefined).then((result) => { if (ticket() && result.saved) toast.show('视频已保存', 'ok') }, (reason) => { if (ticket()) toast.show(videoStudioErrorMessage(reason, '保存失败，请更换位置后重试'), 'bad') })
  }
  const openVideoFile = (assetId: string) => {
    const ticket = owner.capture()
    bridge.openAiVideo(assetId).catch((reason) => { if (ticket()) toast.show(videoStudioErrorMessage(reason, '视频打开失败，请稍后重试'), 'bad') })
  }
  const openFolder = () => {
    const ticket = owner.capture()
    bridge.openDiagnosticFolder('ai-output').then((opened) => { if (ticket() && !opened) toast.show(diagnosticFolderUnavailableMessage, 'warn') }, (reason) => { if (ticket()) toast.show(videoStudioErrorMessage(reason, diagnosticFolderUnavailableMessage), 'warn') })
  }
  const addLibraryClip: CreateLibraryActions['addClip'] = (filmId, source, made) => {
    const result = addClip(filmId, source, made)
    if ('error' in result) { toast.show(result.error, 'warn'); return }
    toast.show(`已添加为「${result.title}」的最后一个镜头`, 'ok', { label: '查看', onSelect: (dismiss) => { dismiss(); showVideo(result.id) } })
  }
  // 选择框一次只开一个：前一个还等着就先按「没选」交回。
  const startPicking = (next: Picking) => { settlePicking(pickingRef.current); setPicking(next) }
  const closePicking = () => { settlePicking(pickingRef.current); setPicking(null) }
  const startPickingRef = useRef(startPicking)
  startPickingRef.current = startPicking
  // 交给视频工作台的那一个对象不变：它拿去等结果，这一页重画不会让它以为换了一个。
  const [studioLibrary] = useState<VideoStudioLibraryPicker>(() => ({
    pickImage: () => new Promise((resolve) => startPickingRef.current({ kind: 'image', done: resolve })),
    pickClip: () => new Promise((resolve) => startPickingRef.current({ kind: 'clip', done: resolve })),
  }))
  // 起始页第三张卡挑好了：新建一条视频，一个镜头一段，照挑的先后排（不因其他在忙视频阻塞）。
  const startFilmFromClips = (sources: VideoStudioClipSource[], origin: LibraryOrigin | undefined) => {
    const started = session.start()
    if (started === 'full') { toast.show(`最多保存 ${maxVideoStudioProjects} 条视频，请先删除不需要的视频后再新建。`, 'warn'); return }
    const item = library.get(started.id)
    if (!item) return
    library.replace(started.id, createVideoStudioProjectFromClips(sources, libraryClipMade(sources[0].clip, origin), item.project.settings))
    setLibraryOpen(false)
    setSelected({ kind: 'video', id: started.id })
  }
  const finishPicking = async (picked: LibraryPicked[]) => {
    const current = pickingRef.current
    if (!current || !picked.length) return
    if (current.kind === 'image') { setPicking(null); current.done(picked[0].entry.assetId); return }
    const ticket = owner.capture()
    // 对话和视频里没记着尺寸、时长的片段，交出去之前在页面上量一下（量不出来就不写，拼片时照文件本身来）。
    const sources = await Promise.all(picked.map(async ({ entry, origin }) => libraryClipSource(entry, origin, origin?.clip ? null : await measureLibraryVideo(entry.assetId))))
    if (!ticket() || pickingRef.current !== current) return
    setPicking(null)
    if (current.kind === 'clip') current.done(sources[0])
    else startFilmFromClips(sources, picked[0].origin)
  }
  const startClipFilm = () => startPicking({ kind: 'film' })
  const openCanvasProject = (projectId: string) => {
    if (opening) return
    const ticket = owner.capture()
    setOpening(projectId)
    void onOpenCanvasProject(projectId).finally(() => { if (ticket()) { setOpening(null); canvas.refresh() } })
  }
  // 「添加到画布」（融合第 5 步 + Phase 4 多媒体统一入口）：把图片、视频或音频抄一份进选的画布项目的素材库，
  // null 是先新建一个项目。抄在主进程，这里只交媒体类型、素材编号和选的项目。前一次还没回来就不接第二次：
  // 连点两下「新建画布项目」不该建出两个。成了、没成都重读一遍项目清单：新建的要出现在左边，刚被归档、删掉的要从菜单里拿掉。
  const addMediaToCanvas = (projectId: string | null, assetId: string, mediaType: CanvasIntakeMediaType, description: string) => {
    if (addingToCanvas.current) return
    addingToCanvas.current = true
    const ticket = owner.capture()
    submitCanvasMediaIntake(bridge, projectId, assetId, mediaType, description).then((result) => {
      if (!ticket()) return
      toast.show(canvasIntakeDoneMessage(result, mediaType), 'ok', { label: '打开画布', onSelect: (dismiss) => { dismiss(); openCanvasProjectRef.current(result.projectId) } })
    }, (reason) => { if (ticket()) toast.show(canvasIntakeErrorMessage(reason), 'bad') }).finally(() => {
      addingToCanvas.current = false
      if (ticket()) void canvas.refresh()
    })
  }
  const addImageToCanvas = (projectId: string | null, assetId: string, description: string) => addMediaToCanvas(projectId, assetId, 'image', description)
  // 「在创作工坊中打开」（Phase 4 决策 5A）：先将当前视频改动落盘，再交主进程转存并在独立创作工坊窗口打开；
  // 原视频工作台工程与本地存储保持原样，不删不改，确保随时可回原表单页继续操作。
  const openVideoInCanvas = (id: string) => {
    const opener = videoToCanvasBridge.openVideoProjectInCanvas
    if (!opener || openingVideoInCanvasRef.current) return
    const initial = library.get(id)
    if (!initial) return
    openingVideoInCanvasRef.current = true
    setOpeningVideoInCanvas(id)
    const ticket = owner.capture()
    void library.flush(id).then(async (saved) => {
      if (!ticket()) return null
      const latest = library.get(id)
      if (!saved || !latest) throw new Error('请先保存当前视频工程，再转入创作工坊')
      // 旧工程可能只存了素材编号。只补进副本，不能把生成时选的秒数当作源时长。
      const shots = []
      for (const shot of latest.project.shots) {
        if (!ticket()) return null
        if (shot.clip && shot.clip.durationSeconds === undefined) {
          const measured = await measureLibraryVideo(shot.clip.assetId)
          shots.push({ ...shot, clip: { ...shot.clip, durationSeconds: measured?.durationSeconds } })
        } else shots.push(shot)
      }
      let music = latest.project.music
      if (ticket() && music && music.durationSeconds === undefined) {
        const measured = await measureLibraryVideo(music.assetId, 4_000, 'audio')
        music = { ...music, durationSeconds: measured?.durationSeconds }
      }
      if (!ticket()) return null
      if (latest !== library.get(id)) throw new Error('视频工程已更改，请重新打开')
      return opener({ projectKey: latest.id, name: videoStudioItemName(latest), project: { ...latest.project, shots, music } })
    }).then((result) => {
      if (!ticket() || !result) return
      void canvas.refresh()
      if (!result.opened) toast.show(videoToCanvasNotOpenedMessage(result.projectName), 'ok')
    }, (reason) => {
      if (ticket()) toast.show(openVideoInCanvasErrorMessage(reason), 'bad')
    }).finally(() => {
      openingVideoInCanvasRef.current = false
      if (ticket()) setOpeningVideoInCanvas(null)
    })
  }
  openCanvasProjectRef.current = openCanvasProject
  // 左栏的「新建画布」：主进程在「文档 › 星芒画布」里建一个空白项目，建好就把画布开在它上面。前一次还没回来就不接第二次：
  // 连点两下只建一个。画布那边正开着别的项目、客户在它的关闭确认里选了留下：项目已经建好了，说一句它在左边。
  // 没建成：说原因，给「打开画布」，去项目中心自己建。
  const createCanvas = () => {
    if (creatingCanvasRef.current) return
    creatingCanvasRef.current = true
    setCreatingCanvas(true)
    const ticket = owner.capture()
    bridge.createCanvasProject().then(async (created) => {
      if (!ticket()) return
      const refreshed = await canvas.refresh()
      if (!ticket()) return
      if ((refreshed ?? canvasProjectsRef.current).some((entry) => entry.id === created.projectId)) {
        setLibraryOpen(false)
        setSelected({ kind: 'canvas', id: created.projectId })
      }
      const opened = await onOpenCanvasProject(created.projectId)
      if (!ticket()) return
      toast.show(opened ? `已新建「${created.projectName}」，正在画布窗口中打开` : newCanvasNotOpenedMessage(created.projectName), 'ok')
    }, (reason) => { if (ticket()) toast.show(newCanvasErrorMessage(reason), 'bad', { label: '打开画布', onSelect: (dismiss) => { dismiss(); onOpenCanvas() } }) }).finally(() => {
      creatingCanvasRef.current = false
      setCreatingCanvas(false)
      if (ticket()) void canvas.refresh()
    })
  }
  const requestRemoveVideo = (id: string) => {
    if (session.isBusy(id)) { sayRemoveBusy(id); return }
    setRemoving(id)
  }
  const removeVideo = () => {
    const id = removing
    setRemoving(null)
    if (!id) return
    if (!session.remove(id)) { sayRemoveBusy(id); return }
    if (selected?.kind === 'video' && selected.id === id) setSelected(null)
  }
  const renamingItem = renaming ? library.get(renaming.id) : null
  const renameReady = Boolean(renaming && renamingItem && cleanVideoStudioItemName(renaming.text) && cleanVideoStudioItemName(renaming.text) !== videoStudioItemName(renamingItem))
  const saveRename = () => { if (!renaming || !renameReady) return; library.rename(renaming.id, renaming.text); setRenaming(null) }
  const startRename = (id: string) => { const item = library.get(id); if (item) setRenaming({ id, text: videoStudioItemName(item) }) }
  const removingItem = removing ? library.get(removing) : null

  // 选着的那个画布项目在画布窗口里被删了、归档了：右边回到对话这边。
  useEffect(() => {
    if (selected?.kind === 'canvas' && canvas.status === 'ready' && !canvas.projects.some((entry) => entry.id === selected.id)) setSelected(null)
  }, [selected, canvas.status, canvas.projects])
  // 教程、引导里的「打开视频剪辑」：接着开着的或最近的那一条，一条都没有就新开一条。
  useEffect(() => {
    if (!active || !openVideo || library.status === 'loading') return
    onVideoOpened?.()
    if (!videosListed) return
    if (session.openId && library.get(session.openId)) setSelected({ kind: 'video', id: session.openId })
    else if (library.items[0]) showVideo(library.items[0].id)
    else if (videoAccess === 'ready') startVideo()
  }, [active, openVideo, library.status])
  // 上次关软件、重启装更新时还在出的片段：把所有有待接回片段的视频一起悄悄挂到后台保活容器（不切走当前视图）。
  const resumeChecked = useRef(false)
  useEffect(() => {
    if (resumeChecked.current || library.status !== 'ready' || videoAccess !== 'ready') return
    resumeChecked.current = true
    const pending = library.items.filter((item) => item.project.shots.some((shot) => shot.status === 'generating' && shot.requestId))
    if (pending.length) session.mountBackground(pending.map((item) => item.id))
  }, [library.status, videoAccess])
  // 顶部搜索的「作品库」。
  useEffect(() => {
    if (!active || !openLibrary) return
    onLibraryOpened?.()
    showLibrary()
  }, [active, openLibrary])
  // 任意一条视频工作台忙完一轮（出好了片段、拼好了成片）：作品库里多了东西，左下角那个数跟着变。
  const prevBusyIds = useRef<ReadonlySet<string>>(session.busyIds)
  useEffect(() => {
    const finished = [...prevBusyIds.current].some((id) => !session.busyIds.has(id))
    if (finished && active) assets.refresh()
    prevBusyIds.current = session.busyIds
  }, [session.busyIds, active])
  // 切到别的页面、或切到另一条视频时，把未完成的选择框收起。
  useEffect(() => { if (!active && pickingRef.current) closePicking() }, [active])
  useEffect(() => { if (pickingRef.current && pickingRef.current.kind !== 'film') closePicking() }, [session.openId])
  useEffect(() => () => settlePicking(pickingRef.current), [])

  const mountedVideos = session.mountedIds
    .map((id) => library.get(id))
    .filter((item): item is VideoStudioItem => item !== null)
  const lockedVideoId = session.openId && session.busyIds.has(session.openId)
    ? session.openId
    : (session.busyIds.values().next().value ?? null)

  function renderVideoPane(headerLeading?: ReactNode, onBack?: () => void) {
    if (!mountedVideos.length) return null
    return <div className="chat-conversation create-pane" hidden={!videoShown} data-testid={openItem ? 'create-video-pane' : undefined}>
      {openItem && <VideoPaneHeader
        name={openName}
        headerLeading={headerLeading}
        canOpenInCanvas={canOpenVideoInCanvas && !openItemBlankDraft}
        openingInCanvas={openingVideoInCanvas === openItem.id}
        removeDisabled={session.busyIds.has(openItem.id)}
        blankDraft={openItemBlankDraft}
        onBack={onBack ?? leave}
        onOpenInCanvas={() => openVideoInCanvas(openItem.id)}
        onRename={() => startRename(openItem.id)}
        onRemove={() => requestRemoveVideo(openItem.id)}
      />}
      <div className="create-studio"><Suspense fallback={videoShown ? <PageLoading /> : null}>
        {mountedVideos.map((item) => (
          <VideoStudioPage
            key={`${item.id}:${library.revision(item.id)}`}
            bridge={bridge}
            accountScope={accountScope}
            site={site}
            access={videoAccess}
            active={active && videoShown && item.id === session.openId}
            visible={item.id === session.openId}
            source={library.source(item.id)}
            onBusyChange={(busy) => session.setBusy(item.id, busy)}
            onOpenAccount={chat.onOpenAccount}
            library={studioLibrary}
            options={studioOptions}
            defaultCollapseIdea
          />
        ))}
      </Suspense></div>
    </div>
  }

  // 「画布项目读取失败」后面的「重新读取」（创作页深查第 5 条，yoyo 2026-12-09 同意「画布重读按钮」）：以前只有切走再切回窗口才会再读，客户不知道。
  const rereadCanvasProjects = () => { void canvas.refresh() }

  const create: ChatPageCreate = {
    onOpenProduct: () => setProduct('open'),
    renderProduct: (api, controller) => product !== 'closed' && <Suspense fallback={showingProduct && active ? <PageLoading /> : null}>
      <ProductStudio api={api} chat={controller} scope={accountScope} bridge={bridge} active={active && showingProduct}
        balance={balance ? dollars(balance.displayAmount) : null} pickLibrary={studioLibrary.pickImage}
        refreshLibrary={assets.refresh} onBack={() => setProduct('idle')} />
    </Suspense>,
    items: stableItems,
    kinds: videosListed ? videoKinds : canvasOnlyKinds,
    selected: videoShown || project ? selected : null,
    lockedVideoId,
    actions: {
      open: (item) => { if (item.kind === 'video') showVideo(item.id); else { setLibraryOpen(false); setSelected({ kind: 'canvas', id: item.id }) } },
      leave,
      renameVideo: startRename,
      removeVideo: requestRemoveVideo,
      openCanvas: openCanvasProject,
    },
    pane: renderVideoPane(),
    renderPane: renderVideoPane,
    // 第三张卡要作品库里有视频才出：一段都没有时点进去是个空框。
    cards: <CreateStartCards video={videoAccess === 'ready'} clips={videoAccess === 'ready' && (assets.counts?.video ?? 0) > 0} onVideo={startVideo} onCanvas={onOpenCanvas} onClips={startClipFilm} />,
    intro: (conversationCount) => <CreateIntro state={intro} ready={active && library.status !== 'loading' && canvas.status !== 'loading'}
      hasEarlierWork={conversationCount > 0 || library.items.length > 0 || canvas.projects.length > 0}
      onDecide={(show) => { rememberIntroSeen(); setIntro(show ? 'shown' : 'gone') }} onDismiss={() => setIntro('gone')} />,
    notes: [
      ...(library.warning ? [{ text: library.warning, action: <Button size="xs" variant="ghost" loading={retryingSave} onClick={retryVideoSave} testId="create-video-retry-save">仅重试保存</Button> }] : []),
      ...(videosListed && library.status === 'unreadable' ? [{ text: '历史视频读取失败', retry: library.reload }] : []),
      ...(canvas.status === 'unreadable' ? [{ text: '画布项目读取失败', retry: rereadCanvasProjects }] : []),
    ],
    video: {
      access: videoAccess,
      quote: (model, group) => videoStudioQuoteText(videoStudioPerCallUsd(prices.list, model, group), 1, true),
      refreshPrices: prices.refresh,
      balance: balance ? dollars(balance.displayAmount) : null,
      films,
      addClip,
      openFilm: showVideo,
    },
    canvas: { projects: canvasTargets, addImage: addImageToCanvas, addMedia: addMediaToCanvas },
    newCanvas: { creating: creatingCanvas, listed: canvas.status === 'ready', onCreate: createCanvas },
    library: {
      open: libraryOpen,
      count: assets.counts ? libraryKindCount(assets.counts, 'all') : null,
      onOpen: showLibrary,
      refresh: assets.refresh,
      render: (context) => {
        const actions: CreateLibraryActions = { openFolder, openConversation: context.openConversation, openFilm: showVideo, openCanvasProject: showCanvasProject, reuseImage: context.reuseImage, animateImage: context.animateImage, copyImage, saveImage, saveVideo, openVideo: openVideoFile, addClip: addLibraryClip, addToCanvas: (projectId, assetId, description, mediaType = 'image') => addMediaToCanvas(projectId, assetId, mediaType, description), upscale: context.upscale }
        return <>
        {/* 画布项目那一块也由这里摆：它下面「此项目中的作品」点开以后要用对话这边的东西（把图放进输入框）。 */}
        {project && <CanvasProjectPane project={project} opening={opening === project.id} onOpen={() => openCanvasProject(project.id)} headerLeading={context.headerLeading} onBack={context.onBack ?? leave}>
          <CanvasProjectWorks key={project.id} bridge={bridge} active={active} projectId={project.id} conversations={context.conversations} films={videos} videoReady={context.canAnimate} videoFilms={films} canvasProjects={canvasTargets} actions={actions} />
        </CanvasProjectPane>}
        {libraryOpen && <CreateLibraryPane library={assets} conversations={context.conversations} films={videos} videoReady={context.canAnimate} videoFilms={films} canvasProjects={canvasTargets} actions={actions} headerLeading={context.headerLeading} onBack={context.onBack ?? leave} />}
        </>
      },
      renderPicker: (context) => active && picking && <LibraryPicker key={picking.kind} bridge={bridge} kind={picking.kind === 'image' ? 'image' : 'video'} limit={picking.kind === 'film' ? videoStudioPlanLimits.maximumShots : 1}
        conversations={context.conversations} films={videos} onPick={finishPicking} onClose={closePicking} />,
    },
  }

  return <>
    <ChatPage {...chat} bridge={bridge} accountScope={accountScope} active={active && !showingProduct} create={create} />
    {active && renaming && <Dialog open title="重命名视频" width={480} onClose={() => setRenaming(null)} dirty={renameReady} testId="create-video-rename-dialog"
      footer={<><Button onClick={() => setRenaming(null)}>取消</Button><Button variant="primary" disabled={!renameReady} onClick={saveRename} testId="create-video-rename-save">保存</Button></>}>
      <Input aria-label="视频名称" value={renaming.text} onChange={(event) => setRenaming({ ...renaming, text: event.target.value })}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); saveRename() } }} maxLength={maxVideoStudioItemNameLength} autoFocus testId="create-video-rename-input" />
    </Dialog>}
    {active && removingItem && <Confirm testId="create-video-remove-confirm" title={`是否删除「${videoStudioItemName(removingItem)}」？`}
      body={<p>分镜和设置将被删除，已生成的片段和成片仍保留在作品库中。</p>} okLabel="删除" danger onOk={removeVideo} onClose={() => setRemoving(null)} />}
  </>
}

const noVideos: readonly VideoStudioItem[] = []

/** 刚新建、尚未保存落盘进左栏列表的空白视频草稿：不应对着空气删或重命名。 */
export function isBlankUnsavedVideoDraft(item: VideoStudioItem | null, listed: readonly VideoStudioItem[]): boolean {
  if (!item) return false
  return !listed.some((candidate) => candidate.id === item.id) && isVideoStudioProjectEmpty(item.project)
}

/** 「添加到视频」菜单里的一行：名字、几个镜头；放满了的点不了。没写分镜的那句跟左边那一列用同一个出处，两处不会说得不一样。 */
export function createVideoFilm(item: VideoStudioItem): ChatVideoFilm {
  const count = item.project.shots.length
  const full = !canAddVideoStudioShot(item.project)
  return { id: item.id, title: videoStudioItemName(item), detail: full ? `${count} 个镜头，已满` : count ? `${count} 个镜头` : videoStudioDraftProgress(item.project), ...(full ? { full } : {}) }
}

/**
 * 对话里的一段视频现在接不到这条视频上时要说的那句话；能接是 null。fresh：这一条是为这一段刚新建的（不用看放没放满）。
 * busy：它正开着，手上有事（写分镜、生成、拼片），出好的东西要挂回它身上，这时从外面改会被盖掉。
 */
export function videoClipRefusal(item: VideoStudioItem | null, fresh: boolean, busy: boolean): string | null {
  if (!item) return '该视频已删除，请选择其他视频。'
  const name = videoStudioItemName(item)
  if (busy) return `「${name}」正在进行其他操作（编写分镜、生成或合成），请待其完成后再添加。`
  if (!fresh && !canAddVideoStudioShot(item.project)) return `「${name}」的镜头数量已达上限，请选择其他视频，或新建视频。`
  return null
}

function cached<Key extends object, Value>(cache: WeakMap<Key, Value>, key: Key, build: () => Value): Value {
  const known = cache.get(key)
  if (known) return known
  const value = build()
  cache.set(key, value)
  return value
}

/** 菜单里的画布项目每次都是新造的对象，按内容比：编号、名字、那行小字都没变就交回上一次那一份。 */
function useSameCanvasTargets(next: readonly CanvasIntakeProject[]): readonly CanvasIntakeProject[] {
  const previous = useRef(next)
  if (!sameCanvasIntakeProjects(previous.current, next)) previous.current = next
  return previous.current
}

/** 每一项都没变就交回上一次那个数组：对话页拿它做 useMemo 的依赖，回复一段段到的时候不用重排这一列。 */
function useStableList<Item>(next: readonly Item[]): readonly Item[] {
  const previous = useRef(next)
  if (previous.current.length !== next.length || previous.current.some((item, index) => item !== next[index])) previous.current = next
  return previous.current
}

// note：卡上那行角标；opens：点了另开一个窗口，角标前带一个往外的箭头（本机合成那张不是开窗口，不带）。
function ProjectMark({ kind }: { kind: 'studio' | 'canvas' | 'clips' }) {
  return <svg className="create-card-icon" viewBox="0 0 58 46" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {kind === 'canvas' ? <>
      <path d="M17 12c14 0 8 15 20 15M17 35q10 0 11-8" />
      <rect x="2" y="5" width="16" height="14" rx="3" fill="var(--soft)" />
      <rect x="2" y="29" width="16" height="12" rx="3" stroke="var(--text-2)" />
      <path d="M7 10h6m-6 4h3M7 35h6" />
      <rect x="34" y="14" width="22" height="22" rx="4" fill="var(--soft)" />
      <path d="m36 32 7-8 4 4 2-2 5 6M48 20h1" />
    </> : kind === 'studio' ? <>
      <path d="M5 33V10h45v23m-45-16h45M10 11l-5 6m17-6-6 6m18-6-6 6m18-6-6 6" />
      <path d="M5 21h16v12H5zm20 0h25v12H25Z" fill="currentColor" fillOpacity=".18" stroke="none" />
      <path d="m34 23 6 4-6 4z" fill="currentColor" stroke="none" />
      <path d="M4 37h47M21 20v21m-3-20h6" stroke="var(--gold-tx)" />
    </> : <>
      <path d="M4 10h30v10H4zm34 0h16v10H38zM4 25h15v10H4zm19 0h31v10H23z" fill="currentColor" fillOpacity=".12" />
      <path d="M28 5v36m-3-36h6" stroke="var(--gold-tx)" />
    </>}
  </svg>
}

function StartCard({ kind, title, body, note, onClick, testId }: { kind: 'studio' | 'canvas' | 'clips', title: string, body: string, note?: string, onClick: () => void, testId: string }) {
  const opens = kind === 'canvas'
  return <button type="button" className="create-card" data-opens={opens ? 'true' : undefined} onClick={onClick} data-testid={testId}>
    <ProjectMark kind={kind} />
    <strong>{title}{opens && <ArrowUpRight size={14} aria-hidden="true" />}</strong>
    <span className="create-card-detail">{body}{note && <small>{note}</small>}</span>
  </button>
}

// 工坊只打开独立窗口。「新建画布」才会新建，分镜转存仍在有草稿的工作台内。
export function CreateStartCards({ video, clips = false, onVideo, onCanvas, onClips }: { video: boolean, clips?: boolean, onVideo: () => void, onCanvas: () => void, onClips?: () => void }) {
  return <div className="create-start" role="group" aria-label="分步创作" data-testid="create-start">
    <div className="create-cards">
      {video && <StartCard kind="studio" title="分镜视频" body="新建分镜，逐段剪辑" onClick={onVideo} testId="create-card-video" />}
      <StartCard kind="canvas" title="创作工坊" body="无限画布" note="独立窗口" onClick={onCanvas} testId="create-card-canvas" />
      {clips && onClips && <StartCard kind="clips" title="片段合成" body="本机合成，不产生费用" onClick={onClips} testId="create-card-clips" />}
    </div>
  </div>
}

/**
 * 点了一个画布项目：封面、名字、什么时候改过、「打开画布」，下面是这个项目里做出来的（children，融合第 5 步）。
 * 项目名是画布那边写的，这里只当一行字显示；封面只拿到一个作品编号，图由主进程按当前账号认过才给。
 */
export function CanvasProjectPane({ project, opening, onOpen, now, headerLeading, onBack, children }: { project: CanvasProjectListEntry, opening: boolean, onOpen: () => void, now?: number, headerLeading?: ReactNode, onBack?: () => void, children?: ReactNode }) {
  return <div className="chat-conversation create-pane" data-testid="create-canvas-pane">
    <header className="chat-bar">{headerLeading}{onBack && <span className="chat-bar-back"><Button icon={ArrowLeft} variant="ghost" size="sm" aria-label="返回创作起始页" title="返回创作起始页" onClick={onBack} testId="create-canvas-back">返回创作</Button></span>}<span className="chat-bar-badge"><Pill tone="neutral">画布</Pill></span><strong title={project.name}>{project.name}</strong></header>
    <div className="create-canvas">
      <div className="create-canvas-card">
        <CanvasProjectCover key={project.cover?.assetId ?? ''} cover={project.cover} />
        <div className="create-canvas-copy">
          <strong data-testid="create-canvas-name">{project.name}</strong>
          <span data-testid="create-canvas-time">{project.updatedAt > 0 ? `画布项目 · ${createTimeText(project.updatedAt, now)} 修改` : '画布项目'}</span>
          <div className="create-canvas-actions"><Button variant="primary" icon={ArrowUpRight} loading={opening} onClick={onOpen} testId="create-canvas-open">打开画布</Button></div>
          <small>画布在独立窗口中打开，运行期间可返回此处继续其他操作。</small>
        </div>
      </div>
      {children}
      <div className="create-canvas-manage-note"><Info size={14} aria-hidden="true" /><p className="create-quiet">重命名、复制、归档和删除请在画布窗口的「项目中心」中操作。</p></div>
    </div>
  </div>
}

/** 项目卡左边那一块：有封面就是封面的缩略图，没有、读不出来就是画布的图标。 */
function CanvasProjectCover({ cover }: { cover: CanvasProjectListEntry['cover'] }) {
  const [failed, setFailed] = useState(false)
  return <span className="create-canvas-icon" aria-hidden="true" data-cover={cover && !failed ? 'true' : undefined} data-testid="create-canvas-cover">
    {cover && !failed ? <img src={assetThumbnailUrl(cover.assetId, cover.mediaType)} alt="" decoding="async" onError={() => setFailed(true)} /> : <InfinityIcon size={30} />}
  </span>
}

/**
 * 只出现一次的提示。头一次看到起始页时定：以前做过东西的（升级上来的）说这一句；什么都没有的是新客户，
 * 不用知道以前是三页。两种都只定一次。后半句说做过的图和视频去哪看（融合第 3 步有了作品库以后加的）。
 */
export function CreateIntro({ state, ready, hasEarlierWork, onDecide, onDismiss }: { state: 'undecided' | 'shown' | 'gone', ready: boolean, hasEarlierWork: boolean, onDecide: (show: boolean) => void, onDismiss: () => void }) {
  useEffect(() => { if (state === 'undecided' && ready) onDecide(hasEarlierWork) }, [state, ready, hasEarlierWork])
  if (state !== 'shown') return null
  return <Notice tone="accent" title="聊天、画布和视频剪辑已合并至此页" body="旧对话、画布和分镜保留在左侧，图片和视频收在「作品库」。" onDismiss={onDismiss} testId="create-intro" />
}
