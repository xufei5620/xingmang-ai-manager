import { useCallback, useEffect, useRef, useState } from 'react'
import templateCover from '../../assets/canvas/template-ecommerce.webp'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented, SettlingButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { Picture } from './Picture'
import { usePromptList, type PromptListProps } from './prompt-list'
import type { CanvasAsset, CanvasEntry, CanvasTemplate, ClassicBoard, PromptSample } from './types'
import { useSubmitOnce, useSubmitOnceSettled } from '../../ui/use-submit-once'
import { VideoPlayer, type FindVideo } from './VideoPlayer'

function SearchField({ label, value, onChange, maxLength }: { label: string; value: string; onChange(value: string): void; maxLength?: number }) {
  return <label className="canvas-search"><Icon name="search" size={17} /><input aria-label={label} placeholder={label} maxLength={maxLength} value={value} onChange={(event) => onChange(event.target.value)} /></label>
}

function NothingFound({ text }: { text: string }) {
  return <div className="canvas-nothing-found" role="status">{text}</div>
}

function matches(search: string, ...texts: ReadonlyArray<string>): boolean {
  const wanted = search.trim().toLocaleLowerCase()
  return texts.some((text) => text.toLocaleLowerCase().includes(wanted))
}

const boardProblems: Readonly<Record<NonNullable<CanvasEntry['problem']>, string>> = {
  damaged: '文件损坏，暂时打不开。原文件还留着，没有改动。',
  'newer-version': '这张画布是用更新版本保存的，更新星芒后再打开。',
}

interface AllBoardsPageProps {
  boards: ReadonlyArray<CanvasEntry>
  /** 旧版画布里还没导入的；没有就不显示这一段。 */
  classic?: { boards: ReadonlyArray<ClassicBoard>; importingId?: string; onImport(id: string): void }
  onNew(): void
  onOpen(id: string): void
}

function ClassicBoards({ boards, importingId, onImport }: NonNullable<AllBoardsPageProps['classic']>) {
  const once = useSubmitOnce(importingId !== undefined)
  return (
    <section className="canvas-classic">
      <h2>旧版画布</h2><p>导入时另存一份，旧的不会改动</p>
      {boards.map((board) => (
        <div key={board.id} className="canvas-card">
          <Icon name="frame" size={20} /><span><b>{board.name}</b><small>{board.nodeCount} 项，{board.editedLabel}</small></span>
          <Button small disabled={importingId !== undefined} aria-label={`导入${board.name}`} onClick={() => once(() => onImport(board.id))}>{importingId === board.id ? '正在导入' : '导入'}</Button>
        </div>
      ))}
    </section>
  )
}

export function AllBoardsPage({ boards, classic, onNew, onOpen }: AllBoardsPageProps) {
  const [search, setSearch] = useState('')
  const shown = boards.filter(({ name }) => matches(search, name))
  const oldBoards = classic?.boards.filter(({ name }) => matches(search, name)) ?? []
  return (
    <div className="canvas-section">
      <PageHeader title="全部画布"><SearchField label="搜索画布" value={search} onChange={setSearch} /></PageHeader>
      <div className="canvas-scroll">
        <ScrollArea>
          <div className="canvas-boards">
            {!search.trim() && <button type="button" className="canvas-new-board" onClick={onNew}><Icon name="plus" size={26} /><b>新建画布</b></button>}
            {shown.map((board) => (
              <button key={board.id} type="button" className="canvas-board-card" disabled={board.problem !== undefined} onClick={() => onOpen(board.id)}>
                <Picture src={board.coverUrl}>{board.problem ? <em><Icon name="circle-alert" size={20} />{boardProblems[board.problem]}</em> : !board.coverUrl && <Icon name="frame" size={26} />}</Picture><span><b>{board.name}</b><small>{board.editedLabel}</small></span>
              </button>
            ))}
          </div>
          {search.trim() && shown.length === 0 && oldBoards.length === 0 && <NothingFound text="没有找到这个画布" />}
          {classic && oldBoards.length > 0 && <ClassicBoards {...classic} boards={oldBoards} />}
        </ScrollArea>
      </div>
    </div>
  )
}

/** 快滚到底时要下一页。加完一页还没占满窗口就接着要。 */
function MoreBelow({ count, onReach }: { count: number; onReach(): void }) {
  const mark = useRef<HTMLDivElement>(null)
  const latest = useRef(onReach)
  useEffect(() => {
    latest.current = onReach
  })
  useEffect(() => {
    if (!mark.current) return undefined
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some(({ isIntersecting }) => isIntersecting)) latest.current()
    }, { root: mark.current.closest('.xm-scroll-view'), rootMargin: '600px' })
    watcher.observe(mark.current)
    return () => watcher.disconnect()
  }, [count])
  return <div ref={mark} className="canvas-more-below" />
}

type AssetFilter = 'all' | CanvasAsset['kind']

interface AssetQuery {
  readonly search?: string
  readonly kind?: 'image' | 'video'
}

const assetFilters: ReadonlyArray<{ value: AssetFilter; label: string }> = [
  { value: 'all', label: '全部' }, { value: 'image', label: '图片' }, { value: 'video', label: '视频' }, { value: 'audio', label: '声音' }, { value: 'text', label: '文字' },
]

interface AssetsPageProps {
  /** 素材库里会有哪几种，没有的不给筛选。 */
  kinds: ReadonlyArray<CanvasAsset['kind']>
  assets: ReadonlyArray<CanvasAsset>
  /** 预览只有本页的示例数据。接上素材库后由主进程先查整份清单再分页。 */
  library?: {
    query: AssetQuery
    capacity?: { readonly remaining: number; readonly limit: number }
    reading?: boolean
    problem?: string
    search(query: AssetQuery): void
    retry(): void
    thumbnail(id: string): string | undefined
  }
  /** 正在看大图的那一个。 */
  openId?: string
  onOpen(id: string | undefined): void
  /** 点了播放，片子的地址却没有：再去找一次，真没有的由它说一声。 */
  onFindVideo: FindVideo
  onUpload(): void
  /** 还有没拿来的才给：快滚到底时叫一次。 */
  onReachEnd?(): void
  onAddToBoard(id: string): void
  onEdit(id: string): void
  onDownload(id: string): void
  onDelete(id: string): void
}

/** 图片由主进程现取，光靠 img 的懒加载挡不住取图。离开视口后也要放手，否则翻过缓存上限会一直重读。 */
function useAssetThumbnails() {
  const [nearby, setNearby] = useState<ReadonlySet<string>>(new Set())
  const watcher = useRef<IntersectionObserver | null>(null)
  const watch = useCallback((tile: HTMLButtonElement | null) => {
    if (!tile) return
    const observer = watcher.current ??= new IntersectionObserver((entries) => {
      setNearby((previous) => {
        const next = new Set(previous)
        for (const { target, isIntersecting } of entries) {
          const id = target.getAttribute('data-asset-id')
          if (id) {
            if (isIntersecting) next.add(id)
            else next.delete(id)
          }
        }
        return next
      })
    }, { root: tile.closest('.xm-scroll-view'), rootMargin: '600px' })
    observer.observe(tile)
    return () => observer.unobserve(tile)
  }, [])
  return { nearby, watch }
}

export function AssetsPage({ kinds, assets, library, openId, onOpen, onUpload, onReachEnd, ...actions }: AssetsPageProps) {
  const [localFilter, setFilter] = useState<AssetFilter>('all')
  const [localSearch, setSearch] = useState('')
  const filter = library?.query.kind ?? localFilter
  const search = library?.query.search ?? localSearch
  const { nearby, watch } = useAssetThumbnails()
  const scroll = useRef<HTMLDivElement>(null)
  const shown = library ? assets : assets.filter((asset) => (filter === 'all' || asset.kind === filter) && matches(search, asset.title))
  const capacity = library?.capacity
  function update(search: string, kind: AssetFilter) {
    // 同一帧就能读回来的搜索结果不会经历空列表，不能靠内容变短让滚动条自己归零。
    if (scroll.current) scroll.current.scrollTop = 0
    if (library) library.search({ search, ...(kind === 'video' || kind === 'image' ? { kind } : {}) })
    else {
      setSearch(search)
      setFilter(kind)
    }
  }
  const open = shown.find(({ id }) => id === openId)
  function move(step: number) {
    const index = shown.findIndex(({ id }) => id === openId)
    onOpen(shown[(index + step + shown.length) % shown.length]?.id)
  }
  return (
    <div className="canvas-section">
      <PageHeader title="我的素材" />
      <div className="canvas-filters">
        {kinds.length > 1 && <Segmented<AssetFilter> label="素材类型" options={assetFilters.filter(({ value }) => value === 'all' || kinds.includes(value))} value={filter} onChange={(value) => update(search, value)} />}
        <span className="xm-spacer" /><SearchField label="搜索素材" value={search} maxLength={240} onChange={(value) => update(value, filter)} /><Button variant="primary" disabled={capacity?.remaining === 0} onClick={onUpload}><Icon name="upload" size={16} />上传</Button>
      </div>
      {capacity && <div className="canvas-asset-capacity" role="status">
        {capacity.remaining ? `还可添加 ${capacity.remaining} 个素材` : '素材已满'}（上限 {capacity.limit} 个）。请先另存需要保留的素材，再删除不用的。
      </div>}
      <div className="canvas-scroll below-filters">
        <ScrollArea viewRef={scroll}>
          {shown.length > 0
            ? (
              <div className="canvas-assets">
                {shown.map((asset) => (
                  <button key={asset.id} ref={library ? watch : undefined} data-asset-id={asset.id} type="button" className={asset.kind} aria-label={`查看素材，${asset.title}`} style={{ height: asset.tileHeight }} onClick={() => onOpen(asset.id)}>
                    {asset.kind === 'image' || asset.kind === 'video'
                      ? (!library || nearby.has(asset.id)) && <img src={library?.thumbnail(asset.id) ?? asset.url} alt="" loading="lazy" />
                      : <span className="canvas-asset-text"><Icon name={asset.kind === 'audio' ? 'music' : 'type'} size={20} />{asset.title}</span>}
                    {asset.durationLabel && <span className="canvas-duration">{asset.durationLabel}</span>}
                  </button>
                ))}
              </div>
            )
            : !library?.problem && <NothingFound text={onReachEnd || library?.reading ? '正在查找' : assets.length === 0 && !search.trim() && filter === 'all' ? '还没有素材，生成或上传的内容会放在这里' : '没有找到素材'} />}
          {library?.problem && <div className="canvas-asset-capacity" role="alert">{library.problem} <Button onClick={library.retry}>重试</Button></div>}
          {onReachEnd && <MoreBelow count={assets.length} onReach={onReachEnd} />}
        </ScrollArea>
      </div>
      {open && <AssetViewer asset={open} alone={shown.length < 2} onMove={move} onClose={() => onOpen(undefined)} {...actions} />}
    </div>
  )
}

interface AssetViewerProps extends Pick<AssetsPageProps, 'onFindVideo' | 'onAddToBoard' | 'onEdit' | 'onDownload' | 'onDelete'> {
  asset: CanvasAsset
  alone: boolean
  onMove(step: number): void
  onClose(): void
}

function AssetViewer({ asset, alone, onMove, onClose, onFindVideo, onAddToBoard, onEdit, onDownload, onDelete }: AssetViewerProps) {
  const [confirmingId, setConfirmingId] = useState<string>()
  // 删掉这一张会换成下一张，「删除」还在原来的位置，手抖的第二下会把下一张也删了。
  const [deletedId, setDeletedId] = useState<string>()
  const deleteGuard = useSubmitOnceSettled(deletedId !== undefined && deletedId !== asset.id ? deletedId : '')
  const playable = asset.kind === 'video' || asset.kind === 'audio'
  function cancelDelete() {
    setConfirmingId(undefined)
  }
  function confirmDelete() {
    setConfirmingId(undefined)
    setDeletedId(asset.id)
    onDelete(asset.id)
  }
  return (
    <Dialog label="查看素材" width={1440} bare closeOnScrim className="canvas-viewer" onClose={onClose}>
      <div className="canvas-viewer-keys" onKeyDown={(event) => {
        if (event.target instanceof HTMLMediaElement) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') onMove(event.key === 'ArrowLeft' ? -1 : 1)
      }}>
        {!alone && <button type="button" className="canvas-viewer-step previous" title="上一个 ←" aria-label="上一个" onClick={() => onMove(-1)}><Icon name="chevron-left" size={26} /></button>}
        <div className="canvas-viewer-picture">
          {asset.kind !== 'audio' && asset.kind !== 'text' && <img src={asset.url} alt={asset.title} />}
          {playable && <VideoPlayer key={asset.id} label="播放" src={asset.mediaUrl} onFind={() => onFindVideo(asset.id)} />}
          {asset.kind === 'text' && <p>{asset.title}</p>}
        </div>
        {!alone && <button type="button" className="canvas-viewer-step next" title="下一个 →" aria-label="下一个" onClick={() => onMove(1)}><Icon name="chevron-right" size={26} /></button>}
        <button type="button" className="canvas-viewer-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
        <div className="canvas-viewer-bar">
          <div><b>{asset.title}</b><small>{asset.detail}</small></div>
          <Button data-autofocus onClick={() => onAddToBoard(asset.id)}><Icon name="workflow" size={16} />添加到画布</Button>
          {asset.kind === 'image' && <Button onClick={() => onEdit(asset.id)}><Icon name="brush" size={16} />修改</Button>}
          <Button onClick={() => onDownload(asset.id)}><Icon name="download" size={16} />下载</Button>
          <Button
            className={classNames('canvas-viewer-delete', !deleteGuard.ready && 'settling')}
            title="删除" aria-label="删除" aria-disabled={!deleteGuard.ready || undefined}
            onClick={deleteGuard.ready ? () => setConfirmingId(asset.id) : undefined}
          ><Icon name="trash-2" size={16} /></Button>
        </div>
      </div>
      {confirmingId === asset.id && (
        <Dialog label="删除素材" width={420} className="canvas-unresolved" onClose={cancelDelete}>
          <h2 style={{ overflowWrap: 'anywhere' }}>删除“{asset.title}”？</h2>
          <p>删除后，可在提示消失前点击“撤销”。</p>
          <div>
            <Button data-autofocus onClick={cancelDelete}>取消</Button>
            <SettlingButton guard={deleteGuard} variant="danger" onSubmit={confirmDelete}>确认删除</SettlingButton>
          </div>
        </Dialog>
      )}
    </Dialog>
  )
}

interface PromptLibraryPageProps extends PromptListProps {
  /** 放到画布上，不生成。 */
  onUse(prompt: PromptSample): void
  onCopy(prompt: PromptSample): void
}

export function PromptLibraryPage({ onUse, onCopy, ...list }: PromptLibraryPageProps) {
  const { options, category, setCategory, search, setSearch, shown, actionFor, emptyText } = usePromptList(list)
  const once = useSubmitOnce()
  return (
    <div className="canvas-section">
      <PageHeader title="提示词库" />
      <div className="canvas-filters">
        <Segmented label="分类" options={options.map((value) => ({ value, label: value }))} value={category} onChange={setCategory} />
        <span className="xm-spacer" /><SearchField label="搜索提示词" value={search} onChange={setSearch} />
      </div>
      <div className="canvas-scroll below-filters">
        <ScrollArea>
          {shown.length > 0
            ? (
              <div className="canvas-prompts">
                {shown.map((prompt) => (
                  <div key={prompt.id} className="canvas-card">
                    <button type="button" aria-label={`添加到画布，${prompt.title}`} title="添加到画布" onClick={() => once(() => onUse(prompt))}>
                      {prompt.url ? <i><img src={prompt.url} alt="" loading="lazy" /></i> : <i className="words" data-category={prompt.category}>{prompt.text}</i>}
                      <span><b>{prompt.title}</b><small>{prompt.url ? prompt.text : prompt.category}</small></span>
                    </button>
                    {actionFor(prompt)}
                    <IconButton icon="copy" iconSize={16} label="复制提示词" onClick={() => onCopy(prompt)} />
                  </div>
                ))}
              </div>
            )
            : <div className="canvas-nothing-found" role="status">{emptyText}{list.status === 'failed' && <Button small onClick={list.onReload}>重试</Button>}</div>}
        </ScrollArea>
      </div>
    </div>
  )
}

interface TemplatesPageProps {
  /** 官方模板；现在只有电商这一个。 */
  featured?: { id: string; title: string; description: ReadonlyArray<string> }
  templates: ReadonlyArray<CanvasTemplate>
  usingTemplates?: ReadonlySet<string>
  savingTemplate?: boolean
  onUse(id: string): void
  onSaveCurrent(): void
}

export function TemplatesPage({ featured, templates, usingTemplates, savingTemplate, onUse, onSaveCurrent }: TemplatesPageProps) {
  const usingFeatured = featured && usingTemplates?.has(featured.id)
  return (
    <div className="canvas-section">
      <PageHeader title="画布模板" />
      <div className="canvas-scroll">
        <ScrollArea>
          <div className="canvas-templates">
            {featured && (
              <div className="canvas-featured">
                <img src={templateCover} alt="" />
                <div>
                  <b>{featured.title}</b><p>{featured.description.map((line) => <span key={line}>{line}</span>)}</p>
                  <Button disabled={usingFeatured} onClick={() => onUse(featured.id)}>{usingFeatured ? '正在使用…' : '使用模板'}</Button>
                </div>
              </div>
            )}
            <h2>我的模板</h2>
            <div className="canvas-own-templates">
              {templates.map((template) => {
                const using = usingTemplates?.has(template.id)
                return (
                  <button key={template.id} type="button" disabled={using} onClick={() => onUse(template.id)}>
                    <Picture src={template.thumbnailUrl}>{!template.thumbnailUrl && <Icon name="layout-template" size={24} />}</Picture>
                    <span><b>{template.name}</b><small>{using ? '正在使用…' : template.savedLabel}</small></span>
                  </button>
                )
              })}
              <button type="button" className="canvas-save-template" disabled={savingTemplate} onClick={onSaveCurrent}><Icon name="plus" size={18} />{savingTemplate ? '正在保存模板…' : '保存为模板'}</button>
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
