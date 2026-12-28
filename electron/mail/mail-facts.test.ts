import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildDraftParts, maskUnknownFacts, numbersDiffer } from './mail-facts'

const mail = '计划为 12 间客房统一更换，共需 40 只。请在 1 月 5 日前报价，周五也可以。电话 138 0013 8000。'

/** 空写成 [价格]，方便对照。 */
function show(draft: string, sources: readonly string[] = [mail]): string {
  return buildDraftParts(draft, sources).map((part) => part.kind === 'text' ? part.text : `[${part.label}]`).join('')
}

describe('buildDraftParts', () => {
  it('keeps what the mail or the customer said, however it is written', () => {
    for (const draft of ['40 只可以做。', '四十只可以做。', '４０ 个都有。', '1 月 5 日前给您报价。', '5 日前给您。', '周五给您。', '请打 13800138000。', '12 间都换。']) expect(show(draft), draft).toBe(draft)
    expect(show('单价 58 元。', [mail, '单价 58'])).toBe('单价 58 元。')
    expect(show('We can do January 5.')).toBe('We can do January 5.')
  })

  it('empties every kind of fact nobody mentioned', () => {
    expect(show('单价 888 元。')).toBe('单价 [价格]。')
    expect(show('total $888, fine')).toBe('total [价格], fine')
    expect(show('一共五千八百元。')).toBe('一共[价格]。')
    expect(show('1 月 20 日前送达。')).toBe('[日期]前送达。')
    expect(show('2027 年 1 月 5 日前送达。')).toBe('[日期]前送达。')
    expect(show('下午 3 点见。')).toBe('[日期]见。')
    expect(show('明天给您。')).toBe('[日期]给您。')
    expect(show('可以做 60 只。')).toBe('可以做 [数量]。')
    expect(show('打 13900139000。')).toBe('打 [电话]。')
    expect(show('寄到幸福路 18 号 3 楼。')).toContain('[地址]')
    expect(show('转到 6222 0212 3456 7890 123。')).toBe('转到 [账号]。')
    expect(show('我的微信号是 abc_12345。')).toBe('我的[账号]。')
    expect(show('写到 a@b.test。')).toBe('写到 [账号]。')
    expect(show('见 https://example.invalid/pay。')).toBe('见 [链接]。')
    expect(show('见 example.invalid。')).toBe('见 [链接]。')
  })

  it('does not let a number stand in for something else', () => {
    expect(show('每只 40 元。')).toBe('每只 [价格]。')
    expect(show('1 月 12 日。')).toBe('[日期]。')
  })

  it('takes an account or a phone number only when it is the same one to the last digit', () => {
    const cases: readonly (readonly [string, string, string])[] = [
      ['转到账号 123456789012', '转到 123456789012。', '转到 123456789012。'],
      ['转到账号 123456789012', '转到 99123456789012。', '转到 [账号]。'],
      ['转到账号 123456789012', '转到 456789012。', '转到 [账号]。'],
      ['转到 6222 0212 3456 7890 123', '转到 6222021234567890123。', '转到 6222021234567890123。'],
      ['电话 0755-12345678', '请打 0755 12345678。', '请打 0755 12345678。'],
      ['电话 0755-12345678', '请打 0855-12345678。', '请打 [电话]。'],
      ['电话 +86 755 1234 5678', '请打 0755-12345678。', '请打 0755-12345678。'],
      ['电话 (021) 8765 4321', '请打 021-87654321。', '请打 021-87654321。'],
      ['电话 138 0013 8000', '请打 +86 13800138000。', '请打 +86 13800138000。'],
      ['电话 008613800138000', '请打 138 0013 8000。', '请打 138 0013 8000。'],
      ['电话 138 0013 8000', '请打 +85 13800138000。', '请打 [电话]。'],
      ['Call +1 (415) 555-0134', 'Call 415-555-0134.', 'Call 415-555-0134.'],
      ['Call +1 415 555 0134', 'Call +44 415 555 0134.', 'Call [电话].'],
      ['电话 400-800-1234', '请打 4008001234。', '请打 4008001234。'],
    ]
    for (const [source, draft, expected] of cases) expect(show(draft, [source]), `${source} → ${draft}`).toBe(expected)
  })

  it('leaves a time open when morning and evening do not match, or were never said', () => {
    // [原话, 草稿, 客户看到的]
    const cases: readonly (readonly [string, string, string])[] = [
      ['明天上午 10 点见', '明天晚上 10 点见。', '明天[日期]见。'],
      ['明天晚上 10 点见', '明天上午 10 点见。', '明天[日期]见。'],
      ['下午三点开会', '上午三点开会。', '[日期]开会。'],
      ['下午三点开会', '下午 3 点开会。', '下午 3 点开会。'],
      ['下午三点开会', '15:00 开会。', '15:00 开会。'],
      ['下午三点开会', '3 点开会。', '3 点开会。'],
      ['下午三点开会', '凌晨 3 点开会。', '[日期]开会。'],
      ['下午三点开会', '15 点开会。', '15 点开会。'],
      ['15:30 开会', '下午三点半开会。', '下午三点半开会。'],
      ['15:30 开会', '早上 3:30 开会。', '[日期] 开会。'],
      ['8 点见', '晚上 8 点见。', '[日期]见。'],
      ['8 点见', '早上 8 点见。', '[日期]见。'],
      ['8 点见', '20:00 见。', '[日期] 见。'],
      ['09:00 见', '晚上 9 点见。', '[日期]见。'],
      ['8 点见', '8 点见。', '8 点见。'],
      ['清晨 6 点出发', '早上 6 点出发。', '早上 6 点出发。'],
      ['清晨 6 点出发', '傍晚 6 点出发。', '[日期]出发。'],
      ['傍晚 6 点出发', '晚上 6 点出发。', '晚上 6 点出发。'],
      ['傍晚 6 点出发', '18:00 出发。', '18:00 出发。'],
      ['凌晨 2 点发车', '下午 2 点发车。', '[日期]发车。'],
      ['凌晨 2 点发车', '2:00 发车。', '2:00 发车。'],
      ['中午 1 点吃饭', '13:00 吃饭。', '13:00 吃饭。'],
      ['中午 1 点吃饭', '凌晨 1 点吃饭。', '[日期]吃饭。'],
      ['中午 11 点吃饭', '上午 11 点吃饭。', '上午 11 点吃饭。'],
      ['中午 11 点吃饭', '晚上 11 点吃饭。', '[日期]吃饭。'],
      ['今晚 8 点', '今早 8 点。', '[日期]。'],
      ['今晚 8 点', '今晚八点。', '今晚八点。'],
      ['晚 8 点', '早 8 点。', '[日期]。'],
      ['周五下午', '周五晚上。', '周五[日期]。'],
      ['周五下午', '周五上午好吗？', '周五[日期]好吗？'],
      ['明早回复', '明晚回复。', '[日期]回复。'],
      ['下午 3 點', '上午 3 點。', '[日期]。'],
      ['晚上 9 点一刻', '晚上 9 点三刻。', '晚上 [日期]。'],
      ['最早 8 点', '早上 8 点。', '[日期]。'],
      ['两点或三点', '两点开始。', '两点开始。'],
      ['两点或三点', '四点开始。', '[日期]开始。'],
      ['meet at 3 pm', 'See you at 3 am.', 'See you at [日期].'],
      ['meet at 3 pm', 'See you at 15:00.', 'See you at 15:00.'],
      ['meet at 3:30 p.m. today', 'See you at 3:30 a.m. today.', 'See you at [日期] today.'],
      ['meet at 3 pm', 'See you at 3PM.', 'See you at 3PM.'],
      ['meet at three pm', 'See you at three am.', 'See you at [日期].'],
      ["meet at 9 o'clock", 'See you at 9 pm.', 'See you at [日期].'],
      ['half past nine am', 'Half past nine pm works.', '[日期] works.'],
      ['tomorrow morning', 'Tomorrow evening works.', 'Tomorrow [日期] works.'],
      ['this morning', 'This evening works.', '[日期] works.'],
      ['meet at 3 pm', '下午 3 点见。', '下午 3 点见。'],
      ['meet at 3 pm', '晚上 3 点见。', '[日期]见。'],
    ]
    for (const [source, draft, shown] of cases) expect(show(draft, [source]), `${source} -> ${draft}`).toBe(shown)
  })

  it('leaves the time open when it belongs to another appointment in the mail', () => {
    const two = '周三下午 3 点看样，周五上午 10 点签约。'
    const cases: readonly (readonly [string, string, string])[] = [
      [two, '周三上午 10 点看样，周五下午 3 点签约。', '周三[日期]看样，周五[日期]签约。'],
      [two, '周三下午 3 点看样，周五上午 10 点签约。', '周三下午 3 点看样，周五上午 10 点签约。'],
      [two, '周三 15:00 看样，周五 10 点签约。', '周三 15:00 看样，周五 10 点签约。'],
      [two, '星期三 10:00 看样。', '星期三 [日期] 看样。'],
      [two, '上午 10 点可以，下午 3 点也可以。', '上午 10 点可以，下午 3 点也可以。'],
      ['1 月 5 日（周三）下午 3 点看样，1 月 7 日（周五）上午 10 点签约。', '周三下午 3 点见，1 月 7 日上午 10 点见。', '周三下午 3 点见，1 月 7 日上午 10 点见。'],
      ['1 月 5 日（周三）下午 3 点看样，1 月 7 日（周五）上午 10 点签约。', '5 日上午 10 点见。', '5 日[日期]见。'],
      ['明天 14:00 开会，后天 9:30 复盘。', '明天 9:30 开会，后天 14:00 复盘。', '明天 [日期] 开会，后天 [日期] 复盘。'],
      ['明晚 8 点吃饭，后天早上 8 点出发。', '后天晚上 8 点吃饭。', '后天[日期]吃饭。'],
      ['Wednesday at 3 pm for samples, Friday at 10 am to sign.', 'See you Wednesday at 10 am and Friday at 3 pm.', 'See you Wednesday at [日期] and Friday at [日期].'],
      ['Meet at 3 pm on Wednesday, or at 10 am on Friday.', '10 am on Wednesday works.', '[日期] on Wednesday works.'],
      ['Meet at 3 pm on Wednesday, or at 10 am on Friday.', '3 pm on Wednesday works.', '3 pm on Wednesday works.'],
      ['Meet at 3 pm on Wednesday, or at 10 am on Friday.', '周五上午 10 点可以。', '周五上午 10 点可以。'],
      // 同一个时间给了两天，或者时间单独说的，哪天都行。
      ['周三、周五都是下午 3 点。', '周三下午 3 点见。', '周三下午 3 点见。'],
      ['周三或周五，下午 3 点见。', '周三下午 3 点见。', '周三下午 3 点见。'],
      ['周三下午 3 点看样，周五下午 3 点签约。', '周五下午 3 点见。', '周五下午 3 点见。'],
      ['周三可以吗？下午 3 点以后我都在。', '周三下午 3 点见。', '周三下午 3 点见。'],
      ['周三下午 3 点看样。周五也有空，时间您定。', '周五下午 3 点见。', '周五[日期]见。'],
      // 信里前面说了下周三，后面只写周三：是同一天，不留空。
      ['我们下周三见。周三下午 3 点可以吗？', '下周三下午 3 点可以。', '下周三下午 3 点可以。'],
      ['我们 1 月 5 日见。5 日下午 3 点可以吗？', '1 月 5 日下午 3 点可以。', '1 月 5 日下午 3 点可以。'],
      ['下周三下午 3 点看样，这周三上午 10 点先通个电话。', '下周三上午 10 点见。', '下周三[日期]见。'],
    ]
    for (const [source, draft, shown] of cases) expect(show(draft, [source]), `${source} -> ${draft}`).toBe(shown)
    // 客户自己说的那句也算数，不管信里怎么写。
    expect(show('周三上午 10 点见。', [two, '改到周三上午 10 点'])).toBe('周三上午 10 点见。')
  })

  it('tells twelve at noon from twelve at night, and from zero', () => {
    const noon = ['中午 12 点', '下午 12 点', '12 pm', 'noon', '12 noon']
    const start = ['凌晨 12 点', '0 点', '零点', '凌晨 0 点', '0:00', '12 am', '12:00 a.m.']
    const end = ['晚上 12 点', '半夜 12 点', '24 点', '24:00', '12 midnight', 'midnight']
    for (const [index, group] of [noon, start, end].entries()) {
      for (const source of group) {
        const others = [noon, start, end].flatMap((other, position) => position === index ? [] : other)
        for (const draft of others) expect(show(`${draft}。`, [source]), `${source} -> ${draft}`).toContain('[日期]')
        for (const draft of group) expect(show(draft, [source]), `${source} -> ${draft}`).toBe(draft)
      }
    }
    // 只写“12 点”的，不知道是哪一个。
    for (const draft of ['中午 12 点', '晚上 12 点', '凌晨 12 点', '12 am', '12 pm', '0 点']) expect(show(draft, ['12 点见']), draft).toContain('[日期]')
    expect(show('12 点见。', ['中午 12 点见'])).toBe('12 点见。')
    expect(show('0 点。', ['12 点'])).toBe('[日期]。')
    expect(show('三点半见，以下三点请确认。', ['三点半'])).toBe('三点半见，以下三点请确认。')
  })

  it('leaves a day open when it is another week, another month or another end of it', () => {
    const cases: readonly (readonly [string, string, string])[] = [
      ['本周五前', '下周五前。', '[日期]前。'],
      ['周五前', '下周五前。', '[日期]前。'],
      ['下周五前', '周五前。', '周五前。'],
      ['下周五前', '下星期五前。', '下星期五前。'],
      ['下周五前', '下下周五前。', '[日期]前。'],
      ['next Friday', 'This Friday works.', '[日期] works.'],
      ['on Fri', 'On Sat.', 'On [日期].'],
      ['1 月底', '1 月初给您。', '[日期]给您。'],
      ['1 月底', '1 月给您。', '1 月给您。'],
      ['五月上旬', '五月下旬给您。', '[日期]给您。'],
      ['五月', '六月给您。', '[日期]给您。'],
      ['下月底', '下月初给您。', '[日期]给您。'],
      ['下月底', '月底给您。', '[日期]给您。'],
      ['下周', '本周给您。', '[日期]给您。'],
      ['明年', '今年给您。', '[日期]给您。'],
      ['昨天', '前天收到。', '[日期]收到。'],
      ['1/5 前', '5/1 前。', '[日期] 前。'],
      ['1/5 前', '1/5 前。', '1/5 前。'],
      ['end of the month', 'Start of the month works.', '[日期] works.'],
      ['by end of Jan', 'By end of Feb.', 'By end of [日期].'],
      ['祝周末愉快', '祝您周末愉快，早上好。', '祝您周末愉快，早上好。'],
      ['请说明日期', '请说明日期，以上周期不变，今后天气好再说。', '请说明日期，以上周期不变，今后天气好再说。'],
    ]
    for (const [source, draft, shown] of cases) expect(show(draft, [source]), `${source} -> ${draft}`).toBe(shown)
  })

  it('leaves an amount open when the money or the unit is another one', () => {
    const cases: readonly (readonly [string, string, string])[] = [
      ['单价 40 美元', '单价 40 元。', '单价 [价格]。'],
      ['单价 40 元', '单价 $40。', '单价 [价格]。'],
      ['单价 40 元', '单价 40 块。', '单价 40 块。'],
      ['单价 40 元', '单价 ¥40。', '单价 ¥40。'],
      ['单价 40 美元', '单价 USD 40。', '单价 USD 40。'],
      ['按美元算，单价 58', '单价 58 元。', '单价 [价格]。'],
      ['按美元算，单价 58', '单价 58 美元。', '单价 58 美元。'],
      ['总价 4 万元', '总价 4 千元。', '总价 [价格]。'],
      ['总价 4 万元', '总价 40,000 元。', '总价 40,000 元。'],
      ['总价 3 亿元', '总价 3 万元。', '总价 [价格]。'],
      ['总价 300 万元', '总价三百万元。', '总价三百万元。'],
      ['4 thousand dollars', '4 million dollars.', '[价格].'],
      ['3 天内', '3 周内。', '[数量]内。'],
      ['两天内', '两周内。', '[数量]内。'],
      ['一周内', '一个月内。', '[数量]内。'],
      ['一周内', '一周内。', '一周内。'],
      ['3 个月', '3 个星期。', '[数量]。'],
      ['3 个工作日', '三天。', '[数量]。'],
      ['40 只', '40 箱。', '[数量]。'],
      ['12 间客房', '12 个房间。', '12 个房间。'],
      ['打 8 折', '打 8%。', '打 [数量]。'],
      ['5 公斤', '5 斤。', '[数量]。'],
      ['two weeks', 'Two days.', '[数量].'],
      ['3 sets', '3 boxes.', '[数量].'],
    ]
    for (const [source, draft, shown] of cases) expect(show(draft, [source]), `${source} -> ${draft}`).toBe(shown)
  })

  it('turns the blanks the model left into blanks, with an id each', () => {
    const parts = buildDraftParts('单价 {{价格}} 元，{{日期}} 前送到 XX，电话 ____。', [mail])
    expect(parts.flatMap((part) => part.kind === 'blank' ? [part.blank] : [])).toEqual(['price', 'date', 'quantity', 'quantity'])
    const ids = parts.flatMap((part) => part.kind === 'blank' ? [part.blankId] : [])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('makes one blank out of a date and time next to each other', () => {
    expect(show('2027 年 3 月 8 日 14:30 见')).toBe('[日期] 见')
  })

  it('never leaves an unknown digit in the draft', () => {
    const pieces = fc.array(fc.oneof(fc.constantFrom('元', '只', '月', '日', ' ', '，', '¥', '$', '{{', '}}', '点', '号', '路', '.', '-', '第', '@', 'a'), fc.nat(99_999).map(String), fc.string({ maxLength: 4 })), { maxLength: 30 }).map((parts) => parts.join(''))
    fc.assert(fc.property(pieces, (draft) => {
      const parts = buildDraftParts(draft, [])
      const text = parts.map((part) => part.kind === 'text' ? part.text : '').join('')
      expect(text.length).toBeLessThanOrEqual(draft.length)
      for (const [digits] of text.matchAll(/\d{2,}/g)) expect(draft).toMatch(new RegExp(`[a-z.]${digits}|${digits}\\.`, 'i'))
    }), { numRuns: 600 })
  })

  it('checks repeated schedule rows from a full-length message within one second', () => {
    const text = '周一、周三、周五、'.repeat(440)
    const started = performance.now()
    const draft = buildDraftParts(text, [text])
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(draft).toEqual([{ kind: 'text', text }])
  })

  it('checks repeated appointments once without mixing up the days', () => {
    fc.assert(fc.property(fc.integer({ min: 40, max: 100 }), (count) => {
      const source = '周一、周三、周五下午三点。'.repeat(count) + '周二下午四点。'
      const draft = '周三下午三点。'.repeat(count) + '周二下午三点。'
      const started = performance.now()
      expect(show(draft, [source])).toBe('周三下午三点。'.repeat(count) + '周二[日期]。')
      expect(performance.now() - started).toBeLessThan(1_000)
    }), { numRuns: 6 })

    // 128 场同一时刻的约会，前 127 场共核对 32,512 次，最后一场会超过 32,768 次。
    // 信和草稿各写两遍，已核对的仍保留，没核对完的两处都要留空。
    const checked = Array.from({ length: 127 }, (_, i) => `${1 + Math.floor(i / 28)}月${1 + i % 28}日下午三点。`).join('')
    const schedule = checked + '12月31日下午三点。'
    expect(show(schedule.repeat(2), [schedule.repeat(2)])).toBe((checked + '12月31日[日期]。').repeat(2))
  })

  it('leaves a time open when too many distinct days would have to be paired with it', () => {
    const days = Array.from({ length: 90 }, (_, i) => `${1 + Math.floor(i / 28)}月${1 + i % 28}日`).join('、')
    expect(show('1月1日下午三点见。', [days + '下午三点。'])).toBe('1月1日[日期]见。')
    expect(show('周一下午三点见。', ['周一、'.repeat(200) + '周一下午三点。'])).toBe('周一下午三点见。')
  })

  it('does not use the middle of an oversized month or day as a matching appointment', () => {
    expect(show('A100月121.', [])).toBe('A[日期].')
    expect(show('1月12日下午三点', ['101月121日下午三点'])).toContain('[日期]')
  })

  it('keeps a dense draft within the saved part limit without leaving unverified amounts', () => {
    const full = buildDraftParts('37元，'.repeat(250), [])
    expect(full).toHaveLength(500)
    expect(full.at(-1)).toEqual({ kind: 'text', text: '，' })
    fc.assert(fc.property(fc.integer({ min: 251, max: 900 }), fc.constantFrom('元', '只', '箱'), (count, unit) => {
      const started = performance.now()
      const parts = buildDraftParts(`37${unit}，`.repeat(count), ['请把清单发给我'])
      const elapsed = performance.now() - started
      expect(parts.length).toBeLessThanOrEqual(500)
      expect(parts.at(-1)).toMatchObject({ kind: 'blank', label: '剩余内容请手动填写' })
      expect(parts.some((part) => part.kind === 'text' && part.text.includes('37'))).toBe(false)
      expect(elapsed).toBeLessThan(1_000)
    }), { numRuns: 10 })
  })

  it('stays quick on input made to be slow', () => {
    const started = performance.now()
    for (const part of ['1', '1 ', '一', 'a.', 'a@', '1,', '路1', '{{', '___', '1 a ', '上午', '晚上 1', '一点', '下', '下下', '月', '周', '1:00 ', '1 点', 'half ', 'the day ', 'one ', '百', '半', '點']) buildDraftParts(part.repeat(Math.floor(6_000 / part.length)), [part.repeat(Math.floor(4_000 / part.length))])
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('maskUnknownFacts', () => {
  it('marks what the Chinese meaning made up', () => {
    const sources = ['We need permission to print the four photos by January 5.']
    expect(maskUnknownFacts('同意在 1 月 5 日前使用四张照片，费用 500 元。', sources)).toBe('同意在 1 月 5 日前使用四张照片，费用 （价格待填）。')
    expect(maskUnknownFacts('明天晚上 3 点见。', ['See you tomorrow at 3 pm.'])).toBe('明天（日期待填）见。')
  })
})

describe('numbersDiffer', () => {
  it('compares amounts and forgives month names', () => {
    expect(numbersDiffer('by January 5, 9,600 yuan', '1 月 5 日前，9600 元')).toBe(false)
    expect(numbersDiffer('9,600 yuan', '9,800 元')).toBe(true)
    expect(numbersDiffer('hello', '你好 3 位')).toBe(true)
  })

  it('notices a time that moved by half a day', () => {
    expect(numbersDiffer('at 3 pm', '下午 3 点')).toBe(false)
    expect(numbersDiffer('at 3 pm', '凌晨 3 点')).toBe(true)
    expect(numbersDiffer('at 12 am', '中午 12 点')).toBe(true)
    expect(numbersDiffer('at 12 midnight', '凌晨 12 点')).toBe(false)
    expect(numbersDiffer('tomorrow afternoon at 3', '明天下午 3 点')).toBe(false)
  })
})
