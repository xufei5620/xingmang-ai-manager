import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  deepSeekCodexModels,
  deepSeekKeyIssue,
  deepSeekKeyMessages,
  deepSeekPlatformApiKeysUrl,
  deepSeekPlatformBaseUrl,
  deepSeekPlatformModelsUrl,
  defaultDeepSeekCodexModel,
  isDeepSeekCodexModel,
  isDeepSeekPlatformBaseUrl,
  normalizeDeepSeekKey,
} from './deepseek-platform'

describe('DeepSeek platform constants shared by the host and the configuration dialog', () => {
  it('fixes the endpoints, the two models and the five confirmed sentences', () => {
    expect(deepSeekPlatformBaseUrl).toBe('https://api.deepseek.com')
    expect(deepSeekPlatformModelsUrl).toBe('https://api.deepseek.com/models')
    expect(deepSeekPlatformApiKeysUrl).toBe('https://platform.deepseek.com/api_keys')
    expect(deepSeekCodexModels).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(defaultDeepSeekCodexModel).toBe('deepseek-flash')
    expect(isDeepSeekCodexModel('deepseek-v4-pro')).toBe(true)
    expect(isDeepSeekCodexModel('deepseek-chat')).toBe(false)
    // yoyo 2026-12-01「DS正式文案确认」的原字：改一个字都要回去问。
    expect(deepSeekKeyMessages).toEqual({
      empty: '请输入 DeepSeek 密钥',
      format: 'DeepSeek 密钥格式不正确，请复制完整的密钥',
      invalid: 'DeepSeek 密钥无效，请前往 DeepSeek 开放平台核对后重新输入',
      balance: 'DeepSeek 账户余额不足，请前往 DeepSeek 开放平台充值',
      unreachable: '无法连接 DeepSeek 服务，请检查网络连接后重试',
    })
  })

  it('cleans what a paste drags in and turns away what is plainly not a key', () => {
    const key = 'sk-0123456789abcdef0123456789abcdef'
    expect(normalizeDeepSeekKey(`  ${key}​\n`)).toBe(key)
    expect(deepSeekKeyIssue(`\t${key} `)).toBeNull()
    expect(deepSeekKeyIssue('')).toBe(deepSeekKeyMessages.empty)
    expect(deepSeekKeyIssue(' ​ ')).toBe(deepSeekKeyMessages.empty)
    for (const value of ['0123456789abcdef0123456789abcdef', 'sk-short', 'sk-0123456789abcdef/0123', 'sk-0123456789abcdef中文0123', `Bearer ${key}`]) {
      expect(normalizeDeepSeekKey(value)).toBeNull()
      expect(deepSeekKeyIssue(value)).toBe(deepSeekKeyMessages.format)
    }
  })

  it('recognizes only the DeepSeek API host over https, with the paths its guides use', () => {
    for (const url of ['https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/', ' https://API.DeepSeek.com ']) {
      expect(isDeepSeekPlatformBaseUrl(url)).toBe(true)
    }
    for (const url of [
      'http://api.deepseek.com', 'https://api.deepseek.com.evil.example', 'https://evil.example/api.deepseek.com', 'https://api.deepseek.com:444',
      'https://user@api.deepseek.com', 'https://api.deepseek.com/v2', 'https://api.deepseek.com/?x=1', 'https://api.deepseek.com/#x', 'https://platform.deepseek.com', '', 'api.deepseek.com',
    ]) {
      expect(isDeepSeekPlatformBaseUrl(url)).toBe(false)
    }
  })

  it('never takes another host for DeepSeek with random inputs', () => {
    fc.assert(fc.property(fc.webUrl(), (url) => {
      const parsed = new URL(url)
      if (parsed.hostname !== 'api.deepseek.com') expect(isDeepSeekPlatformBaseUrl(url)).toBe(false)
    }))
    fc.assert(fc.property(fc.string(), (value) => {
      const key = normalizeDeepSeekKey(value)
      if (key !== null) expect(key).toMatch(/^sk-[A-Za-z0-9_-]{16,200}$/)
    }))
  })
})
