import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { parseProductBook, roles, type Product, type Role } from '../../../../electron/product-project'
import { addResult, changeFacts, changeShot, createProduct, delivery, editChoices, generateInput, lastVersion, nextProduct, review, type Measurements } from './model'

const original = 'p'.repeat(43)
const sizes: Measurements = { [original]: { width: 2000, height: 2000 } }
function fixture(): Product {
  let item = changeFacts(createProduct(), { name: 'M-101', facts: '灰白瓷', keep: '把手', avoid: '刻度', reference: original, style: '柔光' })
  for (const role of roles) {
    item = { ...item, role }
    const id = role[0].repeat(43)
    sizes[id] = { width: 1200, height: role === 'detail' ? 1500 : 1200 }
    item = addResult(item, id)
    item = review(item, { checks: 7, status: 'passed' })
  }
  return item
}
function request(item: Product) {
  return generateInput(item, { group: '生图分组', model: 'gpt-image-2' }, crypto.randomUUID())
}
describe('product shoot', () => {
  it('only selects ready reference-capable models, using the billing group picked for images', () => {
    const groups = [{ name: '标准' }, { name: '生图分组', image: true }]
    const ready = { phase: 'ready' as const, models: ['gpt-image-2', 'gpt-4o', 'unknown-model'] }
    expect(editChoices(groups, { 标准: ready, 生图分组: ready })).toEqual([{ model: 'gpt-image-2', group: '生图分组' }])
    expect(editChoices(groups, { 标准: { ...ready, phase: 'loading' }, 生图分组: { ...ready, phase: 'error' } })).toEqual([])
    expect(() => generateInput(fixture(), { group: '标准', model: 'gpt-4o' }, crypto.randomUUID())).toThrow()
  })
  it('uses one owned reference and the chosen role, facts, brief and returned reason on a manual edit', () => {
    let item = changeShot(fixture(), { brief: '窗边平视' })
    item = review(item, { status: 'returned', reason: '把手方向错了' })
    const input = request(item)
    expect(input.sourceAssetIds).toEqual([original])
    for (const text of ['M-101', '灰白瓷', '把手', '刻度', '柔光', '使用场景', '窗边平视', '把手方向错了']) expect(input.prompt).toContain(text)
    const next = addResult(item, 'r'.repeat(43))
    expect(next.shots.scene.versions[0].reason).toBe('把手方向错了')
    expect(lastVersion(next)?.status).toBe('pending')
    expect(delivery(next, sizes)).toBeNull()
    expect(request({ ...item, role: 'main' }).prompt).not.toContain('把手方向错了')
    expect(request(changeFacts(item, { name: 'M-102' })).prompt).not.toContain('把手方向错了')
    expect(() => request(changeFacts(item, { reference: '' }))).toThrow()
  })
  it('requires all checks and all live files, and reports nonuniform ratios without blocking delivery', () => {
    const item = fixture()
    const list = delivery(item, sizes)
    expect(list?.text).toContain('1200 × 1500')
    expect(list?.text).toContain('4:5')
    expect(list?.text).toContain('AI')
    expect(list?.mixed).toBe(true)
    for (const key of Object.keys(sizes)) expect(delivery(item, { ...sizes, [key]: null })).toBeNull()
    for (const checks of [0, 3, 5, 6]) expect(() => review(item, { status: 'passed', checks })).toThrow()
    const changed = changeFacts(item, { facts: '米白瓷' })
    expect(delivery(changed, sizes)).toBeNull()
    let checked = changed
    for (const role of roles) checked = review({ ...checked, role }, { status: 'passed', checks: 7 })
    expect(delivery(checked, sizes)).toBeTruthy()
    for (const patch of [{ reference: 'z'.repeat(43) }, { name: 'M-102' }]) {
      expect(() => review(changeFacts(item, patch), { status: 'passed', checks: 7 })).toThrow()
    }
  })
  it('reuses structured preferences only, leaving every product-specific field, file and review behind', () => {
    const base = changeShot({ ...fixture(), size: '1536x1024', checkEdges: true }, { brief: '专用道具', frame: 2 })
    const next = nextProduct(base)
    expect(next.id).not.toBe(base.id)
    expect(next.size).toBe(base.size)
    expect(next.checkEdges).toBe(true)
    expect(next.shots.scene.frame).toBe(2)
    expect(next.shots.scene.brief).not.toContain('专用道具')
    expect(nextProduct(base, '柔和光线').style).toBe('柔和光线')
    for (const key of ['name', 'facts', 'keep', 'avoid', 'reference', 'style'] as const) expect(next[key]).toBe('')
    for (const role of roles) expect(next.shots[role].versions).toEqual([])
  })
  it('round trips a bounded book and never delivers an invalidated or incompletely checked set', () => {
    const item = fixture()
    const book = { version: 1, items: [item], current: item.id }
    expect(parseProductBook(JSON.stringify(book))).toEqual(book)
    const stored = (value: Product) => parseProductBook(JSON.stringify({ ...book, items: [value] }))
    for (const patch of [{ reference: 'file:///bad' }, { name: 'a'.repeat(120) }, { url: 'https://example.invalid' }]) {
      expect(() => stored({ ...item, ...patch })).toThrow()
    }
    fc.assert(fc.property(fc.constantFrom<Role>(...roles), fc.integer({ min: 0, max: 6 }), (role, checks) => {
      const changed = review({ ...item, role }, { checks, status: 'pending' })
      expect(delivery(changed, sizes)).toBeNull()
      expect(() => stored(changeShot(changed, { versions: [{ ...lastVersion(changed)!, status: 'passed' }] }))).toThrow()
    }))
  })
})
