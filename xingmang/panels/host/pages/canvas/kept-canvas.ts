import { unsavedWorkOf } from '../../unsaved-work'
import type { CanvasController } from './canvas-controller'

interface KeptCanvas {
  readonly controller: CanvasController
  /** 画布页正开着。 */
  shown: boolean
  release(): void
}

const kept = new WeakMap<object, KeptCanvas>()

/** 上次离开画布时还有没存上的，手上那一份还在。 */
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
  if (!entry.shown && !controller.getState().submitting && !controller.hasPendingImports() && controller.countUnsaved() === 0) entry.release()
}

/** 画布页开着的时候叫。交回的那一下是离开：都存上了就放掉，下次从头读；还有没存上的留着，回来接着画。 */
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
