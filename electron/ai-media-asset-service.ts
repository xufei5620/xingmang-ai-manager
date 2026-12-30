import type { AiAssetStore, AiOwnedAssetRead, AiStoredAsset } from './ai-asset-store'
import type { AiStoredVideoAssetListItem, AiVideoAssetStore, AiVideoOwnedAssetRead } from './ai-video-asset-store'
import type { AiAudioAssetStore, AiAudioOwnedAssetRead, AiStoredAudioAssetListItem } from './ai-audio-asset-store'
import type { AiAssetLogicalMetadata, AiAssetMetadataStore, AiAssetSource } from './ai-asset-metadata-store'
import { MAXIMUM_INDEXED_ASSETS, type AiAssetIndexEntry } from './ai-asset-index'
import { assetThumbnailUrl } from './asset-thumbnail'
import { missingAiAssetMessages, resolveMissingAiAssetMessage } from './ai-asset-missing'
import { assertMutableAssetId, hasRecoveryVideoPrefix } from './recovery-video-id'
import type { AiAssetsChangedEvent } from './ipc-contract'

export type AiMediaAssetView = 'all' | 'favorites' | 'recent' | 'trash'
/**
 * `deleted-desc` is the recycle bin's own order and is not offered in the sort
 * control: a bin ordered by anything other than when things went into it makes
 * "what did I just delete" the hardest question to answer.
 */
export type AiMediaAssetSort = 'created-desc' | 'created-asc' | 'used-desc' | 'name-asc' | 'deleted-desc'

export interface AiMediaAssetListQuery {
  offset?: number
  limit?: number
  mediaType?: 'all' | 'image' | 'video' | 'audio'
  search?: string
  view?: AiMediaAssetView
  tag?: string
  source?: 'all' | AiAssetSource
  sort?: AiMediaAssetSort
  /**
   * Restricts the library to a known set of identifiers. "Find similar" resolves
   * a run or a source node to its assets outside this service and hands the set
   * in, so the restriction is applied before paging and the total stays honest.
   */
  assetIds?: readonly string[]
  /** Exact prompt match, used by "find similar" where a substring search would drag in unrelated work. */
  prompt?: string
}

export interface AiMediaAssetListPage {
  metadataUnavailable?: true
  items: Array<
    | (AiStoredAsset & { createdAt: string; mediaType: 'image'; thumbnailUrl: string; displayName: string; favorite: boolean; tags: string[]; source: AiAssetSource; lastUsedAt?: string; deletedAt?: string; prompt?: string })
    | (AiStoredVideoAssetListItem & { displayName: string; favorite: boolean; tags: string[]; source: AiAssetSource; lastUsedAt?: string; deletedAt?: string; prompt?: string })
    | (AiStoredAudioAssetListItem & { displayName: string; favorite: boolean; tags: string[]; source: AiAssetSource; lastUsedAt?: string; deletedAt?: string; prompt?: string })
  >
  offset: number
  limit: number
  total: number
  hasMore: boolean
  facets: AiMediaAssetFacets
}

/**
 * What the main window's library (「创作 › 作品库」) asks for. Pictures and videos
 * only, newest first; audio (the video editor's background music) is never listed.
 */
export interface AiMediaLibraryQuery {
  offset?: number
  limit?: number
  /** `film` lists only the videos named in `filmAssetIds`, `clip` every other video, `video` both. */
  kind?: 'all' | 'image' | 'video' | 'clip' | 'film'
  search?: string
  /**
   * The videos the caller knows to be finished films (the video editor's last
   * export of each project). The stores keep no such mark, so the caller, which
   * holds the projects, names them; ids this account does not own match nothing.
   */
  filmAssetIds?: readonly string[]
  /**
   * Assets the caller already knows match `search`. Prompts typed in the chat
   * and the video editor live in their own records, not in asset metadata, so
   * the page that holds those records finds the matches and hands the ids in.
   * They widen the search and never bypass ownership: an id is only ever
   * compared with this account's own index.
   */
  matchedAssetIds?: readonly string[]
}

/**
 * Which canvas project a library entry belongs to (fusion step 5). `used` marks
 * something the project only holds on a node, such as a file the user imported
 * there; without it the project made the asset.
 */
export interface AiMediaLibraryCanvasOrigin {
  projectId: string
  projectName: string
  used?: true
}

export interface AiMediaLibraryEntry {
  assetId: string
  mediaType: 'image' | 'video'
  createdAt: string
  /** Pictures only, from the stored file's extension (the store names files by sniffed content). */
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp'
  fileName: string
  /** The name the user gave it; absent while it still carries the stored file name. */
  name?: string
  prompt?: string
  canvas?: AiMediaLibraryCanvasOrigin
}

/**
 * One picture or video of a library before filtering and paging. No media is
 * read to build it. The account-wide library (canvas-project-asset-manager.ts)
 * merges the rows of several folders and pages them with pageAiMediaLibraryRows.
 */
export interface AiMediaLibraryRow {
  assetId: string
  mediaType: 'image' | 'video'
  createdAt: string
  extension: string
  fileName: string
  /** The name the user gave it; absent while it still carries the stored file name. */
  name?: string
  prompt?: string
  tags: readonly string[]
  source: AiAssetSource
  canvas?: AiMediaLibraryCanvasOrigin
}

export interface AiMediaLibraryPage {
  /** Some works are hidden because their recycle-bin status cannot be verified. */
  metadataUnavailable?: true
  metadataRecoveryId?: string
  items: AiMediaLibraryEntry[]
  offset: number
  limit: number
  /** Assets matching the kind and the search. */
  total: number
  hasMore: boolean
  /** The whole library regardless of the search: what the filter chips show. */
  counts: { image: number; video: number; film: number }
}

export interface AiMediaAssetFacets {
  /** Ordered by descending count, then by name. Counts cover the whole library. */
  tags: Array<{ tag: string; count: number }>
}

interface AiMediaAssetRow {
  entry: AiAssetIndexEntry
  displayName: string
  favorite: boolean
  tags: string[]
  source: AiAssetSource
  lastUsedAt?: string
  deletedAt?: string
  prompt?: string
}

// Bounded so the facet panel cannot grow a DTO without limit: the metadata
// store allows twelve tags per asset across five thousand assets.
const MAXIMUM_TAG_FACETS = 64
// Above one account's full index (MAXIMUM_INDEXED_ASSETS) so a library page
// never evicts its own hints.
const MAXIMUM_KIND_HINTS = 50_000

// The video editor keeps at most 200 projects, each with one finished film.
export const MAXIMUM_LIBRARY_FILM_IDS = 200
// One search can match every picture in a long chat history; past this the
// caller sends its newest matches and the rest are found by name or prompt.
export const MAXIMUM_LIBRARY_MATCHED_IDS = 2_000
export const MAXIMUM_LIBRARY_PAGE_SIZE = 60

const LIBRARY_IMAGE_MIME_TYPES: Readonly<Record<string, NonNullable<AiMediaLibraryEntry['mimeType']>>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
}

/** Refuses a malformed library query before any directory is listed. */
export function assertAiMediaLibraryQuery(query: AiMediaLibraryQuery): void {
  const offset = query.offset ?? 0
  const limit = query.limit ?? 24
  const search = query.search?.trim() ?? ''
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAXIMUM_INDEXED_ASSETS) throw new Error('AI 素材分页位置无效')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAXIMUM_LIBRARY_PAGE_SIZE) throw new Error('AI 素材分页数量无效')
  if (!['all', 'image', 'video', 'clip', 'film'].includes(query.kind ?? 'all')) throw new Error('AI 素材媒体类型无效')
  if (search.length > 128 || /[\x00-\x1F\x7F]/.test(search)) throw new Error('AI 素材搜索内容无效')
  if ((query.filmAssetIds?.length ?? 0) > MAXIMUM_LIBRARY_FILM_IDS) throw new Error('AI 素材筛选集合过大')
  if ((query.matchedAssetIds?.length ?? 0) > MAXIMUM_LIBRARY_MATCHED_IDS) throw new Error('AI 素材筛选集合过大')
}

/**
 * Filters, sorts and pages library rows, newest first. Pure: the rows may come
 * from one folder or from several merged ones. A canvas project's name is
 * searched like a prompt, so the works of 「双十一主图」 are found by that name.
 */
export function pageAiMediaLibraryRows(rows: readonly AiMediaLibraryRow[], query: AiMediaLibraryQuery = {}): AiMediaLibraryPage {
  assertAiMediaLibraryQuery(query)
  const offset = query.offset ?? 0
  const limit = query.limit ?? 24
  const kind = query.kind ?? 'all'
  const films = new Set(query.filmAssetIds ?? [])
  const matched = new Set(query.matchedAssetIds ?? [])
  const isFilm = (row: AiMediaLibraryRow) => row.mediaType === 'video' && films.has(row.assetId)
  const counts = {
    image: rows.filter((row) => row.mediaType === 'image').length,
    video: rows.filter((row) => row.mediaType === 'video').length,
    film: rows.filter(isFilm).length,
  }
  const normalizedSearch = (query.search?.trim() ?? '').toLocaleLowerCase('zh-CN')
  const listed = rows
    // clip is every video the page did not name as a film, so image + clip + film add up to the whole library.
    .filter((row) => kind === 'all' || (kind === 'film' ? isFilm(row) : kind === 'clip' ? row.mediaType === 'video' && !isFilm(row) : row.mediaType === kind))
    // The stored file name is not searched: every asset's begins with the
    // same prefix, so a word from it would match the whole library.
    .filter((row) => !normalizedSearch || matched.has(row.assetId) || [row.name ?? '', row.prompt ?? '', row.canvas?.projectName ?? '', ...row.tags]
      .some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedSearch)))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.assetId.localeCompare(left.assetId))
  const page = listed.slice(offset, offset + limit)
  return {
    items: page.map((row) => {
      const mimeType = row.mediaType === 'image' ? LIBRARY_IMAGE_MIME_TYPES[row.extension] : undefined
      return {
        assetId: row.assetId,
        mediaType: row.mediaType,
        createdAt: row.createdAt,
        ...(mimeType ? { mimeType } : {}),
        fileName: row.fileName,
        ...(row.name ? { name: row.name } : {}),
        ...(row.prompt ? { prompt: row.prompt } : {}),
        ...(row.canvas ? { canvas: row.canvas } : {}),
      }
    }),
    offset,
    limit,
    total: listed.length,
    hasMore: offset + page.length < listed.length,
    counts,
  }
}

type AiMediaAssetKind = 'image' | 'video' | 'audio'
const SEARCH_ORDER: readonly AiMediaAssetKind[] = ['image', 'video', 'audio']
type AiMediaOwnedRead = AiOwnedAssetRead | AiVideoOwnedAssetRead | AiAudioOwnedAssetRead

function tagFacets(rows: readonly AiMediaAssetRow[]): AiMediaAssetFacets['tags'] {
  const counts = new Map<string, number>()
  for (const row of rows) {
    for (const tag of row.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag, 'zh-CN'))
    .slice(0, MAXIMUM_TAG_FACETS)
}

/** An older or embedded store can still provide the same verified description with its whole-file reader. */
async function describeOwned<T>(store: {
  readOwned(userId: number, assetId: string): Promise<{ asset: T }>
  readOwnedMetadata?(userId: number, assetId: string): Promise<T>
}, userId: number, assetId: string): Promise<T> {
  if (store.readOwnedMetadata) return store.readOwnedMetadata(userId, assetId)
  return (await store.readOwned(userId, assetId)).asset
}

export function createAiMediaAssetService(options: {
  images: Pick<AiAssetStore, 'readOwned' | 'listOwnedIndex' | 'copy' | 'saveAs' | 'contextMenu' | 'resolveOwnedFilePath' | 'forgetOwned'>
  videos: Pick<AiVideoAssetStore, 'readOwned' | 'listOwnedIndex' | 'saveAs' | 'contextMenu' | 'resolveOwnedFilePath'> & Partial<Pick<AiVideoAssetStore, 'readOwnedMetadata'>>
  audios?: Pick<AiAudioAssetStore, 'readOwned' | 'listOwnedIndex' | 'saveAs' | 'contextMenu' | 'resolveOwnedFilePath'> & Partial<Pick<AiAudioAssetStore, 'readOwnedMetadata'>>
  metadata: Pick<AiAssetMetadataStore, 'getForLibrary' | 'getMany' | 'rename' | 'updatePreferences' | 'markUsed' | 'setSource' | 'softDelete' | 'restore' | 'forget'>
    & Partial<Pick<AiAssetMetadataStore, 'recoverMetadata'>>
  /**
   * Hands the file to the OS recycle bin. Injected so tests never delete
   * anything real, and so the service never imports Electron's shell.
   */
  trashItem: (filePath: string) => Promise<void>
  /** Fires after any committed mutation so caches can invalidate and the renderer can refresh immediately. */
  onChanged?: (event: AiAssetsChangedEvent) => void
}) {
  // Which store holds an identifier, learned from the library index and from
  // earlier lookups. Rename, favourite, delete and friends arrive with an id
  // only, and asking the image store first meant every video or audio id paid
  // a full search of the image store before the right store was even asked.
  // A hint only picks which store to ask first: that store still runs all of
  // its checks, and a stale hint falls back to asking each store in turn.
  const kindHints = new Map<string, AiMediaAssetKind>()

  function kindHintKey(userId: number, assetId: string): string {
    return `${userId}:${assetId}`
  }

  function rememberKind(userId: number, assetId: string, kind: AiMediaAssetKind): void {
    const key = kindHintKey(userId, assetId)
    if (kindHints.size >= MAXIMUM_KIND_HINTS && !kindHints.has(key)) kindHints.clear()
    kindHints.set(key, kind)
  }

  async function readOfKind(userId: number, assetId: string, kind: AiMediaAssetKind): Promise<AiMediaOwnedRead> {
    if (kind === 'image') return options.images.readOwned(userId, assetId)
    if (kind === 'video') return options.videos.readOwned(userId, assetId)
    if (!options.audios) throw new Error('音频素材能力不可用')
    return options.audios.readOwned(userId, assetId)
  }

  function searchOrder(hinted: AiMediaAssetKind | undefined): AiMediaAssetKind[] {
    // Images, then video, then audio, as always; a hinted store just goes first.
    return hinted ? [hinted, ...SEARCH_ORDER.filter((kind) => kind !== hinted)] : [...SEARCH_ORDER]
  }

  async function readAnyKind<T>(userId: number, assetId: string, read: (kind: AiMediaAssetKind) => Promise<T>): Promise<T> {
    if (hasRecoveryVideoPrefix(assetId)) return read('video')
    const hinted = kindHints.get(kindHintKey(userId, assetId))
    const failures: unknown[] = []
    for (const kind of searchOrder(hinted)) {
      if (kind === 'audio' && !options.audios) continue
      try {
        const result = await read(kind)
        rememberKind(userId, assetId, kind)
        return result
      } catch (error) {
        failures.push(error)
      }
    }
    // 一个编号只在一个库里，别的库都只会说「没有」。哪个库说了别的（文件在、但没过检查），
    // 那就是它真正的库和原因。以前最后问的那个库胜出，一张图找不到也说「音频」（D37）。
    const found = failures.find((error) => !(error instanceof Error && resolveMissingAiAssetMessage(error.message)))
    if (found !== undefined) throw found
    // 三个库都说没有，就是文件在外面被删了或挪走了：按作品库列出来时的类型说。类型记着不丢，
    // 客户再点一次说的还是同一句；编号不会换库，记着也不会把下一次问错地方。
    if (hinted) throw new Error(missingAiAssetMessages[hinted])
    throw new Error('AI 素材不存在或无权访问')
  }

  async function readOwned(userId: number, assetId: string, kind?: AiMediaAssetKind): Promise<AiMediaOwnedRead> {
    if (kind && kind !== 'video' && hasRecoveryVideoPrefix(assetId)) throw new Error('找回的视频类型不匹配')
    if (kind) return readOfKind(userId, assetId, kind)
    return readAnyKind(userId, assetId, (mediaType) => readOfKind(userId, assetId, mediaType))
  }

  function libraryRow(entry: AiAssetIndexEntry, logical: AiAssetLogicalMetadata | undefined): AiMediaAssetRow {
    return {
      entry,
      displayName: logical?.displayName ?? entry.fileName,
      favorite: logical?.favorite === true,
      tags: [...(logical?.tags ?? [])],
      source: logical?.source ?? 'legacy' as AiAssetSource,
      ...(logical?.lastUsedAt ? { lastUsedAt: logical.lastUsedAt } : {}),
      ...(logical?.deletedAt ? { deletedAt: logical.deletedAt } : {}),
      ...(logical?.prompt ? { prompt: logical.prompt } : {}),
    }
  }

  async function indexedEntry(userId: number, assetId: string): Promise<AiAssetIndexEntry | undefined> {
    for (const kind of searchOrder(kindHints.get(kindHintKey(userId, assetId)))) {
      const store = kind === 'image' ? options.images : kind === 'video' ? options.videos : options.audios
      const entry = (await store?.listOwnedIndex(userId))?.find((candidate) => candidate.assetId === assetId)
      if (entry) return entry
    }
    return undefined
  }

  /**
   * One asset exactly as a library page lists it, in the bin or not (the
   * canvas's getAssetDetail). Found through the index like a page, so a video
   * is read once, by the hydration, and an id this account does not own is
   * refused with the same words as readOwned. The canvas asks for up to a
   * hundred of these in a row, so the store a hint names is listed first and
   * usually alone.
   */
  async function readOwnedDetail(userId: number, assetId: string): Promise<AiMediaAssetListPage['items'][number]> {
    // The canvas asks for details before showing a preview or extracting a
    // frame. A recovery receipt never becomes a row in the classic index.
    if (hasRecoveryVideoPrefix(assetId)) {
      const asset = await options.videos.readOwnedMetadata?.(userId, assetId)
      if (!asset?.createdAt) throw new Error('找回的视频不可用')
      return {
        ...asset, createdAt: asset.createdAt, mediaType: 'video', thumbnailUrl: assetThumbnailUrl(assetId, 'video'),
        displayName: asset.fileName, favorite: false, tags: [], source: 'generated',
      }
    }
    const entry = await indexedEntry(userId, assetId)
    if (!entry) throw new Error('AI 素材不存在或无权访问')
    rememberKind(userId, entry.assetId, entry.mediaType)
    const metadata = await options.metadata.getMany(userId, [entry.assetId])
    const [item] = await hydrateRows(userId, [libraryRow(entry, metadata[entry.assetId])])
    if (!item) throw new Error('AI 素材不存在或无权访问')
    return item
  }

  async function listOwnedPage(userId: number, query: AiMediaAssetListQuery = {}): Promise<AiMediaAssetListPage> {
    const offset = query.offset ?? 0
    const limit = query.limit ?? 24
    const mediaType = query.mediaType ?? 'all'
    const search = query.search?.trim() ?? ''
    const view = query.view ?? 'all'
    const tag = query.tag?.trim() ?? ''
    const source = query.source ?? 'all'
    const sort = query.sort ?? (view === 'recent' ? 'used-desc' : view === 'trash' ? 'deleted-desc' : 'created-desc')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAXIMUM_INDEXED_ASSETS) throw new Error('AI 素材分页位置无效')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('AI 素材分页数量无效')
    if (!['all', 'image', 'video', 'audio'].includes(mediaType)) throw new Error('AI 素材媒体类型无效')
    if (search.length > 128 || /[\x00-\x1F\x7F]/.test(search)) throw new Error('AI 素材搜索内容无效')
    if (!['all', 'favorites', 'recent', 'trash'].includes(view)) throw new Error('AI 素材快速视图无效')
    if (tag.length > 32 || /[\x00-\x1F\x7F]/.test(tag)) throw new Error('AI 素材标签筛选无效')
    if (!['all', 'generated', 'imported', 'legacy'].includes(source)) throw new Error('AI 素材来源筛选无效')
    if (!['created-desc', 'created-asc', 'used-desc', 'name-asc', 'deleted-desc'].includes(sort)) throw new Error('AI 素材排序无效')
    const promptFilter = query.prompt?.trim() ?? ''
    if (promptFilter.length > 2_000) throw new Error('AI 素材提示词筛选无效')
    const restriction = query.assetIds ? new Set(query.assetIds) : null
    if (restriction && restriction.size > MAXIMUM_INDEXED_ASSETS) throw new Error('AI 素材筛选集合过大')
    // Filtering, sorting and paging all run on the complete index. The previous
    // implementation asked each store for its first 500 fully-decoded assets and
    // only then searched and sorted, so past that ceiling the library silently
    // answered from an arbitrary slice while reporting its size as the total.
    const [images, videos, audios] = await Promise.all([
      mediaType === 'video' || mediaType === 'audio' ? [] : options.images.listOwnedIndex(userId),
      mediaType === 'image' || mediaType === 'audio' ? [] : options.videos.listOwnedIndex(userId),
      mediaType === 'image' || mediaType === 'video' || !options.audios ? [] : options.audios.listOwnedIndex(userId),
    ])
    for (const entry of [...images, ...videos, ...audios]) rememberKind(userId, entry.assetId, entry.mediaType)
    const { records, unavailable } = await options.metadata.getForLibrary(userId)
    const normalizedSearch = search.toLocaleLowerCase('zh-CN')
    const scoped = [...images, ...videos, ...audios]
      .filter((entry) => !unavailable?.(entry.assetId))
      .map((entry) => libraryRow(entry, records[entry.assetId]))
      .filter((row) => !restriction || restriction.has(row.entry.assetId))
      .filter((row) => !promptFilter || row.prompt === promptFilter)
      // A deleted asset is absent from every view but the bin, and the bin
      // contains nothing else. Leaking one into the normal library would make
      // "deleted" mean nothing.
      .filter((row) => (view === 'trash') === Boolean(row.deletedAt))
      .filter((row) => view !== 'favorites' || row.favorite)
      .filter((row) => view !== 'recent' || Boolean(row.lastUsedAt))
      .filter((row) => source === 'all' || row.source === source)
      // The prompt is searchable because it is the one thing a person reliably
      // remembers about an image they generated weeks ago.
      .filter((row) => !normalizedSearch || [row.displayName, row.entry.fileName, row.entry.assetId, row.prompt ?? '', ...row.tags]
        .some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedSearch)))
    // Counted before the tag filter so that picking one tag does not erase its
    // siblings from the panel, and over the whole scoped library rather than
    // the current page, which used to make the tag list change while paging.
    const facets = { tags: tagFacets(scoped) }
    const rows = scoped
      .filter((row) => !tag || row.tags.includes(tag))
      .sort((left, right) => {
        if (sort === 'created-asc') return left.entry.createdAt.localeCompare(right.entry.createdAt) || left.entry.assetId.localeCompare(right.entry.assetId)
        if (sort === 'used-desc') return (right.lastUsedAt ?? '').localeCompare(left.lastUsedAt ?? '') || right.entry.createdAt.localeCompare(left.entry.createdAt) || right.entry.assetId.localeCompare(left.entry.assetId)
        if (sort === 'name-asc') return left.displayName.localeCompare(right.displayName, 'zh-CN') || right.entry.createdAt.localeCompare(left.entry.createdAt) || right.entry.assetId.localeCompare(left.entry.assetId)
        if (sort === 'deleted-desc') return (right.deletedAt ?? '').localeCompare(left.deletedAt ?? '') || right.entry.createdAt.localeCompare(left.entry.createdAt) || right.entry.assetId.localeCompare(left.entry.assetId)
        return right.entry.createdAt.localeCompare(left.entry.createdAt) || right.entry.assetId.localeCompare(left.entry.assetId)
      })
    const page = rows.slice(offset, offset + limit)
    return {
      items: await hydrateRows(userId, page),
      offset,
      limit,
      total: rows.length,
      hasMore: offset + page.length < rows.length,
      facets,
      ...(unavailable ? { metadataUnavailable: true } : {}),
    }
  }

  /** The name the user gave an asset; undefined while it still shows the stored file name. */
  function givenName(row: AiMediaAssetRow): string | undefined {
    return row.displayName !== row.entry.fileName ? row.displayName : undefined
  }

  /**
   * The rows of the main window's library page. Unlike listOwnedPage this reads
   * no media at all: the grid shows the derived thumbnail, and width, height
   * and duration are read by the page from the picture or video it opens.
   * Hydrating a page of videos here would pull every file, up to 512 MB each,
   * through memory just to print a duration. The index is a fresh directory
   * listing, so a file removed outside the app is simply not listed.
   */
  async function readLibrary(userId: number, offerRecovery = false) {
    const [images, videos] = await Promise.all([options.images.listOwnedIndex(userId), options.videos.listOwnedIndex(userId)])
    for (const entry of [...images, ...videos]) rememberKind(userId, entry.assetId, entry.mediaType)
    const { records, unavailable, recoveryId } = await options.metadata.getForLibrary(userId, offerRecovery)
    const rows = [...images, ...videos]
      .filter((entry) => !unavailable?.(entry.assetId))
      .map((entry) => libraryRow(entry, records[entry.assetId]))
      // The bin belongs to the canvas library; what sits in it is not shown here.
      .filter((row) => !row.deletedAt)
      .map((row) => ({
        assetId: row.entry.assetId,
        mediaType: row.entry.mediaType === 'video' ? 'video' as const : 'image' as const,
        createdAt: row.entry.createdAt,
        extension: row.entry.extension,
        fileName: row.entry.fileName,
        ...(givenName(row) ? { name: givenName(row) } : {}),
        ...(row.prompt ? { prompt: row.prompt } : {}),
        tags: row.tags,
        source: row.source,
      }))
    return { rows, metadataUnavailable: Boolean(unavailable), recoveryId }
  }

  async function listOwnedLibraryRows(userId: number): Promise<AiMediaLibraryRow[]> {
    return (await readLibrary(userId)).rows
  }

  /** One folder's library page: the rows above, filtered and paged. */
  async function listOwnedLibrary(
    userId: number, query: AiMediaLibraryQuery = {}, { includeMetadataRecovery = false } = {},
  ): Promise<AiMediaLibraryPage> {
    assertAiMediaLibraryQuery(query)
    const { rows, metadataUnavailable, recoveryId } = await readLibrary(userId, includeMetadataRecovery)
    const page = pageAiMediaLibraryRows(rows, query)
    if (metadataUnavailable) page.metadataUnavailable = true
    if (includeMetadataRecovery && recoveryId && options.metadata.recoverMetadata) page.metadataRecoveryId = recoveryId
    return page
  }

  async function recoverMetadata(userId: number, recoveryId: string, isCurrent: () => boolean): Promise<boolean> {
    if (!await options.metadata.recoverMetadata?.(userId, recoveryId, isCurrent)) return false
    emitChanged({ mediaType: 'all', reason: 'updated' })
    return true
  }

  /**
   * Reads media for one page only. Hydration stays serial because each read
   * pulls a whole file into memory under the owning store's size ceiling, and
   * a 128 MB video times any concurrency factor is a real memory spike. Serial
   * reads of at most `limit` files still cost a fraction of the old path, which
   * decoded up to 500 files before it could answer.
   */
  async function hydrateRows(userId: number, rows: readonly AiMediaAssetRow[]): Promise<AiMediaAssetListPage['items']> {
    const items: AiMediaAssetListPage['items'] = []
    for (const row of rows) {
      const organization = {
        displayName: row.displayName,
        favorite: row.favorite,
        tags: row.tags,
        source: row.source,
        ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
        ...(row.deletedAt ? { deletedAt: row.deletedAt } : {}),
        ...(row.prompt ? { prompt: row.prompt } : {}),
      }
      try {
        // A file deleted or damaged between indexing and hydration is omitted
        // rather than failing the whole page.
        // thumbnailUrl points at the derived 320 pixel image rather than the
        // original. A grid of two dozen tiles used to decode close to a hundred
        // megabytes of full resolution bitmaps for previews a few hundred
        // pixels wide.
        if (row.entry.mediaType === 'image') {
          const { asset } = await options.images.readOwned(userId, row.entry.assetId)
          items.push({ ...asset, createdAt: row.entry.createdAt, mediaType: 'image', thumbnailUrl: assetThumbnailUrl(row.entry.assetId, 'image'), ...organization })
        } else if (row.entry.mediaType === 'video') {
          const asset = await describeOwned(options.videos, userId, row.entry.assetId)
          items.push({ ...asset, createdAt: row.entry.createdAt, mediaType: 'video', thumbnailUrl: assetThumbnailUrl(row.entry.assetId, 'video'), ...organization })
        } else if (options.audios) {
          const asset = await describeOwned(options.audios, userId, row.entry.assetId)
          items.push({ ...asset, createdAt: row.entry.createdAt, mediaType: 'audio', thumbnailUrl: asset.localUrl, ...organization })
        }
      } catch {
        continue
      }
    }
    return items
  }

  async function assetKind(userId: number, assetId: string): Promise<AiMediaAssetKind> {
    return readAnyKind(userId, assetId, async (kind) => {
      if (kind === 'video') await describeOwned(options.videos, userId, assetId)
      else if (kind === 'audio' && options.audios) await describeOwned(options.audios, userId, assetId)
      else await readOfKind(userId, assetId, kind)
      return kind
    })
  }

  async function copy(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (await assetKind(userId, assetId) !== 'image') throw new Error('视频不支持复制，请使用另存为')
    await options.images.copy(userId, assetId, authorize)
  }

  async function saveAs(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<boolean> {
    if (hasRecoveryVideoPrefix(assetId)) return options.videos.saveAs(userId, assetId, authorize)
    const kind = await assetKind(userId, assetId)
    if (kind === 'image') return options.images.saveAs(userId, assetId, authorize)
    if (kind === 'video') return options.videos.saveAs(userId, assetId, authorize)
    if (!options.audios) throw new Error('音频素材能力不可用')
    return options.audios.saveAs(userId, assetId, authorize)
  }

  async function contextMenu(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (hasRecoveryVideoPrefix(assetId)) return options.videos.contextMenu(userId, assetId, authorize)
    const kind = await assetKind(userId, assetId)
    if (kind === 'image') return options.images.contextMenu(userId, assetId, authorize)
    if (kind === 'video') return options.videos.contextMenu(userId, assetId, authorize)
    if (!options.audios) throw new Error('音频素材能力不可用')
    return options.audios.contextMenu(userId, assetId, authorize)
  }

  function emitChanged(event: AiAssetsChangedEvent): void {
    try {
      options.onChanged?.(event)
    } catch {
      // 通知失败不得中断已提交的素材写操作。
    }
  }

  async function rename(userId: number, assetId: string, displayName: string) {
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    const renamed = await options.metadata.rename(userId, assetId, displayName)
    emitChanged({ mediaType: kind, reason: 'updated', assetId: renamed.assetId })
    return { assetId: renamed.assetId, displayName: renamed.displayName }
  }

  async function updateMetadata(userId: number, assetId: string, input: { favorite?: boolean; tags?: string[] }) {
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    const updated = await options.metadata.updatePreferences(userId, assetId, input)
    emitChanged({ mediaType: kind, reason: 'updated', assetId: updated.assetId })
    return {
      assetId: updated.assetId,
      favorite: updated.favorite === true,
      tags: [...(updated.tags ?? [])],
      ...(updated.lastUsedAt ? { lastUsedAt: updated.lastUsedAt } : {}),
    }
  }

  async function markUsed(userId: number, assetId: string) {
    assertMutableAssetId(assetId)
    await assetKind(userId, assetId)
    const updated = await options.metadata.markUsed(userId, assetId)
    return { assetId: updated.assetId, lastUsedAt: updated.lastUsedAt as string }
  }

  async function setSource(
    userId: number,
    assetId: string,
    source: AiAssetSource,
    prompt?: string,
    changeOptions?: { notify?: boolean },
  ) {
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    const updated = await options.metadata.setSource(userId, assetId, source, prompt)
    if (changeOptions?.notify !== false) {
      emitChanged({ mediaType: kind, reason: source === 'imported' ? 'imported' : 'created', assetId: updated.assetId })
    }
    return { assetId: updated.assetId, source: updated.source as AiAssetSource }
  }

  /**
   * Moves an asset to the recycle bin. Nothing is written outside the metadata
   * file, so this is cheap to undo and cannot lose bytes.
   */
  async function softDelete(userId: number, assetId: string) {
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    const deleted = await options.metadata.softDelete(userId, assetId)
    emitChanged({ mediaType: kind, reason: 'deleted', assetId: deleted.assetId })
    return { assetId: deleted.assetId, deletedAt: deleted.deletedAt as string }
  }

  async function restore(userId: number, assetId: string, changeOptions?: { notify?: boolean }) {
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    const restored = await options.metadata.restore(userId, assetId)
    if (changeOptions?.notify !== false) {
      emitChanged({ mediaType: kind, reason: 'restored', assetId: restored.assetId })
    }
    return { assetId: restored.assetId }
  }

  /**
   * Empties one asset out of the bin for good.
   *
   * Reference blocking happens here and only here. Refusing to soft delete a
   * referenced asset would make the bin useless -- assets are referenced
   * precisely because they were used -- while permanent deletion is the point
   * of no return, and a workflow that loses an input it still points at cannot
   * be repaired by undo.
   *
   * The bytes go to the OS trash rather than to unlink: this is a user's
   * artwork, and the last recoverable copy should not depend on us.
   */
  async function purge(
    userId: number,
    assetId: string,
    references?: () => Promise<{ inUse: boolean }>,
  ) {
    // purge hands a path directly to the OS, bypassing the store's removeOwned.
    assertMutableAssetId(assetId)
    const kind = await assetKind(userId, assetId)
    if (references) {
      const report = await references()
      if (report.inUse) throw new Error('该素材仍被工作流或运行记录引用，无法彻底删除')
    }
    // Do not move the original to the OS trash only to discover that the bin record is unreadable.
    await options.metadata.getMany(userId, [assetId])
    const filePath = kind === 'image'
      ? await options.images.resolveOwnedFilePath(userId, assetId)
      : kind === 'video'
        ? await options.videos.resolveOwnedFilePath(userId, assetId)
        : await (options.audios ?? never('音频素材能力不可用')).resolveOwnedFilePath(userId, assetId)
    await options.trashItem(filePath)
    if (kind === 'image') options.images.forgetOwned(assetId)
    kindHints.delete(kindHintKey(userId, assetId))
    // Metadata is dropped last: a record without a file shows as a broken tile,
    // while a file without a record is simply an unnamed asset.
    await options.metadata.forget(userId, assetId)
    emitChanged({ mediaType: kind, reason: 'purged', assetId })
    return { assetId }
  }

  function never(message: string): never {
    throw new Error(message)
  }

  return { readOwned, readOwnedDetail, listOwnedPage, listOwnedLibrary, listOwnedLibraryRows, recoverMetadata, copy, saveAs, contextMenu, rename, updateMetadata, markUsed, setSource, softDelete, restore, purge }
}

export type AiMediaAssetService = ReturnType<typeof createAiMediaAssetService>
