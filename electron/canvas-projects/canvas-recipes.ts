import type { ImageResolution } from '../ai-chat-protocol'
import type { CanvasEditRecipe, CanvasGenerationTask, CanvasKitItemId } from '../ui-bridge/core/canvas-contract'
import { CanvasFailure } from './canvas-failure'
import type { CanvasPicture } from './canvas-library'
import { resolveCanvasSize, resolveMatchingSize, type CanvasImageModel } from './canvas-models'
import type { CanvasPictureRequest } from './canvas-picture-sender'
import { assertWorkingSize, encodeMaskPng, encodePng, extendPixels, planExtension, rasterizeMask, type CanvasPixels } from './canvas-pixels'

/** 发一张图要的东西，除了账号和分组。 */
export type PicturePlan = Pick<CanvasPictureRequest, 'prompt' | 'size' | 'resolution' | 'sources' | 'mask'>

export interface CanvasPictureDecoder {
  /** 解成一个个像素；解不开回 null。 */
  decode(bytes: Buffer): CanvasPixels | null
}

/** 局部重绘要蒙版，扩图有蒙版更好但不是非要，别的都不要。 */
export function requiredTask(recipe: CanvasEditRecipe): CanvasGenerationTask {
  return recipe.tool === 'mask' ? 'mask' : 'edit'
}

function describeAngle(horizontal: number, vertical: number): string {
  const parts = [
    horizontal === 0 ? '' : `镜头绕主体${horizontal > 0 ? '向右' : '向左'}转 ${Math.abs(horizontal)} 度`,
    vertical === 0 ? '' : vertical > 0 ? `从上往下俯视 ${vertical} 度` : `从下往上仰视 ${-vertical} 度`,
  ].filter(Boolean)
  return parts.join('，')
}

const keepSubject = '主体的外形、颜色、文字和细节保持不变'

/** 界面上那一轮显示的字：客户没写描述的几种，写做了什么。 */
export function describeRecipe(recipe: CanvasEditRecipe): string {
  switch (recipe.tool) {
    case 'mask': return recipe.prompt
    case 'background': return recipe.prompt || '换背景'
    case 'extend': return recipe.prompt || (recipe.sides.length > 1 ? '向两边扩图' : recipe.sides[0] === 'left' ? '向左扩图' : '向右扩图')
    case 'angle': return `换角度：${describeAngle(recipe.horizontal, recipe.vertical)}`
  }
}

function sizeFor(model: CanvasImageModel, width: number, height: number, resolution: string | undefined): string | undefined {
  return model.automaticRatio ? undefined : resolveMatchingSize(model, width, height, resolution)
}

/** 涂的位置、扩出来的位置都在这里先算好；算不成就不登记，什么都不会发出去。 */
export async function buildEditPlan(
  recipe: CanvasEditRecipe, source: CanvasPicture, background: CanvasPicture | null, model: CanvasImageModel,
  resolution: ImageResolution | undefined, decoder: CanvasPictureDecoder,
): Promise<PicturePlan> {
  const { width, height } = source
  const base = { sources: [source.bytes], size: sizeFor(model, width, height, resolution), resolution }
  switch (recipe.tool) {
    case 'mask': {
      const selected = await rasterizeMask(recipe.strokes, width, height)
      if (!selected.includes(1)) throw new CanvasFailure('PICTURE_UNSUPPORTED', '请先圈出要修改的地方。')
      return { ...base, prompt: recipe.prompt, mask: { width, height, png: await encodeMaskPng(selected, width, height) } }
    }
    case 'background': {
      const wanted = recipe.prompt ? `：${recipe.prompt}` : ''
      if (!background && !recipe.prompt) throw new CanvasFailure('PICTURE_UNSUPPORTED', '请写一句想要的背景，或者选一张背景图。')
      return background
        ? { ...base, sources: [source.bytes, background.bytes], prompt: `把第一张图里的主体放到第二张图的场景里${wanted}。${keepSubject}，光线和影子跟新的场景协调。` }
        : { ...base, prompt: `只更换这张图的背景${wanted}。${keepSubject}，光线和影子跟新的背景协调。` }
    }
    case 'angle': {
      if (recipe.horizontal === 0 && recipe.vertical === 0) throw new CanvasFailure('PICTURE_UNSUPPORTED', '请先拖动选一个角度。')
      return { ...base, prompt: `换一个拍摄角度重新画这张图：${describeAngle(recipe.horizontal, recipe.vertical)}。${keepSubject}，背景和光线跟原图一致。` }
    }
    case 'extend': {
      const plan = planExtension(width, height, recipe.sides)
      if (!plan) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这张图已经很宽了，不能再往两边扩。')
      // 又细又长的图自己不大，扩到模型收的比例可能大上万倍。
      assertWorkingSize(plan.width, plan.height, '扩出来的图会太大，请换一张小一点的。')
      const pixels = decoder.decode(source.bytes)
      if (!pixels) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这张图片的格式暂时不能扩图，请换成 PNG 或 JPG。')
      const extended = extendPixels(pixels, plan)
      const where = recipe.sides.length > 1 ? '左右两边' : recipe.sides[0] === 'left' ? '左边' : '右边'
      const wanted = recipe.prompt ? `，${recipe.prompt}` : ''
      return {
        prompt: `把这张图向${where}自然延伸，补出原来画面以外的部分${wanted}。原来的画面保持不变，接缝看不出来。`,
        sources: [await encodePng(extended.pixels)], resolution,
        size: model.automaticRatio ? undefined : resolveCanvasSize(plan.ratio) ?? undefined,
        ...(model.tasks.includes('mask')
          ? { mask: { width: plan.width, height: plan.height, png: await encodeMaskPng(extended.added, plan.width, plan.height) } } : {}),
      }
    }
  }
}

const kit: Readonly<Record<CanvasKitItemId, { readonly ratio: string; readonly prompt: string }>> = {
  main: { ratio: '1:1', prompt: '商品主图：商品居中、占画面大半，背景干净，光线均匀，画面里不要文字' },
  poster: { ratio: '3:4', prompt: '商品海报：竖版构图，有氛围的场景，上方留出放标题的空白，画面里不要文字' },
  banner: { ratio: '16:9', prompt: '横幅图：横版构图，商品放在一侧，另一侧留出放文字的空白，画面里不要文字' },
  detail: { ratio: '9:16', prompt: '细节图：竖版构图，近距离拍出材质和做工，画面里不要文字' },
}

export function buildKitPlan(
  item: CanvasKitItemId, product: CanvasPicture, style: CanvasPicture | null, model: CanvasImageModel, resolution: ImageResolution | undefined,
): PicturePlan {
  const { ratio, prompt } = kit[item]
  const subject = style ? '第一张图是商品，第二张图只参考它的风格、配色和构图。' : '图里是商品。'
  return {
    prompt: `${subject}用这件商品做一张${prompt}。商品的外形、颜色、标签和文字必须跟原图一致。`,
    sources: style ? [product.bytes, style.bytes] : [product.bytes], resolution,
    size: model.automaticRatio ? undefined : resolveCanvasSize(ratio) ?? undefined,
  }
}
