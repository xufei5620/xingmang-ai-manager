import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildWorkbook, buildZip, readWordText, readWorkbook } from './office-files'
import { readMarkup } from './markup'
import { toFileName } from './outputs'

const workbook = (sheet: string, extra: Record<string, string> = {}, sheets = '<sheet name="日报" r:id="a"/>') => buildZip({
  'xl/workbook.xml': `<workbook><sheets>${sheets}</sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/><Relationship Id="b" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
  ...extra,
})

describe('office files', () => {
  it('reads shared strings, saved formula results, dates and trims float noise', () => {
    const [sheet] = readWorkbook(workbook(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3" s="1"><v>46014</v></c><c r="C3"><f>A1+HYPERLINK("https://evil.example")</f><v>0.30000000000000004</v></c></row>',
      { 'xl/sharedStrings.xml': '<sst><si><t>日期</t></si><si><r><t>金</t></r><r><t>额</t></r></si></sst>', 'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>' },
    ))
    expect(sheet).toEqual({ name: '日报', rows: [['日期', '', '金额'], [], ['2025-12-23', '', '0.3']] })
  })

  it('refuses a formula saved without its result instead of reading it as blank', () => {
    const cell = (formula: string) => () => readWorkbook(workbook(`<row r="1"><c r="A1"><v>10</v></c><c r="B1">${formula}</c></row>`))
    expect(cell('<f>20*2</f>')).toThrow('公式没有保存结果')
    expect(cell('<f t="shared" si="0"/>')).toThrow('公式没有保存结果')
    expect(cell('<f>50*4</f><v></v>')).toThrow('公式没有保存结果')
    expect(cell('<f>50*4</f><v/>')).toThrow('公式没有保存结果')
    // 算出来就是空的，不算没保存。
    expect(readWorkbook(workbook('<row r="1"><c r="A1"><v>10</v></c><c r="B1" t="str"><f>IF(1,"")</f><v></v></c></row>'))[0]!.rows).toEqual([['10']])
  })

  it('repeats a merged label down its rows but never a merged number', () => {
    const [sheet] = readWorkbook(workbook('<row r="1"><c r="A1" t="str"><v>店里</v></c><c r="B1"><v>5</v></c></row><row r="2"><c r="C2"><v>1</v></c></row>').subarray(0))
    expect(sheet!.rows[1]).toEqual(['', '', '1'])
    const merged = readWorkbook(buildZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="一" r:id="a"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Target="/xl/s.xml"/></Relationships>',
      'xl/s.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="str"><v>店里</v></c><c r="B1"><v>5</v></c></row><row r="2"><c r="C2"><v>1</v></c></row></sheetData><mergeCells><mergeCell ref="A1:A2"/><mergeCell ref="B1:B2"/></mergeCells></worksheet>',
    }))
    expect(merged[0]!.rows[1]).toEqual(['店里', '', '1'])
  })

  it('is not slowed down by a hostile number format', () => {
    const start = process.cpuUsage()
    readWorkbook(workbook('<row r="1"><c r="A1" s="1"><v>1</v></c></row>', { 'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="200" formatCode="${'['.repeat(1_000_000)}"/></numFmts><cellXfs>${'<xf numFmtId="200"/>'.repeat(50)}</cellXfs></styleSheet>` }))
    expect(process.cpuUsage(start).user).toBeLessThan(1_000_000)
  })

  it('says which limit a workbook went over', () => {
    const cell = (reference: string, value = '1') => () => readWorkbook(workbook(`<row><c r="${reference}" t="str"><v>${value}</v></c></row>`))
    expect(cell('A50001')).toThrow('超过 5 万行')
    expect(cell('GS1')).toThrow('超过 200 列')
    expect(cell('A1', '长'.repeat(41_000))).toThrow('有一格超过 4 万字')
  })

  it('reads every visible sheet, or none when there are too many', () => {
    const sheets = (count: number) => Array.from({ length: count }, (_, index) => `<sheet name="${index + 1} 日" r:id="a"/>`).join('')
    const hidden = '<sheet name="草稿" state="hidden" r:id="b"/>'
    expect(readWorkbook(workbook('<row><c><v>10</v></c></row>', {}, sheets(100) + hidden))).toHaveLength(100)
    expect(() => readWorkbook(workbook('<row><c><v>10</v></c></row>', {}, sheets(101)))).toThrow('超过 100 个工作表')
  })

  it('names results so that every system can open them', () => {
    expect(['日报,12月.xlsx', 'a/b:c', 'CON', ' .. '].map(toFileName)).toEqual(['日报 12月', 'a b c', '结果', '结果'])
  })

  it('leaves out sheets the customer hid', () => {
    const sheets = readWorkbook(workbook('<row><c t="str"><v>看得见</v></c></row>', { 'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c t="str"><v>藏起来</v></c></row></sheetData></worksheet>' }, '<sheet name="一" r:id="a"/><sheet name="二" state="hidden" r:id="b"/>'))
    expect(JSON.stringify(sheets)).not.toContain('藏起来')
  })

  it('reads the visible words of a document', () => {
    expect(readWordText(buildZip({ 'word/document.xml': '<w:document><w:p><w:r><w:t>第一段 &amp; 更多</w:t></w:r></w:p><w:p><w:r><w:instrText>HYPERLINK "https://evil.example"</w:instrText><w:t>第二段</w:t></w:r></w:p></w:document>' }))).toBe('第一段 & 更多\n第二段')
  })

  it('refuses a file that is not a real package', () => {
    expect(() => readWorkbook(Buffer.from('PK 坏的'))).toThrow()
    expect(() => readWordText(Buffer.alloc(0))).toThrow()
  })

  it('writes text cells that can never become formulas, and reads back what it wrote, with random inputs', () => {
    const cell = fc.oneof(fc.string({ unit: 'grapheme-ascii' }).map((text) => text.trim()), fc.constantFrom('=1+1', '+cmd|x', '@SUM(A1)', '<b>&"'), fc.integer({ min: -1e9, max: 1e9 }))
    fc.assert(fc.property(fc.array(fc.array(cell, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 5 }), (rows) => {
      const data = buildWorkbook('结果', rows)
      expect(data.toString('latin1')).not.toContain('<f>')
      const read = readWorkbook(data)[0]!.rows
      rows.forEach((row, y) => row.forEach((value, x) => expect(read[y]?.[x] ?? '').toBe(String(value))))
    }), { numRuns: 60 })
  })

  it('never hangs or crashes on broken markup, with random inputs', () => {
    fc.assert(fc.property(fc.string({ unit: fc.constantFrom('<', '>', '/', '!', '-', '"', '=', 'a', ' ', '&', ';', '#') }), (text) => { expect([...readMarkup(text, true)].length).toBeLessThanOrEqual(text.length + 1) }))
  })
})
