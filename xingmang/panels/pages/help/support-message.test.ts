import { describe, expect, it } from 'vitest'
import { buildSupportDraft, buildSupportMessage, describeCopied } from './support-message'

const draft = { ...buildSupportDraft({ topic: 'problem', text: ' 打不开 ' }), screenshot: { id: 'shot-1', url: 'blob:shot' } }

describe('buildSupportMessage', () => {
  it('sends the report only when it is switched on and really generated', () => {
    expect(buildSupportMessage(draft, { status: 'ready', data: '报告' })).toEqual({ topic: 'problem', text: '打不开', report: '报告', screenshotId: 'shot-1' })
    expect(buildSupportMessage({ ...draft, includeReport: false }, { status: 'ready', data: '报告' }).report).toBeNull()
    expect(buildSupportMessage(draft, { status: 'failed' }).report).toBeNull()
    expect(buildSupportMessage(draft, { status: 'loading' }).report).toBeNull()
    expect(buildSupportMessage(draft, undefined).report).toBeNull()
  })
})

describe('describeCopied', () => {
  const message = { topic: 'problem', text: '打不开', report: null, screenshotId: null } as const

  it('only names what was put on the clipboard', () => {
    expect(describeCopied(message, false)).toBe('在客服对话中粘贴发送')
    expect(describeCopied({ ...message, report: '报告' }, false)).toBe('在客服对话中粘贴发送，诊断报告已包含在内')
    expect(describeCopied({ ...message, report: '报告', screenshotId: 'shot-1' }, true)).toBe('在客服对话中粘贴发送，诊断报告和截图已包含在内')
  })

  it('says when the screenshot has to be sent separately', () => {
    expect(describeCopied({ ...message, screenshotId: 'shot-1' }, false)).toBe('在客服对话中粘贴发送。截图没能一起复制，请在对话中另外发送')
  })
})
