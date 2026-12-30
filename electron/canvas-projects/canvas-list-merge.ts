import { libraryFormat, maximumListed, type StoredAsset } from './canvas-library'
import { mergePrompts, promptsFormat } from './canvas-prompts'
import { conflictingClicks, keptTurns, maximumTurns, recoverPromptOverflow, turnsFormat, type StoredTurn } from './canvas-turns'
import { decodeKeptSource, type KeptJsonFormat } from './kept-json-file'

/**
 * 两个素材文件夹又合到一起时，「我的素材」清单、生成记录、提示词收藏合成一份，不是谁盖掉谁。这里只算合好以后是什么样，
 * 写盘在 media-root-move.ts。`kept` 是留下来用的那边：同一单的扣费记录也用它的，所以两边都有的以它为准。
 * 不看钟、不用随机数：合到一半断电，重来一次算出来的还是同一份。
 */
export type ListSide = 'kept' | 'other'

export interface ListFiles {
  /** 文件夹里没有这个文件时是 undefined。 */
  size(side: ListSide, file: string): number | undefined
  /** 读硬盘出错照样抛出去，不能当成「坏了」。 */
  read(side: ListSide, file: string, maximumBytes: number): Promise<Buffer>
}

export interface CombinedList {
  /** 合好的内容，和写它之前的那一份。留下来用的那边不用动时没有。 */
  readonly text?: string
  readonly previous?: string
  /** 合不进去的那份（坏了、更新的版本存的）：原样另放一份在旁边，不盖掉。 */
  readonly aside?: { readonly side: ListSide; readonly file: string }
}

const listName = /^projects\/v1\/(?:library|prompts|turns-[a-z]+|[a-f0-9-]{36}\/turns)\.json$/

function listOf(file: string): string | null {
  const main = file.endsWith('.bak') ? file.slice(0, -'.bak'.length) : file
  return listName.test(main) ? main : null
}

/** 两边都有的那几份。只有一边有的不用合，跟别的文件一样整份带走。 */
export function findSharedLists(kept: Iterable<string>, other: Iterable<string>): string[] {
  const [left, right] = [kept, other].map((files) => new Set([...files].flatMap((file) => listOf(file) ?? [])))
  return [...left].filter((file) => right.has(file)).sort()
}

/** 旁边那份的名字按内容起：重来一次还是这个名字，不会越放越多。 */
export function asideListName(file: string, sha256: string): string {
  return `${file.replace(/\.json(?:\.bak)?$/, '')}.kept-${sha256.slice(0, 16)}.json`
}

/** 都是旧的在前。两边各自的先后不变，按时间穿插。 */
function interleave<T extends { readonly createdAt: string }>(kept: readonly T[], added: readonly T[]): T[] {
  const merged: T[] = []
  let next = 0
  for (const item of kept) {
    while (next < added.length && added[next].createdAt < item.createdAt) {
      merged.push(added[next])
      next += 1
    }
    merged.push(item)
  }
  return [...merged, ...added.slice(next)]
}

/** 超出的从最早的丢起，先丢 `mayGo` 里排在前面的那一类。哪一类都不是的不丢。 */
function trim<T>(oldestFirst: readonly T[], limit: number, mayGo: readonly ((item: T) => boolean)[]): readonly T[] {
  let left = oldestFirst
  for (const test of mayGo) {
    let excess = left.length - limit
    left = left.filter((item) => {
      if (excess <= 0 || !test(item)) return true
      excess -= 1
      return false
    })
  }
  return left
}

/**
 * 只有一边移走了：分开用（`parted`）以后移走的就是移走了，不因为合到一起又冒出来。
 * 比那还早的，说明另一边后来又放回来了；说不准的也宁可留着。
 */
function mergeRemoval(kept: string | null, other: string | null, parted: number): string | null {
  if (kept && other) return kept
  const removedAt = kept ?? other
  return removedAt && Date.parse(removedAt) > parted ? removedAt : null
}

/** 新的在前，跟存着的次序一样。 */
export function mergeAssets(kept: readonly StoredAsset[], other: readonly StoredAsset[], parted: number): readonly StoredAsset[] {
  const known = new Set(kept.map(({ assetId }) => assetId))
  const others = new Map(other.map((asset) => [asset.assetId, asset]))
  const own = kept.map((asset) => {
    const twin = others.get(asset.assetId)
    return twin ? { ...asset, removedAt: mergeRemoval(asset.removedAt, twin.removedAt, parted) } : asset
  })
  const added = other.filter(({ assetId }) => !known.has(assetId))
  return [...trim(interleave([...own].reverse(), [...added].reverse()), maximumListed, [
    // 先腾出两边都移走了的。这里只算候选清单，写入前还需确认没有挤掉在用的素材。
    ({ assetId, removedAt }) => removedAt !== null && others.get(assetId)?.removedAt !== null,
    () => true,
  ])].reverse()
}

function isDecided({ outputs }: StoredTurn): boolean {
  return outputs.every(({ settled }) => settled)
}

/** 没做成、又没说清一定没扣费的。停下来的、没发出去的不算。 */
function mayBeCharged({ outputs }: StoredTurn): boolean {
  return outputs.some(({ ending }) => ending !== null && ending !== 'stopped' && ending !== 'not-sent')
}

/** 旧的在前。没查清的太多、一份放不下时回 null：哪一条都不能悄悄丢。 */
export function mergeTurns(kept: readonly StoredTurn[], other: readonly StoredTurn[]): readonly StoredTurn[] | null {
  const known = new Set(kept.map(({ turnId }) => turnId))
  const others = new Map(other.map((turn) => [turn.turnId, turn]))
  // 换到新文件夹以后重新记的那一轮没有描述，当时写了什么在原来那边。
  const own = kept.map((turn) => turn.prompt ? turn : { ...turn, prompt: others.get(turn.turnId)?.prompt ?? '' })
  const merged = trim(interleave(own, other.filter(({ turnId }) => !known.has(turnId))), keptTurns, [
    (turn) => isDecided(turn) && !mayBeCharged(turn),
    isDecided,
  ])
  return merged.length <= maximumTurns ? merged : null
}

interface ReadList<T> {
  readonly text: string
  readonly value: T
  readonly file: string
  readonly recovered?: CombinedList['aside']
  readonly conflict?: { readonly text: string; readonly value: T }
}

function stopUnverifiedMove(): never {
  throw new Error('生成记录无法核对，已停止搬家。请保留两个素材文件夹并联系客服。')
}

/** 跟页面读的时候一样：正本坏了看上一份，更新的版本存的不碰（kept-json-file.ts）。 */
async function readList<T>(
  format: KeptJsonFormat<T>, files: ListFiles, side: ListSide, main: string, conflicts?: (a: T, b: T) => boolean,
): Promise<ReadList<T> | null> {
  let selected: ReadList<T> | null = null
  let recovered: CombinedList['aside']
  for (const file of [main, main + '.bak']) {
    const size = files.size(side, file)
    if (size === undefined) continue
    // 和生成前写入时一样，只有上一份不能证明最后一次点击没有发出去。
    if (format.canRecoverText && (size > format.maximumBytes || (file !== main && !selected))) stopUnverifiedMove()
    if (size > format.maximumBytes) continue
    const bytes = await files.read(side, file, format.maximumBytes)
    const source = format.canRecoverText ? decodeKeptSource(bytes, format) : bytes.toString('utf8')
    let text: string
    let value: T
    if (typeof source === 'string') {
      const reading = format.read(source)
      if (reading.state === 'newer-version') break
      if (reading.state !== 'ready') continue
      text = source
      value = reading.value
    } else {
      // 有缺字节的记录不能静默跳到更早的备份。那一份里可能还没有这次点击。
      if (source.state !== 'damaged' || !source.recoverable || recovered) stopUnverifiedMove()
      recovered = { side, file }
      value = source.recoverable.value
      text = JSON.stringify(value)
    }
    if (!selected) {
      selected = { text, value, file }
      if (!conflicts) break
    } else if (conflicts?.(selected.value, value)) {
      return { ...selected, recovered, conflict: { text, value } }
    }
  }
  return selected && { ...selected, recovered }
}

async function combine<T>(
  format: KeptJsonFormat<T>, merge: (kept: T, other: T) => T | null, files: ListFiles, main: string,
  conflicts?: (a: T, b: T) => boolean,
): Promise<CombinedList | null> {
  const kept = await readList(format, files, 'kept', main, conflicts)
  const other = await readList(format, files, 'other', main, conflicts)
  const recovered = kept?.recovered ?? other?.recovered
  // 一次只能另存一份原件。需要留下两份，或另一侧的记录无法核对，先不搬。
  if (recovered && (!kept || !other || (kept.recovered && other.recovered)
    || !format.canRecoverText?.(kept.value) || !format.canRecoverText(other.value)
    || kept.conflict || other.conflict || conflicts?.(kept.value, other.value))) stopUnverifiedMove()
  function original(side: ListSide) {
    return { side, file: files.size(side, main) === undefined ? main + '.bak' : main }
  }
  if (!other) return { aside: original('other') }
  // 留下来用的那边读不出：用读得出的这份，页面照样能用。
  if (!kept) return { text: other.text, previous: other.conflict?.text, aside: original('kept') }
  const merged = merge(kept.value, other.value)
  const text = merged && JSON.stringify(merged)
  const fits = text && Buffer.byteLength(text) <= format.maximumBytes && format.read(text).state === 'ready'
  if (recovered) {
    if (!fits) stopUnverifiedMove()
    return { text, previous: kept.text, aside: recovered }
  }
  // 合并也会轮换备份。保留有分歧的那份，让重开后的写入核对仍能拦住重发。
  // 两份备份都得留、或者合并会挤掉冲突那一轮时，原地保留两个文件夹。
  const conflict = kept.conflict ?? other.conflict
  if (conflict) {
    if ((kept.conflict && other.conflict && kept.conflict.text !== other.conflict.text)
      || !fits || !conflicts?.(merged, conflict.value)) {
      throw new Error('生成记录和备份不一致，已停止搬家。请保留两个素材文件夹并联系客服。')
    }
    if (text === kept.text && kept.conflict) return null
    const damaged = kept.file !== main && files.size('kept', main) !== undefined
    return { text, previous: conflict.text, ...(damaged ? { aside: original('kept') } : {}) }
  }
  if (!fits) return { aside: original('other') }
  if (kept.file === main) return text === kept.text ? null : { text, previous: kept.text }
  const damaged = files.size('kept', main) !== undefined
  return { text, previous: kept.text, ...(damaged ? { aside: original('kept') } : {}) }
}

/** 一份清单两边合起来。什么都不用动时回 null。 */
export function combineCanvasList(main: string, files: ListFiles, parted: number): Promise<CombinedList | null> {
  if (main.endsWith('/library.json')) {
    return combine(libraryFormat, (kept, other) => {
      const assets = mergeAssets(kept.assets, other.assets, parted)
      if (kept.assets.length + other.assets.length > maximumListed) {
        // 只按编号核对，保留合并后的移除标记，断电重来时也不会恢复另一边已经移走的图。
        const listed = new Set(assets.map(({ assetId }) => assetId))
        if ([...kept.assets, ...other.assets].some(({ assetId, removedAt }) => !removedAt && !listed.has(assetId))) {
          throw new Error(`合并后「我的素材」会超过 ${maximumListed} 个，已停止搬家。请保留两个文件夹，整理素材后再试。`)
        }
      }
      return { version: other.version > kept.version ? other.version : kept.version, assets }
    }, files, main)
  }
  if (main.endsWith('/prompts.json')) return combine(promptsFormat, mergePrompts, files, main)
  const video = main.endsWith('/turns-video.json')
  const projectId = main.endsWith('/turns.json') ? main.split('/')[2] : null
  const format: typeof turnsFormat = video ? turnsFormat : {
    ...turnsFormat,
    recoverOverflow: recoverPromptOverflow,
    // 另存过的画布可以共用原来的账，但这份文件里的轮次必须属于当前画布或页面。
    canRecoverText: ({ turns }) => turns.every((turn) => turn.projectId === projectId
      && (projectId ? turn.place === 'board' : main === `projects/v1/turns-${turn.place}.json`)),
  }
  return combine(format, (kept, other) => {
    const turns = mergeTurns(kept.turns, other.turns)
    return turns && { version: kept.version, turns }
  }, files, main, video ? undefined : conflictingClicks)
}
