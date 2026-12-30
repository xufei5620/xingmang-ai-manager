import { describe, expect, it } from 'vitest'
import { canvasDomain } from './canvas'

const id = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const document = { nodes: [{ id: 'a', kind: 'text', title: '文字', x: 0, y: 0, width: 200, height: 80, text: '你好' }], edges: [] }

type Method = keyof typeof canvasDomain.methods

/** 每个带参数的方法一份合格的，和其中可以不带的字段。 */
const samples: Partial<Record<Method, { readonly input: Record<string, unknown>; readonly optional?: readonly string[] }>> = {
  createProject: { input: { name: '海报', turnsFrom: id }, optional: ['name', 'turnsFrom'] },
  openProject: { input: { projectId: id } },
  saveProject: { input: { projectId: id, baseRevision: 1, document } },
  renameProject: { input: { projectId: id, name: '海报' } },
  duplicateProject: { input: { projectId: id } },
  deleteProject: { input: { projectId: id } },
  restoreProject: { input: { projectId: id } },
  importClassicProject: { input: { classicId: id } },
  listAssets: { input: { cursor: id, limit: 50 }, optional: ['cursor'] },
  getAssetImage: { input: { assetId: id, size: 'thumbnail' } },
  importPictures: { input: { source: 'files', multiple: true } },
  importPictureBytes: { input: { name: '杯子.png', bytes: new Uint8Array([1, 2, 3]) } },
  exportPictures: { input: { assetIds: [id, other] } },
  removeAsset: { input: { assetId: id } },
  restoreAsset: { input: { assetId: id } },
  listTurns: { input: { place: 'board', projectId: id }, optional: ['projectId'] },
  generateImages: {
    input: {
      clientRequestId: id, projectId: other, prompt: '一杯咖啡', modelId: 'gpt-image-2', ratio: '1:1', resolution: '2K', count: 2,
      referenceAssetIds: [other], retryOutputId: other, startNew: true,
    },
    optional: ['projectId', 'ratio', 'resolution', 'retryOutputId', 'startNew'],
  },
  editImage: {
    input: {
      clientRequestId: id, assetId: other, modelId: 'gpt-image-2', resolution: '1K', count: 1,
      recipe: { tool: 'extend', prompt: '', sides: ['left', 'right'] }, retryOutputId: other, startNew: true,
    },
    optional: ['resolution', 'retryOutputId', 'startNew'],
  },
  generateKit: {
    input: { clientRequestId: id, modelId: 'gpt-image-2', resolution: '1K', productAssetId: id, styleAssetId: other, items: ['main', 'detail'], startNew: true },
    optional: ['resolution', 'styleAssetId', 'startNew'],
  },
  generateVideo: {
    input: {
      clientRequestId: id, prompt: '跑鞋慢慢旋转', modelId: 'minimax-h3-base', ratio: '16:9', resolution: '720p', seconds: 10,
      firstFrameAssetId: id, lastFrameAssetId: other, retryOutputId: other, startNew: true,
    },
    optional: ['resolution', 'lastFrameAssetId', 'retryOutputId', 'startNew'],
  },
  stopTurn: { input: { turnId: id, outputId: other, projectId: other }, optional: ['projectId', 'outputId'] },
  checkOutput: { input: { turnId: id, outputId: other, projectId: other }, optional: ['projectId'] },
  cropPicture: { input: { assetId: id, box: { x: 0, y: 0, width: 10, height: 10 } } },
  cutoutPicture: { input: { assetId: id } },
  upscalePicture: { input: { assetId: id, factor: 4 } },
  useTemplate: { input: { templateId: 'xm.tpl.ecom-promo-dual-slot.v1' } },
  saveTemplate: { input: { projectId: id, name: '我的模板' } },
  deleteTemplate: { input: { templateId: id } },
  savePrompt: { input: { title: '海报', text: '一张海报', category: '海报', afterPromptId: id }, optional: ['afterPromptId'] },
  setPromptFavorite: { input: { promptId: 'poster-summer-orange', favorite: true } },
  deletePrompt: { input: { promptId: id } },
  planPictures: { input: { clientRequestId: id, question: '做三张图', referenceAssetIds: [] } },
}

function parse(name: Method, value: unknown): unknown {
  const { input } = canvasDomain.methods[name]
  if (input === 'none') throw new Error(`${name} takes no input`)
  return input(value)
}

describe('canvas domain input', () => {
  it('accepts only bounded searches and known media kinds on the assets list', () => {
    const input = { cursor: id, limit: 60, search: '跑鞋', kind: 'video' }
    expect(parse('listAssets', input)).toEqual(input)
    for (const change of [{ kind: 'sound' }, { search: 1 }, { search: 'a'.repeat(241) }, { search: 'a\0b' }, { limit: 201 }]) {
      expect(() => parse('listAssets', { ...input, ...change })).toThrow()
    }
  })

  it('has a sample for every method that takes input', () => {
    const withInput = Object.entries(canvasDomain.methods).filter(([, { input }]) => input !== 'none').map(([name]) => name)
    expect([...Object.keys(samples), 'getGenerationOptions'].sort()).toEqual(withInput.sort())
  })

  it('only accepts a plain model read or the explicit generation preparation request', () => {
    expect(parse('getGenerationOptions', undefined)).toBeUndefined()
    expect(parse('getGenerationOptions', { prepareForGeneration: true })).toEqual({ prepareForGeneration: true })
    for (const value of [null, [], {}, true, { prepareForGeneration: 1 }, { prepareForGeneration: false },
      { prepareForGeneration: undefined }, { prepareForGeneration: true, group: 'extra' }]) {
      expect(() => parse('getGenerationOptions', value)).toThrow()
    }
  })

  it.each(Object.entries(samples) as [Method, NonNullable<(typeof samples)[Method]>][])('%s accepts the full input and refuses extra or missing fields', (name, { input, optional = [] }) => {
    expect(parse(name, input)).toEqual(input)
    expect(() => parse(name, { ...input, filePath: 'C:/x.png' })).toThrow()
    expect(() => parse(name, undefined)).toThrow()
    expect(() => parse(name, [input])).toThrow()
    for (const key of Object.keys(input)) {
      const { [key]: _left, ...rest } = input
      if (optional.includes(key)) expect(parse(name, rest)).toEqual(rest)
      else expect(() => parse(name, rest), `${name}.${key}`).toThrow()
    }
  })

  it('takes nothing that looks like a path or a stranger number as a picture or a board', () => {
    for (const value of ['../../a', 'C:\\a.png', 'https://x.test/a.png', '', 7, id.toUpperCase().replace(/-/g, '')]) {
      expect(() => parse('getAssetImage', { assetId: value, size: 'preview' })).toThrow()
      expect(() => parse('openProject', { projectId: value })).toThrow()
    }
    expect(() => parse('useTemplate', { templateId: '../x' })).toThrow()
  })

  it('allows only an explicit charge lookup on a picture check', () => {
    const target = { turnId: id, outputId: other }
    expect(parse('checkOutput', target)).toEqual(target)
    expect(parse('checkOutput', { ...target, checkCharge: true })).toEqual({ ...target, checkCharge: true })
    for (const checkCharge of [false, 1, 'true', null, {}]) {
      expect(() => parse('checkOutput', { ...target, checkCharge })).toThrow()
    }
    expect(() => parse('stopTurn', { ...target, checkCharge: true })).toThrow()
  })

  it('keeps whole-turn stops but never treats an invalid target as a whole-turn stop', () => {
    expect(parse('stopTurn', { turnId: id })).toEqual({ turnId: id })
    for (const outputId of ['', null, 7, '../other']) expect(() => parse('stopTurn', { turnId: id, outputId })).toThrow()
  })

  it('only accepts an own prompt id as the neighbour for undo', () => {
    for (const afterPromptId of ['poster-summer-orange', '', 0, null, {}]) {
      expect(() => parse('savePrompt', { ...samples.savePrompt!.input, afterPromptId })).toThrow()
    }
  })

  it('does not call an empty picture too large', () => {
    expect(() => parse('importPictureBytes', { name: 'a.png', bytes: new Uint8Array() })).toThrow('图片是空文件，没有内容')
    expect(() => parse('importPictureBytes', { name: 'a.png', bytes: 'x' })).toThrow('图片无法读取')
  })

  it('refuses a board with an unknown field, a loose end or too many nodes', () => {
    const save = (changed: unknown) => () => parse('saveProject', { projectId: id, baseRevision: 1, document: changed })
    expect(save({ ...document, script: 'x' })).toThrow()
    expect(save({ nodes: [{ ...document.nodes[0], url: 'https://x.test' }], edges: [] })).toThrow()
    expect(save({ ...document, edges: [{ id: 'e', from: 'a', to: 'nobody' }] })).toThrow()
    expect(save({ nodes: Array.from({ length: 501 }, (_, index) => ({ ...document.nodes[0], id: `n${index}` })), edges: [] })).toThrow()
  })

  it('bounds the paid requests', () => {
    const base = samples.generateImages!.input
    for (const change of [{ count: 0 }, { count: 5 }, { count: 1.5 }, { prompt: '  ' }, { prompt: 'x'.repeat(8_001) }, { startNew: false },
      { referenceAssetIds: [id, id] }, { referenceAssetIds: Array.from({ length: 5 }, (_, index) => id.replace(/1$/, String(index))) },
      { ratio: '1/1' }, { resolution: '8K' }, { modelId: '../x' }]) {
      expect(() => parse('generateImages', { ...base, ...change }), JSON.stringify(change).slice(0, 80)).toThrow()
    }
  })

  it('takes one clip at a time, with a last frame only after a first one', () => {
    const { firstFrameAssetId: _first, lastFrameAssetId: _last, ...text } = samples.generateVideo!.input
    expect(parse('generateVideo', text)).toEqual(text)
    for (const change of [{ seconds: 1 }, { seconds: 7 }, { seconds: '5' }, { ratio: '4:3' }, { resolution: '1K' }, { resolution: '1080p' }, { prompt: ' ' },
      { count: 2 }, { lastFrameAssetId: other }, { firstFrameAssetId: 'C:/a.png' }, { startNew: false }]) {
      expect(() => parse('generateVideo', { ...text, ...change }), JSON.stringify(change)).toThrow()
    }
  })

  it('reads each way of editing with its own fields only', () => {
    const base = samples.editImage!.input
    const edit = (recipe: unknown) => () => parse('editImage', { ...base, recipe })
    const strokes = [{ tool: 'brush', width: 0.1, points: [[0.1, 0.2], [0.3, 0.4]] }]
    for (const recipe of [
      { tool: 'mask', prompt: '换成蓝色', strokes }, { tool: 'background', prompt: '', backgroundAssetId: id }, { tool: 'background', prompt: '海边' },
      { tool: 'angle', horizontal: 45, vertical: -30 },
    ]) expect(edit(recipe)()).toMatchObject({ recipe })
    for (const recipe of [
      { tool: 'mask', prompt: '', strokes }, { tool: 'mask', prompt: 'x', strokes: [{ ...strokes[0], points: [[Number.NaN, 0]] }] },
      { tool: 'mask', prompt: 'x', strokes, sides: ['left'] }, { tool: 'extend', prompt: '', sides: [] }, { tool: 'extend', prompt: '', sides: ['left', 'left'] },
      { tool: 'angle', horizontal: 200, vertical: 0 }, { tool: 'cutout' }, { tool: 'toString' },
    ]) expect(edit(recipe), JSON.stringify(recipe)).toThrow()
  })

  it('never writes the description of a picture to the log', () => {
    for (const name of ['generateImages', 'editImage', 'generateVideo', 'planPictures', 'savePrompt'] as const) expect(canvasDomain.methods[name].log).toBe('secret')
  })
})
