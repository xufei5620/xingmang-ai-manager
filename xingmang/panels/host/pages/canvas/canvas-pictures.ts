import type { CanvasAssetImage, CanvasAssetImageSize } from '../../../../core/canvas-contract'
import type { PictureProblem } from '../../../pages/canvas/board/board-model'

const together = 3
const announceDelay = 30
/** 在原来那块硬盘上的，隔多久看一眼接回来没有。一直没有就越看越少：每看一遍主进程都要问一次系统。 */
const firstLook = 30_000
const longestLook = 10 * 60_000
const kept: Readonly<Record<CanvasAssetImageSize, number>> = { thumbnail: 1_200, preview: 60 }

interface PictureFailure {
  readonly code?: string
  readonly problem?: PictureProblem
  readonly customerMessage: string
}

export interface CanvasPictures {
  /** 有就给；没有就排队去取，取回来会通知界面再画一遍。 */
  get(assetId: string | undefined, size: CanvasAssetImageSize): CanvasAssetImage | undefined
  /** 等它取回来。取不到回 null。 */
  load(assetId: string, size: CanvasAssetImageSize): Promise<CanvasAssetImage | null>
  /** 没取到的那几张再试一次，例如硬盘重新插上以后。 */
  retryMissing(): void
  /** 为什么没有取到。还没去取、说不清的回 undefined。 */
  problem(assetId: string): PictureProblem | undefined
  /** 缩略图能打开，大图仍可能超限。只取这一次要看的那一份的提示。 */
  message(assetId: string, size: CanvasAssetImageSize): string | undefined
  code(assetId: string, size: CanvasAssetImageSize): string | undefined
  /** 客户刚回到窗口里：原来那块硬盘可能接上了，不等到点就看一眼。 */
  lookAgain(): void
}

/**
 * 界面拿不到文件，图都要向主进程要。同一张只要一次，一起要的不超过三张，
 * 五百格的画布打开时才不会把主进程堵住。
 */
export function createCanvasPictures(fetchImage: (assetId: string, size: CanvasAssetImageSize) => Promise<CanvasAssetImage | PictureFailure | null>, changed: () => void): CanvasPictures {
  const images = { thumbnail: new Map<string, CanvasAssetImage>(), preview: new Map<string, CanvasAssetImage>() }
  const loading = new Map<string, Promise<CanvasAssetImage | null>>()
  const missing = new Map<string, { readonly assetId: string; readonly size: CanvasAssetImageSize } & Partial<PictureFailure>>()
  /** 要重新取的。取回来之前那一格照样写着原来那句话，不闪一下。 */
  const stale = new Set<string>()
  let lookTimer: ReturnType<typeof setTimeout> | undefined
  let nextLook = firstLook
  const waiting: (() => void)[] = []
  let running = 0
  let announcing = false

  /** 一口气回来好几张的，合起来只叫界面画一遍。 */
  function announce(): void {
    if (announcing) return
    announcing = true
    setTimeout(() => {
      announcing = false
      changed()
    }, announceDelay)
  }

  async function takeTurn(): Promise<void> {
    if (running >= together) await new Promise<void>((resolve) => { waiting.push(resolve) })
    else running += 1
  }

  function giveTurn(): void {
    const next = waiting.shift()
    if (next) next()
    else running -= 1
  }

  function keep(size: CanvasAssetImageSize, image: CanvasAssetImage): void {
    const store = images[size]
    store.set(image.assetId, image)
    const oldest = store.keys().next()
    if (store.size > kept[size] && !oldest.done) store.delete(oldest.value)
  }

  function load(assetId: string, size: CanvasAssetImageSize): Promise<CanvasAssetImage | null> {
    const known = images[size].get(assetId)
    if (known) return Promise.resolve(known)
    const key = `${size}:${assetId}`
    const started = loading.get(key)
    if (started) return started
    const work = (async () => {
      await takeTurn()
      try {
        const answer = await fetchImage(assetId, size)
        missing.delete(key)
        if (!answer || 'customerMessage' in answer) {
          // 没有问题标记表示还在等；读完了却没拿到图，也要给客户一个重读的出口。
          missing.set(key, { assetId, size, ...answer, problem: answer?.problem ?? 'unreadable' })
          return null
        }
        keep(size, answer)
        return answer
      } catch {
        missing.set(key, { assetId, size, problem: 'unreadable' })
        return null
      } finally {
        loading.delete(key)
        stale.delete(key)
        giveTurn()
        announce()
      }
    })()
    loading.set(key, work)
    return work
  }

  /** 只拿一张去试，取到了再叫别的一起重新取，不会几百张一起问。没取到的排到后面，下回换一张试。 */
  async function look(): Promise<void> {
    lookTimer = undefined
    const waitingFor = [...missing.values()].find(({ problem }) => problem === 'elsewhere')
    if (!waitingFor) return
    if (!await load(waitingFor.assetId, waitingFor.size)) {
      nextLook = Math.min(nextLook * 2, longestLook)
      return
    }
    nextLook = firstLook
    for (const [key, { problem }] of missing) if (problem === 'elsewhere') stale.add(key)
    announce()
  }

  return {
    get(assetId, size) {
      if (assetId === undefined) return undefined
      const image = images[size].get(assetId)
      if (image) {
        // 刚用过的排到最后面，最先丢的才是很久没看的。
        images[size].delete(assetId)
        images[size].set(assetId, image)
        return image
      }
      const key = `${size}:${assetId}`
      const known = missing.get(key)
      if (!known || stale.has(key)) void load(assetId, size)
      // 只有还画在界面上的才接着看；每看完一次界面会再画一遍，又到这里。
      else if (known.problem === 'elsewhere') lookTimer ??= setTimeout(() => void look(), nextLook)
      return undefined
    },
    load,
    retryMissing: () => { for (const key of missing.keys()) stale.add(key) },
    problem: (assetId) => missing.get(`thumbnail:${assetId}`)?.problem,
    message: (assetId, size) => missing.get(`${size}:${assetId}`)?.customerMessage,
    code: (assetId, size) => missing.get(`${size}:${assetId}`)?.code,
    lookAgain() {
      if (lookTimer === undefined) return
      clearTimeout(lookTimer)
      nextLook = firstLook
      void look()
    },
  }
}
