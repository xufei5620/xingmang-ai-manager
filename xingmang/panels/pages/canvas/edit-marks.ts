import type { CropBox, ExtendSide, MaskStroke } from './types'

/** 客户在图上画的、框的，都只对那一张图算数。 */
export interface EditMarks {
  readonly imageId: string | undefined
  readonly strokes: ReadonlyArray<MaskStroke>
  readonly sides: ReadonlyArray<ExtendSide>
  /** 按原图的像素记，窗口变大变小时框还圈着同一块。没拖过就没有。 */
  readonly crop?: CropBox
}

/** 换了图就从空的开始：照着上一张画的选区留到这一张上，会改错地方，还白扣一次费。 */
export function marksFor(marks: EditMarks, imageId: string | undefined): EditMarks {
  return marks.imageId === imageId ? marks : { imageId, strokes: [], sides: [] }
}

/** 点了「已清除选区」的「撤销」。中途换过图，或者又画了新的，就不拿旧的盖上去。 */
export function restoreStrokes(marks: EditMarks, { imageId, strokes }: EditMarks): EditMarks {
  return marks.imageId === imageId && marks.strokes.length === 0 ? { ...marks, strokes } : marks
}
