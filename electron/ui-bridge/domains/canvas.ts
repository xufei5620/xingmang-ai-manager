import { maximumPictureBytes } from '../../canvas-projects/canvas-library'
import { isCanvasBoardDocument, isCanvasProjectName } from '../../canvas-projects/canvas-document'
import { officialPromptId } from '../../canvas-projects/canvas-prompts'
import { canvasVideoRatios, canvasVideoResolutions, canvasVideoSeconds } from '../../canvas-projects/canvas-video-models'
import { canvasKitItems, canvasPlaces, maximumPromptLength } from '../../canvas-projects/canvas-turns'
import { isRecoveryUuid } from '../../recovery-inbox-v1'
import type {
  CanvasBoardDocument, CanvasCropBox, CanvasDomainService, CanvasEditRecipe, CanvasMaskStroke,
} from '../core/canvas-contract'
import {
  fail, requireBoolean, requireDisplayLabel, requireLiteralTrue, requireModelId, requireNonEmptyString, requirePlainObject, requireSafeIntInRange,
} from '../validators'
import { defineUiDomain } from './define'

const maximumStrokes = 400
const maximumPoints = 40_000

function requireUuid(value: unknown, label: string): string {
  return isRecoveryUuid(value) ? value : fail(`${label}格式无效`)
}

function optionalUuid(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireUuid(value, label)
}

function requireUuids(value: unknown, label: string, minimum: number, maximum: number): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) fail(`${label}数量不对`)
  const ids = value.map((item) => requireUuid(item, label))
  if (new Set(ids).size !== ids.length) fail(`${label}重复了`)
  return ids
}

function requireOneOf<T extends string | number>(value: unknown, allowed: readonly T[], label: string): T {
  return allowed.find((item) => item === value) ?? fail(`${label}格式错误`)
}

function requireNumber(value: unknown, minimum: number, maximum: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) fail(`${label}格式错误`)
  return value
}

/** 可以留空的一句描述。 */
function readPrompt(value: unknown): string {
  if (typeof value !== 'string' || value.length > maximumPromptLength || value.includes('\0')) fail('描述格式错误')
  return value.trim()
}

function requireName(value: unknown, label: string): string {
  const name = typeof value === 'string' ? value.trim() : value
  return isCanvasProjectName(name) ? name : fail(`${label}要在 60 个字以内`)
}

function readProject(value: unknown): { readonly projectId: string } {
  return { projectId: requireUuid(requirePlainObject(value, ['projectId'], '画布').projectId, '画布') }
}

function readAsset(value: unknown): { readonly assetId: string } {
  return { assetId: requireUuid(requirePlainObject(value, ['assetId'], '图片').assetId, '图片') }
}

function readTemplateId(value: unknown): { readonly templateId: string } {
  const { templateId } = requirePlainObject(value, ['templateId'], '模板')
  if (typeof templateId !== 'string' || !/^[a-z0-9._-]{4,80}$/.test(templateId)) fail('模板格式无效')
  return { templateId }
}

/** 收藏的只会是现成的那些，编号是我们起的；自己存的是一串随机编号，只能删。 */
function requireOfficialPrompt(value: unknown): string {
  return typeof value === 'string' && officialPromptId.test(value) ? value : fail('提示词格式无效')
}

function requireDocument(value: unknown): CanvasBoardDocument {
  return isCanvasBoardDocument(value) ? value : fail('画布内容格式错误')
}

/** 只有带了才写上，免得多出一个值是 undefined 的字段。 */
function present<K extends string, T>(key: K, value: T | undefined): { readonly [P in K]?: T } {
  return value === undefined ? {} : { [key]: value } as { readonly [P in K]?: T }
}

function readChoice(input: Record<string, unknown>) {
  return {
    modelId: requireModelId(input.modelId),
    ...present('resolution', input.resolution === undefined ? undefined : requireOneOf(input.resolution, ['1K', '2K', '4K'], '清晰度')),
  }
}

function readRetry(input: Record<string, unknown>) {
  return {
    ...present('retryOutputId', optionalUuid(input.retryOutputId, '要重做的那一次')),
    ...present('startNew', requireLiteralTrue(input.startNew, '重新生成')),
  }
}

function readStrokes(value: unknown): CanvasMaskStroke[] {
  if (!Array.isArray(value) || value.length > maximumStrokes) fail('圈出的地方太多了')
  let total = 0
  return value.map((item) => {
    const stroke = requirePlainObject(item, ['tool', 'points', 'width'], '圈出的地方')
    const { points } = stroke
    if (!Array.isArray(points) || (total += points.length) > maximumPoints) fail('圈出的地方太多了')
    return {
      tool: requireOneOf(stroke.tool, ['lasso', 'brush', 'eraser'], '圈选工具'),
      width: requireNumber(stroke.width, 0, 1, '笔的粗细'),
      points: points.map((point): readonly [number, number] => {
        if (!Array.isArray(point) || point.length !== 2) fail('圈出的地方格式错误')
        return [requireNumber(point[0], -1, 2, '圈出的地方'), requireNumber(point[1], -1, 2, '圈出的地方')]
      }),
    }
  })
}

function readRecipe(value: unknown): CanvasEditRecipe {
  const { tool } = requirePlainObject(value, ['tool', 'prompt', 'strokes', 'backgroundAssetId', 'sides', 'horizontal', 'vertical'], '改图')
  switch (tool) {
    case 'mask': {
      const recipe = requirePlainObject(value, ['tool', 'prompt', 'strokes'], '改图')
      return { tool, prompt: requireNonEmptyString(recipe.prompt, '描述', maximumPromptLength), strokes: readStrokes(recipe.strokes) }
    }
    case 'background': {
      const recipe = requirePlainObject(value, ['tool', 'prompt', 'backgroundAssetId'], '改图')
      return { tool, prompt: readPrompt(recipe.prompt), ...present('backgroundAssetId', optionalUuid(recipe.backgroundAssetId, '背景图')) }
    }
    case 'extend': {
      const recipe = requirePlainObject(value, ['tool', 'prompt', 'sides'], '改图')
      const { sides } = recipe
      if (!Array.isArray(sides) || !sides.length || sides.length > 2 || new Set(sides).size !== sides.length) fail('扩图方向格式错误')
      return { tool, prompt: readPrompt(recipe.prompt), sides: sides.map((side) => requireOneOf(side, ['left', 'right'], '扩图方向')) }
    }
    case 'angle': {
      const recipe = requirePlainObject(value, ['tool', 'horizontal', 'vertical'], '改图')
      return { tool, horizontal: Math.round(requireNumber(recipe.horizontal, -180, 180, '角度')), vertical: Math.round(requireNumber(recipe.vertical, -90, 90, '角度')) }
    }
    default: return fail('改图方式格式错误')
  }
}

function readCrop(value: unknown): CanvasCropBox {
  const box = requirePlainObject(value, ['x', 'y', 'width', 'height'], '裁剪')
  const limit = 100_000
  return {
    x: requireNumber(box.x, -limit, limit, '裁剪'), y: requireNumber(box.y, -limit, limit, '裁剪'),
    width: requireNumber(box.width, 0, limit, '裁剪'), height: requireNumber(box.height, 0, limit, '裁剪'),
  }
}

export const canvasDomain = defineUiDomain<CanvasDomainService>()({
  id: 'canvas',
  events: 'account',
  methods: {
    getOverview: { log: 'quiet-success', input: 'none' },

    listProjects: { log: 'quiet-success', input: 'none' },
    createProject: {
      log: 'normal',
      input(value) {
        const { name, turnsFrom } = requirePlainObject(value, ['name', 'turnsFrom'], '画布')
        return { ...present('name', name === undefined ? undefined : requireName(name, '画布名字')), ...present('turnsFrom', optionalUuid(turnsFrom, '原来的画布')) }
      },
    },
    openProject: { log: 'normal', input: readProject },
    // 隔一会儿就存一次，成了不记。
    saveProject: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'baseRevision', 'document'], '画布')
        return {
          projectId: requireUuid(input.projectId, '画布'), baseRevision: requireSafeIntInRange(input.baseRevision, '画布', 1, Number.MAX_SAFE_INTEGER),
          document: requireDocument(input.document),
        }
      },
    },
    renameProject: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'name'], '画布')
        return { projectId: requireUuid(input.projectId, '画布'), name: requireName(input.name, '画布名字') }
      },
    },
    duplicateProject: { log: 'normal', input: readProject },
    deleteProject: { log: 'normal', input: readProject },
    restoreProject: { log: 'normal', input: readProject },

    listClassicProjects: { log: 'normal', input: 'none' },
    importClassicProject: {
      log: 'normal',
      input(value) {
        const { classicId } = requirePlainObject(value, ['classicId'], '旧画布')
        if (typeof classicId !== 'string' || !/^[a-f0-9-]{36}$/.test(classicId)) fail('旧画布格式无效')
        return { classicId }
      },
    },

    listAssets: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['cursor', 'limit', 'search', 'kind'], '素材')
        return {
          ...present('cursor', optionalUuid(input.cursor, '素材')),
          limit: requireSafeIntInRange(input.limit, '素材数量', 1, 200),
          ...present('search', input.search === undefined ? undefined : requireNonEmptyString(input.search, '搜索内容', 240)),
          ...present('kind', input.kind === undefined ? undefined : requireOneOf(input.kind, ['image', 'video'] as const, '素材类型')),
        }
      },
    },
    getAssetImage: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['assetId', 'size'], '图片')
        return { assetId: requireUuid(input.assetId, '图片'), size: requireOneOf(input.size, ['thumbnail', 'preview'], '图片大小') }
      },
    },
    importPictures: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['source', 'multiple'], '图片')
        return { source: requireOneOf(input.source, ['files', 'clipboard'], '图片来源'), multiple: requireBoolean(input.multiple, '图片数量') }
      },
    },
    importPictureBytes: {
      log: 'normal',
      input(value) {
        const { name, bytes } = requirePlainObject(value, ['name', 'bytes'], '图片')
        if (!(bytes instanceof Uint8Array)) fail('图片无法读取，请更换图片')
        if (bytes.byteLength === 0) fail('图片是空文件，没有内容')
        if (bytes.byteLength > maximumPictureBytes) fail('图片太大了，请换一张 64 MB 以内的')
        return { name: requireDisplayLabel(name, '图片名字', 255), bytes }
      },
    },
    exportPictures: {
      log: 'normal',
      input: (value) => ({ assetIds: requireUuids(requirePlainObject(value, ['assetIds'], '图片').assetIds, '图片', 1, 100) }),
    },
    removeAsset: { log: 'normal', input: readAsset },
    restoreAsset: { log: 'normal', input: readAsset },

    getGenerationOptions: {
      log: 'quiet-success',
      input(value) {
        if (value === undefined) return undefined
        const { prepareForGeneration } = requirePlainObject(value, ['prepareForGeneration'], '准备模型')
        if (prepareForGeneration !== true) fail('请先确认准备模型')
        return { prepareForGeneration }
      },
    },
    listTurns: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['place', 'projectId'], '生成记录')
        return { place: requireOneOf(input.place, canvasPlaces, '生成记录'), ...present('projectId', optionalUuid(input.projectId, '画布')) }
      },
    },
    // 下面几个带着客户写的描述，成了不记，失败只记错误码。
    generateImages: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, [
          'clientRequestId', 'projectId', 'prompt', 'modelId', 'ratio', 'resolution', 'count', 'referenceAssetIds', 'retryOutputId', 'startNew',
        ], '生成图片')
        const { ratio } = input
        if (ratio !== undefined && (typeof ratio !== 'string' || !/^\d{1,2}:\d{1,2}$/.test(ratio))) fail('画面比例格式错误')
        return {
          clientRequestId: requireUuid(input.clientRequestId, '生成编号'), ...present('projectId', optionalUuid(input.projectId, '画布')),
          prompt: requireNonEmptyString(input.prompt, '描述', maximumPromptLength), ...readChoice(input), ...present('ratio', ratio),
          count: requireSafeIntInRange(input.count, '生成张数', 1, 4), referenceAssetIds: requireUuids(input.referenceAssetIds, '参考图', 0, 4), ...readRetry(input),
        }
      },
    },
    editImage: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, [
          'clientRequestId', 'assetId', 'modelId', 'resolution', 'count', 'recipe', 'retryOutputId', 'startNew',
        ], '改图')
        return {
          clientRequestId: requireUuid(input.clientRequestId, '生成编号'), assetId: requireUuid(input.assetId, '图片'), ...readChoice(input),
          count: requireSafeIntInRange(input.count, '生成张数', 1, 4), recipe: readRecipe(input.recipe), ...readRetry(input),
        }
      },
    },
    generateKit: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, [
          'clientRequestId', 'modelId', 'resolution', 'productAssetId', 'styleAssetId', 'items', 'startNew',
        ], '商品套图')
        const { items } = input
        if (!Array.isArray(items) || !items.length || new Set(items).size !== items.length) fail('请至少选一种图')
        return {
          clientRequestId: requireUuid(input.clientRequestId, '生成编号'), ...readChoice(input), productAssetId: requireUuid(input.productAssetId, '商品图'),
          ...present('styleAssetId', optionalUuid(input.styleAssetId, '风格图')), items: items.map((item) => requireOneOf(item, canvasKitItems, '套图')),
          ...present('startNew', requireLiteralTrue(input.startNew, '重新生成')),
        }
      },
    },
    generateVideo: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, [
          'clientRequestId', 'prompt', 'modelId', 'ratio', 'resolution', 'seconds', 'firstFrameAssetId', 'lastFrameAssetId', 'retryOutputId', 'startNew',
        ], '生成视频')
        const firstFrameAssetId = optionalUuid(input.firstFrameAssetId, '首帧')
        const lastFrameAssetId = optionalUuid(input.lastFrameAssetId, '尾帧')
        if (lastFrameAssetId && !firstFrameAssetId) fail('要先选首帧，才能选尾帧')
        return {
          clientRequestId: requireUuid(input.clientRequestId, '生成编号'), prompt: requireNonEmptyString(input.prompt, '描述', maximumPromptLength),
          modelId: requireModelId(input.modelId), ratio: requireOneOf(input.ratio, canvasVideoRatios, '画面比例'),
          ...present('resolution', input.resolution === undefined ? undefined : requireOneOf(input.resolution, canvasVideoResolutions, '清晰度')),
          seconds: requireOneOf(input.seconds, canvasVideoSeconds, '视频时长'), ...present('firstFrameAssetId', firstFrameAssetId),
          ...present('lastFrameAssetId', lastFrameAssetId), ...readRetry(input),
        }
      },
    },
    stopTurn: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['turnId', 'projectId', 'outputId'], '生成')
        return {
          turnId: requireUuid(input.turnId, '生成'), ...present('projectId', optionalUuid(input.projectId, '画布')),
          ...present('outputId', optionalUuid(input.outputId, '要取消的那一次')),
        }
      },
    },
    checkOutput: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['turnId', 'outputId', 'projectId', 'checkCharge'], '生成')
        return {
          turnId: requireUuid(input.turnId, '生成'), outputId: requireUuid(input.outputId, '要核对的那一次'),
          ...present('projectId', optionalUuid(input.projectId, '画布')),
          ...present('checkCharge', requireLiteralTrue(input.checkCharge, '核对扣费')),
        }
      },
    },

    cropPicture: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['assetId', 'box'], '裁剪')
        return { assetId: requireUuid(input.assetId, '图片'), box: readCrop(input.box) }
      },
    },
    cutoutPicture: { log: 'normal', input: readAsset },
    upscalePicture: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['assetId', 'factor'], '放大')
        return { assetId: requireUuid(input.assetId, '图片'), factor: requireOneOf(input.factor, [2, 4], '放大倍数') }
      },
    },

    listTemplates: { log: 'quiet-success', input: 'none' },
    useTemplate: { log: 'normal', input: readTemplateId },
    saveTemplate: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'name'], '模板')
        return { projectId: requireUuid(input.projectId, '画布'), name: requireName(input.name, '模板名字') }
      },
    },
    deleteTemplate: { log: 'normal', input: readTemplateId },

    listPrompts: { log: 'quiet-success', input: 'none' },
    savePrompt: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['title', 'text', 'category', 'afterPromptId'], '提示词')
        return {
          title: requireDisplayLabel(input.title, '提示词名字', 60), text: requireNonEmptyString(input.text, '提示词', maximumPromptLength),
          category: requireDisplayLabel(input.category, '提示词分类', 20),
          ...present('afterPromptId', optionalUuid(input.afterPromptId, '上一条提示词')),
        }
      },
    },
    setPromptFavorite: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['promptId', 'favorite'], '提示词')
        return { promptId: requireOfficialPrompt(input.promptId), favorite: requireBoolean(input.favorite, '收藏') }
      },
    },
    deletePrompt: { log: 'normal', input: (value) => ({ promptId: requireUuid(requirePlainObject(value, ['promptId'], '提示词').promptId, '提示词') }) },
    planPictures: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'question', 'referenceAssetIds'], '创作助手')
        return {
          clientRequestId: requireUuid(input.clientRequestId, '生成编号'), question: requireNonEmptyString(input.question, '描述', maximumPromptLength),
          referenceAssetIds: requireUuids(input.referenceAssetIds, '参考图', 0, 4),
        }
      },
    },
  },
})
