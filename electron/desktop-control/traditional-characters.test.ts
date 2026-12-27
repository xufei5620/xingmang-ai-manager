import { describe, expect, it } from 'vitest'
import { commandWords } from './command-words'
import { toSimplifiedChinese } from './traditional-characters'

describe('toSimplifiedChinese', () => {
  it('turns the usual traditional spellings into the ones on the word lists', () => {
    const pairs = { 刪除: '删除', 確定: '确定', 結帳: '结帐', 匯款: '汇款', 儲值: '储值', 繳納: '缴纳', 發送: '发送', 驗證碼: '验证码', 錢包: '钱包', 瀏覽器: '浏览器', 稍後再說: '稍后再说', 審核: '审核' }
    for (const [traditional, simplified] of Object.entries(pairs)) expect(toSimplifiedChinese(traditional), traditional).toBe(simplified)
  })

  it('leaves simplified text, other scripts and every word on the lists alone', () => {
    expect(toSimplifiedChinese('保存 Save 出库单 123 こんにちは')).toBe('保存 Save 出库单 123 こんにちは')
    for (const word of [...commandWords.chinese, ...commandWords.harmless]) expect(toSimplifiedChinese(word), word).toBe(word)
  })
})
