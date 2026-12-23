import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { formatMcpConfigError, formatMcpServerIssue } from './mcp-inspection-error-copy'

describe('MCP inspection error copy', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it('localizes config error codes and preserves JSON parse details or fallback errors', async () => {
    await setRendererUiLanguage('zh')

    expect(formatMcpConfigError({ errorCode: 'config-too-large' })).toBe(
      'MCP 配置超出检查大小限制。'
    )
    expect(formatMcpConfigError({ errorCode: 'collection-too-large' })).toBe(
      'MCP 服务器集合超出检查限制。'
    )
    expect(formatMcpConfigError({ errorCode: 'invalid-json' })).toBe('无效的 JSON')
    expect(
      formatMcpConfigError({ errorCode: 'invalid-json', errorDetail: 'Unexpected token' })
    ).toBe('Unexpected token')
    expect(formatMcpConfigError({ error: 'Legacy error' })).toBe('Legacy error')
    expect(formatMcpConfigError({})).toBeUndefined()
  })

  it.each([
    ['entry-not-object', '服务器条目必须是一个对象。'],
    ['command-too-long', '命令超出 MCP 检查字段长度限制。'],
    ['url-too-long', 'URL 超出 MCP 检查字段长度限制。'],
    ['env-too-large', '环境变量超出 MCP 检查字段限制。'],
    ['missing-command-or-url', '缺少命令或 URL。'],
    ['missing-url', '缺少 URL。'],
    ['missing-command', '缺少命令。']
  ] as const)('localizes server issue code %s', async (issueCode, expectedZh) => {
    await setRendererUiLanguage('zh')
    expect(formatMcpServerIssue({ issueCode })).toBe(expectedZh)
  })

  it('falls back to raw issue when no issueCode is present', () => {
    expect(formatMcpServerIssue({ issue: 'Legacy issue' })).toBe('Legacy issue')
    expect(formatMcpServerIssue({})).toBeUndefined()
  })
})
