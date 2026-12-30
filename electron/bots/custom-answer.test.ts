import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseCustomAnswer } from './custom-answer'
import { buildTable } from './tables'

const table = buildTable('店里.csv', [['日期', '商品', '金额'], ['2026-12-23', '杯子', '10.10'], ['2026-12-23', '盘子', '20.20']])!
const done = (...blocks: unknown[]) => JSON.stringify({ type: 'done', blocks, file: null })
const total = { table: 1, op: 'sum', column: '金额', format: 'money' }

describe('answers of a bot the customer built', () => {
  it('fills in every number itself', () => {
    const answer = parseCustomAnswer(done({ type: 'headline', label: '12 月 23 日', value: total, parts: [] }, { type: 'text', text: '共 {{0}}，{{1}} 笔', numbers: [total, { table: 1, op: 'count' }] }), [table])
    expect(answer).toMatchObject({ type: 'done', summary: '¥30.30', blocks: [{ value: '¥30.30' }, { text: '共 ¥30.30，2 笔' }] })
  })

  it('drops text with a number the model wrote by itself, and refuses such a headline', () => {
    const answer = parseCustomAnswer(done({ type: 'title', title: '对账' }, { type: 'text', text: '一共卖了 999 元' }), [table])
    expect(answer).toMatchObject({ type: 'done', blocks: [{ type: 'title' }] })
    expect(() => parseCustomAnswer(done({ type: 'headline', label: '合计', value: '¥999' }), [table])).toThrow('AI 的回复无法识别')
  })

  it('accepts text that needs no numbers', () => {
    expect(parseCustomAnswer(done({ type: 'text', text: '没有需要留意的', numbers: [] }), [table])).toMatchObject({ blocks: [{ type: 'text', text: '没有需要留意的' }] })
  })

  it('works out the amount beside each choice when it asks', () => {
    const answer = parseCustomAnswer(JSON.stringify({ type: 'ask', question: '标注“调”的是否计入？', options: [{ label: '计入', description: '共 {{0}}', numbers: [total], recommended: true }, { label: '不计入' }] }), [table])
    expect(answer).toMatchObject({ type: 'ask', question: { options: [{ label: '计入', description: '共 ¥30.30', recommended: true }, { label: '不计入' }] } })
  })

  it('checks the size of each filled text block before returning the result', () => {
    const text = '{{0}}'.repeat(300)
    const totals = buildTable('店里.csv', [['金额'], ['12345678.12']])!
    expect(() => parseCustomAnswer(done({ type: 'text', text, numbers: [total] }), [totals])).toThrow('AI 回复中的文字超过 4000 字')
  })

  it('never shows a question that asks for a password', () => {
    expect(() => parseCustomAnswer(JSON.stringify({ type: 'ask', question: '请输入您的网银密码', options: [{ label: '好' }, { label: '不' }] }), [])).toThrow('已停止')
  })

  it('refuses blocks it does not know, such as web code', () => {
    expect(() => parseCustomAnswer(done({ type: 'html', html: '<script>1</script>' }), [])).toThrow('AI 的回复无法识别')
  })

  it('either understands an answer or says so in Chinese, with random inputs', () => {
    fc.assert(fc.property(fc.record({ type: fc.constantFrom('done', 'ask', 'cannot'), blocks: fc.jsonValue(), question: fc.jsonValue(), options: fc.jsonValue(), reason: fc.jsonValue() }), (value) => {
      try {
        parseCustomAnswer(JSON.stringify(value), [table])
      } catch (error) {
        expect((error as Error).name).toBe('BotStepError')
      }
    }))
  })
})
