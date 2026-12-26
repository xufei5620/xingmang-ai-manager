import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { readTemplateCatalog } from '../cloud-config/canvas-templates'
import { isCanvasBoardDocument } from './canvas-document'
import { buildTemplateBoard, createOfficialTemplates, fillTemplateText } from './canvas-templates'

const { payload } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../bundled-catalog/canvas-templates.json'), 'utf8')) as { payload: unknown }
const catalog = readTemplateCatalog(payload, { site: 'xm', appVersion: '1.0.0' })!

describe('official canvas templates', () => {
  it('lays a template out as an ordinary board with the product picture connected first', () => {
    const board = buildTemplateBoard(catalog.templates[0])
    expect(isCanvasBoardDocument(board)).toBe(true)
    expect(board.nodes.map(({ id, kind, state }) => [id, kind, state])).toEqual([
      ['n_product', 'image', undefined], ['n_style', 'image', undefined], ['n_gen', 'image', 'planned'], ['n_gen-prompt', 'text', undefined],
    ])
    expect(board.nodes[2]).toMatchObject({ width: 240, height: 320 })
    expect(board.nodes[3].text).toContain('商品的外形、颜色和文字保持不变')
    expect(board.edges.map(({ from, to }) => [from, to])).toEqual([['n_gen-prompt', 'n_gen'], ['n_product', 'n_gen'], ['n_style', 'n_gen']])
  })

  it('fills in defaults, uses the label of a choice and leaves the rest empty', () => {
    expect(fillTemplateText('{{slot.a}}，{{slot.b}}{{slot.c}}', [
      { id: 'a', type: 'select', label: '色调', required: false, default: 'warm', options: [{ value: 'warm', label: '暖色' }, { value: 'cold', label: '冷色' }] },
      { id: 'b', type: 'text', label: '描述', required: true, maxLength: 10 },
      { id: 'c', type: 'ratio', label: '比例', required: false, default: '3:4', allowedRatios: ['3:4'] },
    ])).toBe('暖色，3:4')
  })

  it('lists and opens by number and answers null for an unknown one', async () => {
    const templates = createOfficialTemplates(async () => catalog)
    const [first] = await templates.list('xm')
    expect((await templates.open('xm', first.templateId))?.title).toBe(first.title)
    expect(await templates.open('xm', 'xm.tpl.none')).toBeNull()
  })
})
