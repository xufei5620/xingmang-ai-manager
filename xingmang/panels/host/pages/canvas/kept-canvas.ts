import { unsavedWorkOf } from '../../unsaved-work'
import type { CanvasController, CanvasViewState } from './canvas-controller'

interface KeptCanvas {
  readonly controller: CanvasController
  /** 画布页正开着。 */
  shown: boolean
  release(): void
}

const kept = new WeakMap<object, KeptCanvas>()

/** 只在内存里的输入和修改不会计入画板的自动保存。套图从最后一轮读回的选图不算新草稿。 */
function hasDraft(state: CanvasViewState): boolean {
  const [productId, styleId] = state.turns.kit.at(-1)?.referenceAssetIds ?? []
  return Boolean(state.prompt.trim() || state.references.length || state.videoPrompt.trim() || state.frames.length
    || state.edit.currentId || state.edit.local.length || state.upscale.assetId
    || (state.kit.productId && state.kit.productId !== productId) || (state.kit.styleId && state.kit.styleId !== styleId))
}

export function hasCanvasDraft(accountScope: object): boolean {
  const controller = canvasOf(accountScope)
  return !!controller && (hasDraft(controller.getState()) || controller.hasPendingImports())
}

/** 上次离开画布时还有要接着做的，手上那一份还在。 */
export function canvasOf(accountScope: object): CanvasController | undefined {
  return kept.get(accountScope)?.controller
}

function keep(accountScope: object, controller: CanvasController): KeptCanvas {
  const forget = unsavedWorkOf(accountScope).add({ count: controller.countUnsaved, save: controller.saveAll, subscribe: controller.subscribe })
  const unsubscribe = controller.subscribe(() => releaseWhenSaved(entry))
  const entry: KeptCanvas = {
    controller,
    shown: true,
    release() {
      unsubscribe()
      forget()
      if (kept.get(accountScope) === entry) kept.delete(accountScope)
    },
  }
  kept.set(accountScope, entry)
  return entry
}

function releaseWhenSaved(entry: KeptCanvas): void {
  // 生成回执或导入的图片还没到时，盘上的画布可能已存好，接图的仍是这一份。
  const { controller } = entry
  if (entry.shown || controller.hasPendingImports() || controller.countUnsaved() > 0) return
  const state = controller.getState()
  if (state.submitting || state.unresolved || hasDraft(state)) return
  // 存好的普通画板照旧放掉。其他子页记住上次停在哪里，光看过一页不会触发换号提醒。
  if (state.section === 'all' || state.section === 'board') entry.release()
}

/** 离页时检查一次；保存、导入或生成稍后才完成时，由订阅再检查。 */
export function showCanvas(accountScope: object, controller: CanvasController): () => void {
  const held = kept.get(accountScope)
  if (held && held.controller !== controller) held.release()
  const entry = held?.controller === controller ? held : keep(accountScope, controller)
  entry.shown = true
  return () => {
    entry.shown = false
    releaseWhenSaved(entry)
  }
}
