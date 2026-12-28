import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from '../../types'
import { FeedbackPage, feedbackCopyFlashMs, feedbackOperationError } from './FeedbackPage'

describe('FeedbackPage two-step diagnostic pack', () => {
  const support = {
    identity: '账号 yoyo（ID 7） · 星芒AI管理工具 0.2.27 · Windows',
    open: () => undefined,
    copyIdentity: () => undefined,
  }

  it('frames the form as two steps for sending a feedback report to WeChat support while preserving every test id', () => {
    const html = renderToStaticMarkup(createElement(FeedbackPage, { api: {} as V2Bridge, support }))
    expect(html).toContain('将问题和反馈报告发送给客服')
    expect(html).toContain('data-testid="feedback-step-1"')
    expect(html).toContain('填写问题描述')
    expect(html).toContain('data-testid="feedback-step-2"')
    expect(html).toContain('复制反馈内容并联系微信客服')
    expect(html).toContain('data-testid="feedback-form"')
    expect(html).toContain('data-testid="feedback-type"')
    expect(html).toContain('data-testid="feedback-description"')
    expect(html).toContain('data-testid="feedback-contact"')
    expect(html).toContain('data-testid="feedback-preview"')
    expect(html).toContain('data-testid="feedback-attach"')
    expect(html).toContain('data-testid="feedback-send"')
    expect(html).toContain('data-testid="feedback-support-card"')
    expect(html).toContain('data-testid="feedback-support-open"')
    expect(html).toContain('data-testid="feedback-support-copy"')
    expect(html).toContain('v2-fb-copy-label')
    expect(html).toContain('复制给客服')
    expect(html).toContain('已复制')
    expect(feedbackCopyFlashMs).toBe(1500)
  })

  it('explains the contact redaction beside the field before the customer copies the message', () => {
    const html = renderToStaticMarkup(createElement(FeedbackPage, { api: {} as V2Bridge, support }))
    expect(html).toContain('placeholder="微信号"')
    expect(html).toContain('建议填写微信号。无论是否附带报告，复制时都会隐藏部分邮箱地址，客服无法据此回信。')
    expect(html).not.toContain('将一并复制，便于客服联系您')
  })

  it('replaces recursive feedback-page fallback wording with direct support guidance', () => {
    expect(feedbackOperationError('操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。')).toBe(
      '操作失败，请重试；如仍失败，请截图当前界面，并扫描右侧二维码联系客服。',
    )
    expect(feedbackOperationError('日志写入失败，请稍后重试')).toBe('日志写入失败，请稍后重试')
    expect(feedbackOperationError('')).toBe('')
  })
})
