import { useEffect, useRef, useState } from 'react'
import type { AiAssetsChangedEvent, AiLibraryEntry, AiLibraryPage, XingmangApi } from '../../../../electron/ipc-contract'
import { useLatestRequest } from '../../latest-request'
import { cleanLibrarySearch, libraryPageSize, maxLibraryMatchedIds, type LibraryKind } from './library'

export type CreateLibraryBridge = Pick<XingmangApi, 'listAiLibrary'> & Partial<Pick<XingmangApi, 'onAiAssetsChanged'>>

export const LIBRARY_ASSET_CHANGE_DEBOUNCE_MS = 120

/**
 * 订阅主进程的资产变更事件并防抖触发静默刷新（Phase 3 死结 ③）：
 * - 作品库只展示图片与视频，纯音频事件不触发无谓重查；
 * - 批量写入或导入时 120ms 窗口内多次广播合并为一次静默刷新；
 * - 未提供 `onAiAssetsChanged` 的旧测试替身优雅回退为空退订。
 */
export function subscribeLibraryAssetChanges(
  bridge: Pick<CreateLibraryBridge, 'onAiAssetsChanged'>,
  onRefresh: () => void,
  debounceMs = LIBRARY_ASSET_CHANGE_DEBOUNCE_MS,
): () => void {
  if (typeof bridge.onAiAssetsChanged !== 'function') return () => {}
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  const unsubscribe = bridge.onAiAssetsChanged((event?: AiAssetsChangedEvent) => {
    if (disposed) return
    if (event?.mediaType === 'audio') return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (!disposed) onRefresh()
    }, debounceMs)
  })
  return () => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    unsubscribe()
  }
}

export interface CreateLibrary {
  /** unreadable：这一次没读出来，页面上说一句、给「重试」。 */
  status: 'loading' | 'ready' | 'unreadable'
  /** 整个作品库各类有多少（不随搜索变）；还没读到是 null。 */
  counts: AiLibraryPage['counts'] | null
  kind: LibraryKind
  /** 现在按它搜着的那几个字（洗过的）。 */
  search: string
  items: readonly AiLibraryEntry[]
  /** 现在这一类、这次搜索一共有多少。 */
  total: number
  hasMore: boolean
  loadingMore: boolean
  setKind(kind: LibraryKind): void
  /** matchedAssetIds：页面这边对得上这几个字的作品（当时写的那句话、对话和视频的名字），主进程再加上它自己记着的。 */
  setSearch(search: string, matchedAssetIds: readonly string[]): void
  loadMore(): void
  /** 重读已展开的作品，保留分页位置。 */
  refresh(): void
}

interface Query { kind: LibraryKind, search: string, matched: readonly string[] }
interface Listed { items: readonly AiLibraryEntry[], total: number, hasMore: boolean }

const nothingListed: Listed = { items: [], total: 0, hasMore: false }
const noMatches: readonly string[] = []

/**
 * 当前账号的作品库（融合第 3 步）：主进程只列编号和时间，不读文件，所以这一页露面、窗口回到前台、
 * 对话里刚出完一张图时都可以再读一遍。filmAssetIds 是每条视频上一次拼好的成片，主进程拿它分出「成片」。
 * initialKind：只让挑图片、只让挑视频的选择框从那一类开始。
 * canvasProjectId：只列这一个画布项目里做出来的（融合第 5 步，点开一个画布项目时用）；用它的那一块按项目编号做 key，
 * 换一个项目就是换一份新的，这里不用管中途换编号。
 */
export function useCreateLibrary(bridge: CreateLibraryBridge, active: boolean, filmAssetIds: readonly string[], initialKind: LibraryKind = 'all', canvasProjectId?: string): CreateLibrary {
  const latest = useLatestRequest()
  const [query, setQuery] = useState<Query>({ kind: initialKind, search: '', matched: noMatches })
  const [status, setStatus] = useState<CreateLibrary['status']>('loading')
  const [counts, setCounts] = useState<AiLibraryPage['counts'] | null>(null)
  const [listed, setListed] = useState<Listed>(nothingListed)
  const [loadingMore, setLoadingMore] = useState(false)
  const listedRef = useRef(listed)
  listedRef.current = listed
  const queryRef = useRef(query)
  queryRef.current = query
  const filmsRef = useRef(filmAssetIds)
  filmsRef.current = filmAssetIds
  const filmKey = filmAssetIds.join(',')

  const input = (offset: number) => ({
    offset, limit: libraryPageSize, kind: queryRef.current.kind,
    ...(queryRef.current.search ? { search: queryRef.current.search, matchedAssetIds: queryRef.current.matched.slice(0, maxLibraryMatchedIds) } : {}),
    ...(filmsRef.current.length ? { filmAssetIds: [...filmsRef.current] } : {}),
    ...(canvasProjectId ? { canvasProjectId } : {}),
  })
  // 静默刷新也要覆盖已展开的页。每次只取元数据，按主进程 MAXIMUM_LIBRARY_PAGE_SIZE 分批串行，
  // 全部读完再替换，避免后页失败或切换筛选时把新旧结果拼在一起。
  const load = (replace: boolean) => {
    const current = latest.begin()
    const shown = listedRef.current
    const target = replace ? libraryPageSize : Math.max(libraryPageSize, shown.items.length)
    const query = input(0)
    setLoadingMore(false)
    const refresh = async () => {
      const items = new Map<string, AiLibraryEntry>()
      for (let offset = 0; offset < target;) {
        const page = await bridge.listAiLibrary({ ...query, offset, limit: Math.min(60, target - offset) })
        if (!current()) return
        for (const item of page.items) items.set(item.assetId, item)
        offset += page.items.length
        if (page.hasMore && page.items.length && offset < target) continue
        setCounts(page.counts)
        setStatus('ready')
        const loaded = [...items.values()]
        if (replace || shown.total !== page.total || shown.hasMore !== page.hasMore || loaded.length !== shown.items.length
          || !loaded.every((item, index) => sameWork(shown.items[index], item))) {
          setListed({ items: loaded, total: page.total, hasMore: page.hasMore })
        }
        return
      }
    }
    void refresh().catch(() => {
      if (!current()) return
      // 换了筛选没读出来：不能拿上一类的东西充数。再读一遍没读出来：留着已经列出来的。
      if (replace) setListed(nothingListed)
      setStatus((previous) => replace || previous !== 'ready' ? 'unreadable' : previous)
    })
  }
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    if (!active) return
    loadRef.current(true)
  }, [active, bridge, query])
  useEffect(() => {
    if (!active) return
    const onFocus = () => loadRef.current(false)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [active, bridge])
  // 主进程任一路径写入/删改素材时实时静默刷新，告别 5 秒延迟。
  useEffect(() => {
    if (!active) return
    return subscribeLibraryAssetChanges(bridge, () => loadRef.current(false))
  }, [active, bridge])
  // 又拼好了一条成片：各类的数要重新数。
  const firstFilmKey = useRef(filmKey)
  useEffect(() => {
    if (firstFilmKey.current === filmKey) return
    firstFilmKey.current = filmKey
    if (active) loadRef.current(false)
  }, [active, filmKey])

  const loadMore = () => {
    const shown = listedRef.current
    if (loadingMore || !shown.hasMore || status !== 'ready') return
    // 跟「再读一遍」共用一个先后：中途换了筛选、列表换过，这一页就不接上去。
    const current = latest.begin()
    setLoadingMore(true)
    bridge.listAiLibrary(input(shown.items.length)).then(
      (page) => {
        if (!current()) return
        const known = new Set(shown.items.map((item) => item.assetId))
        setCounts(page.counts)
        setListed({ items: [...shown.items, ...page.items.filter((item) => !known.has(item.assetId))], total: page.total, hasMore: page.hasMore })
        setLoadingMore(false)
      },
      () => { if (current()) setLoadingMore(false) },
    )
  }

  return {
    status, counts, kind: query.kind, search: query.search, items: listed.items, total: listed.total, hasMore: listed.hasMore, loadingMore,
    setKind: (kind) => setQuery((previous) => previous.kind === kind ? previous : { ...previous, kind }),
    setSearch: (search, matchedAssetIds) => {
      const text = cleanLibrarySearch(search)
      setQuery((previous) => previous.search === text && sameIds(previous.matched, text ? matchedAssetIds : noMatches) ? previous : { ...previous, search: text, matched: text ? matchedAssetIds : noMatches })
    },
    loadMore,
    refresh: () => loadRef.current(false),
  }
}

function sameWork(left: AiLibraryEntry, right: AiLibraryEntry): boolean {
  return left.assetId === right.assetId && left.name === right.name && left.prompt === right.prompt
    && left.mediaType === right.mediaType && left.createdAt === right.createdAt
    && left.fileName === right.fileName && left.mimeType === right.mimeType
    && left.canvas?.projectId === right.canvas?.projectId && left.canvas?.projectName === right.canvas?.projectName
    && left.canvas?.used === right.canvas?.used
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}
