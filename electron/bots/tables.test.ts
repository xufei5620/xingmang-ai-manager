import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildTable, calculate, calculateGroups, formatAmount, parseAmount, parseDelimited, type Calculation } from './tables'

const sales = buildTable('销售.csv', parseDelimited('十二月销售\n日期,商品,金额,备注\n2026/12/23,杯子,"1,200.10",\n2026-12-23,盘子,¥300.20,调\n2026年12月22日,杯子,80,\n合计,,1580.30,\n'))!
const sum = (change: Partial<Calculation> = {}): Calculation => ({ tables: [1], operation: 'sum', column: '金额', where: [], format: 'money', ...change })

describe('tables', () => {
  it('finds the header under a title and leaves the total row out', () => {
    expect(sales.columns).toEqual(['日期', '商品', '金额', '备注'])
    expect(sales.rows.map(({ line, cells }) => [line, cells[0]])).toEqual([[3, '2026-12-23'], [4, '2026-12-23'], [5, '2026-12-22']])
  })

  it('adds money exactly, whatever way the cell was typed', () => {
    expect(formatAmount(calculate([sales], sum()), 'money')).toBe('¥1,580.30')
    expect(formatAmount(calculate([sales], sum({ where: [{ column: '日期', operator: 'is', value: '2026/12/23' }, { column: '备注', operator: 'not', value: '调' }] })), 'money')).toBe('¥1,200.10')
    expect(['（12.5）', '￥3', '1 000元', '-¥2', '12a', '1.2.3'].map(parseAmount)).toEqual([-12_500_000n, 3_000_000n, 1_000_000_000n, -2_000_000n, null, null])
  })

  it('groups a table of 50,000 rows with one label without copying the group for every row', () => {
    const large = buildTable('大表.csv', [['分类', '金额'], ...Array.from({ length: 49_999 }, () => ['杯子', '1'])])!
    const started = process.cpuUsage()
    expect(calculateGroups([large], sum(), '分类', 5)).toEqual([{ label: '杯子', value: 49_999_000_000n }])
    // 每行都抄一遍前面的要十几秒，正常不到一秒。算的是用掉的处理器时间，机器忙不忙都一样。
    expect(process.cpuUsage(started).user).toBeLessThan(5_000_000)
  })

  it('finds the separator outside the quotes', () => {
    expect(parseDelimited('"商品,规格,颜色"\t金额\n"杯子,大,红"\t10\n')).toEqual([['商品,规格,颜色', '金额'], ['杯子,大,红', '10']])
    expect(parseDelimited('"备注\n第二行;;;",金额\n好,10\n')).toEqual([['备注\n第二行;;;', '金额'], ['好', '10']])
  })

  it('names the table, row or column instead of guessing', () => {
    expect(() => calculate([sales], sum({ column: '实收' }))).toThrow('“销售.csv”中没有“实收”这一列')
    expect(() => calculate([sales], sum({ column: '商品' }))).toThrow('“销售.csv”第 3 行的“商品”不是数字')
    expect(() => calculate([sales], sum({ tables: [2] }))).toThrow('AI 选的表不存在')
  })

  it('keeps an empty table from looking like a zero it cannot explain', () => {
    expect(buildTable('空.csv', [])).toBeNull()
  })

  it('matches a plain integer sum to the cent and keeps the groups adding up, with random inputs', () => {
    const row = fc.tuple(fc.constantFrom(...'甲乙丙丁戊己庚辛壬癸'), fc.integer({ min: -9_999_999, max: 9_999_999 }))
    fc.assert(fc.property(fc.array(row, { minLength: 1, maxLength: 60 }), (rows) => {
      const table = buildTable('随机', [['类', '额'], ...rows.map(([kind, cents]) => [kind, `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`])])!
      const total = BigInt(rows.reduce((all, [, cents]) => all + cents, 0)) * 10_000n
      const calculation = sum({ column: '额' })
      expect(calculate([table], calculation)).toBe(total)
      const groups = calculateGroups([table], calculation, '类', 4)
      expect(groups.length).toBeLessThanOrEqual(4)
      expect(groups.reduce((all, { value }) => all + value, 0n)).toBe(total)
    }))
  })
})
