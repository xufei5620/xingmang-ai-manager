import { describe, expect, it } from 'vitest'
import { orderFamilyGroups, pickFamilyModel } from './families'

describe('model families', () => {
  it('takes the newest ordinary model and never an image, coding or tiny one', () => {
    expect(pickFamilyModel(['gpt-5.4', 'gpt-6.3-sol', 'gpt-6.3-sol-mini', 'gpt-image-3', 'gpt-7-codex'], 'gpt')).toBe('gpt-6.3-sol')
    expect(pickFamilyModel(['claude-opus-6', 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'], 'claude')).toBe('claude-sonnet-5-5')
    expect(pickFamilyModel(['claude-sonnet-4-20250514', 'claude-sonnet-4-6'], 'claude')).toBe('claude-sonnet-4-6')
    expect(pickFamilyModel(['deepseek-reasoner', 'deepseek-v4-pro', 'deepseek-v4-flash'], 'deepseek')).toBe('deepseek-v4-flash')
    expect(pickFamilyModel(['gemini-3.1-flash-image', 'gemini-3.5-flash', 'gemini-3.8-flash'], 'gemini')).toBe('gemini-3.8-flash')
    expect(pickFamilyModel(['grok-imagine-video', 'grok-4.6', 'grok-4.7'], 'grok')).toBe('grok-4.7')
  })

  it('says so when a family has nothing usable', () => {
    expect(pickFamilyModel(['gpt-6.3-sol'], 'claude')).toBeNull()
    expect(pickFamilyModel([], 'gpt')).toBeNull()
  })

  it('looks at the usual group first and never at image groups', () => {
    const groups = [{ name: '图片模型' }, { name: 'other' }, { name: 'DeepSeek 专线' }]
    expect(orderFamilyGroups(groups, 'deepseek', undefined, null)).toEqual(['DeepSeek 专线', 'other'])
  })
})
