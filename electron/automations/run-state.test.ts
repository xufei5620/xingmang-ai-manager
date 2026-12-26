import { describe, expect, it } from 'vitest'
import { rememberedLine, summarizeAnswer } from './run-state'

describe('automation run state', () => {
  it.each([
    ['', ''],
    ['\n\n**共 41 单**，销售额 ¥2,386。退款 2 单。', '共 41 单，销售额 ¥2,386'],
    ['# 今日汇总\n共 41 单', '共 41 单'],
    ['# 今日汇总', '今日汇总'],
    ['1. 2 笔订单待退款', '2 笔订单待退款'],
    ['```\ncode\n```', 'code'],
    ['啊'.repeat(60), `${'啊'.repeat(40)}…`],
  ])('takes the first sentence of %j', (text, summary) => {
    expect(summarizeAnswer(text)).toBe(summary)
  })

  it('keeps a remembered sentence on one line and within its limit', () => {
    expect(rememberedLine(' 退款是否扣除：扣除 ')).toBe('\n退款是否扣除：扣除。')
    expect(rememberedLine('第一行\r\n第二行！')).toBe('\n第一行 第二行！')
    expect(rememberedLine('   ')).toBeNull()
    expect(rememberedLine('啊'.repeat(81))).toBeNull()
  })
})
