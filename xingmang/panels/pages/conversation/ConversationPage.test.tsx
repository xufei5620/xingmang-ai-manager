import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessageRecord } from '../../../core/chat-contract'
import { allFeatures } from '../../fixtures/open-features'
import { conversationScenarios } from '../../fixtures/conversation'
import { ConversationPreview } from '../../fixtures/ConversationPreview'
import { questionScenarios } from '../../fixtures/questions'
import { formatDuration, formatFileSize, iconForFile, revealHidden } from './format'
import { Markdown } from './Markdown'

function render(name: string): string {
  const scenario = conversationScenarios[name]
  if (!scenario) throw new Error(`没有「${name}」`)
  return renderToStaticMarkup(<ConversationPreview scenario={scenario} openFeatures={allFeatures} back={{ label: '历史对话', onBack: () => undefined }} onNotify={() => undefined} />)
}

function markdown(text: string, streaming = false): string {
  return renderToStaticMarkup(<Markdown text={text} streaming={streaming} onOpenLink={() => undefined} onCopy={() => undefined} />)
}

describe('the conversation page', () => {
  it('draws every state without an error code or an undefined value', () => {
    for (const name of Object.keys(conversationScenarios)) {
      const html = render(name)
      expect(html, name).toContain('conversation-column')
      expect(html, name).not.toMatch(/undefined|NaN|\[object|[A-Z]+_[A-Z]+/)
    }
  })

  it('replaces the send button with a stop button while an answer is running', () => {
    expect(render('对话状态06_正在回答')).toContain('aria-label="停止"')
    expect(render('对话状态06_正在回答')).not.toContain('aria-label="发送"')
    expect(render('对话状态08_回答完成')).toContain('aria-label="发送"')
  })

  it('reserves the final message for reading folded text without treating a step as an answer', () => {
    function draw(text: string, final: string) {
      const first = { turnId: 'one', messageId: 'body', role: 'assistant', content: text, status: 'completed', createdAt: '2026-12-26T06:32:00.000Z' } as const
      const step = { ...first, messageId: 'work', role: 'tool', content: '检查文件', activity: { activityId: 'read', kind: 'read-file', sequence: 1, status: 'completed' } } as const
      const messages = [first, step, { ...first, messageId: 'end', content: final }]
      return renderToStaticMarkup(<ConversationPreview scenario={{ detail: { messages } }} openFeatures={allFeatures} onNotify={() => undefined} />)
    }
    const folded = draw('检查完毕', '\n')
    expect(folded).toContain('处理过程')
    expect(folded).not.toContain('检查完毕')
    expect(folded).toMatch(/<[^>]*data-reply-end="end"[^>]*hidden/)
    expect(draw(' ', '\n')).not.toContain('data-reply-end')
    expect(draw('检查完毕', '没有变动')).toMatch(/<time [^>]*data-reply-end="end">/)
  })

  it.each(['read-file', 'list-directory', 'search', 'web'] as const)('waits for the folded reply when %s ends the turn without another message', (kind) => {
    const first = { turnId: 'one', messageId: 'first', role: 'assistant', content: '正在核对', status: 'completed', createdAt: '2026-12-26T06:32:00.000Z' } as const
    const body = { ...first, messageId: 'body', content: '本轮的回答' }
    const step = { ...first, messageId: 'work', role: 'tool', content: '核对明细', activity: { activityId: 'read', kind, sequence: 1, status: 'completed' } } as const
    const draw = (messages: ChatMessageRecord[]) =>
      renderToStaticMarkup(<ConversationPreview scenario={{ detail: { messages } }} openFeatures={allFeatures} onNotify={() => undefined} />)
    const html = draw([first, body, step])
    expect(html).toContain('处理过程')
    expect(html).toMatch(/<span [^>]*data-reply-end="body"[^>]*hidden/)
    expect(html).not.toContain('data-reply-end="work"')
    expect(draw([step])).not.toContain('data-reply-end')
    expect(draw([{ ...body, turnId: 'earlier' }, step])).not.toContain('data-reply-end')
    expect(draw([{ ...body, content: ' \n' }, step])).not.toContain('data-reply-end')
    expect(draw([{ ...body, status: 'streaming' }, step])).not.toContain('data-reply-end')
    expect(draw([body, { ...step, activity: { ...step.activity, status: 'running' } }])).not.toContain('data-reply-end')
    expect(draw([body, { ...step, activity: { ...step.activity, kind: 'edit-file' } }])).not.toContain('data-reply-end')
  })

  it.each(['file list', 'customer decision'] as const)('requires the body before a final read even with a visible %s', (extra) => {
    const base = { turnId: 'one', status: 'completed', createdAt: '2026-12-26T06:32:00.000Z' } as const
    const reply: ChatMessageRecord = {
      ...base, messageId: 'reply', role: 'assistant', content: '核对结果',
      fileChanges: extra === 'file list' ? { turnId: base.turnId, items: [], totalCount: 0, complete: false } : undefined,
    }
    const messages: ChatMessageRecord[] = []
    if (extra === 'customer decision') messages.push({
      ...base, messageId: 'decision', role: 'tool', content: '', status: 'stopped',
      activity: { activityId: 'before', kind: 'command', sequence: 1, status: 'denied' },
    })
    messages.push(reply, {
      ...base, messageId: 'last', role: 'tool', content: '核对明细',
      activity: { activityId: 'read', kind: 'read-file', sequence: 2, status: 'completed' },
    })
    const html = renderToStaticMarkup(<ConversationPreview scenario={{ detail: { messages } }} openFeatures={allFeatures} onNotify={() => undefined} />)
    expect(html).not.toMatch(/<time [^>]*data-reply-end=/)
    expect(html).toMatch(/<span [^>]*data-reply-end="reply"[^>]*hidden/)
  })

  it.each([
    { scenario: questionScenarios.AI提问01_单选, actions: ['跳过', '提交'] },
    { scenario: conversationScenarios.对话状态12_批准运行命令, actions: ['拒绝', '允许一次'] },
    { scenario: conversationScenarios.对话状态41_计划待确认, actions: ['继续完善', '开始执行'] },
  ])('shows stop progress and disables $actions while a prompt is stopping', ({ scenario, actions }) => {
    const html = renderToStaticMarkup(<ConversationPreview scenario={{ ...scenario, detail: { ...scenario.detail, runState: 'stopping' } }} openFeatures={allFeatures} onNotify={() => undefined} />)
    const disabled = html.match(/<button[^>]* disabled=""[^>]*>.*?<\/button>/g) ?? []
    expect(disabled.map(button => button.replace(/<[^>]+>/g, ''))).toEqual(expect.arrayContaining(['正在停止', ...actions]))
    expect(html).not.toContain('正在提交')
  })

  it('shows only the relevant next step for a send blocked before dispatch', () => {
    const back = { label: '历史对话', onBack: () => undefined }
    for (const [code, customerMessage, actionHint, next, shown] of [
      ['PROVIDER_UNAVAILABLE', '请在星芒里重新安装 Codex。', 'install-tool', '去重新安装', 'Codex 需要重新安装'],
      ['TOOL_NOT_CONFIGURED', '当前账号没有可供这个工具使用的模型。', 'configure-tool', '重新读取模型', '消息未发送，请重新读取模型'],
      ['PROJECT_FOLDER_NOT_FOUND', '请重新选择这段对话的工作文件夹，再继续。', undefined, '重新选择文件夹', '请重新选择这段对话的工作文件夹，再继续。'],
    ] as const) {
      const outgoing = { text: '请继续', attachments: [], status: { kind: 'blocked', code, customerMessage, actionHint, retryable: false } } as const
      const html = renderToStaticMarkup(<ConversationPreview scenario={{ outgoing }} openFeatures={allFeatures} back={back} onNotify={() => undefined} />)
      expect(html).toContain(shown)
      expect(html).toContain(`>${next}</`)
      expect(html).not.toMatch(/服务暂时无响应|未完成配置|可能已改名|>配置<|>重试<|>重新发送</)
    }
  })

  it('lets the customer change models and explicitly retry a message rejected before dispatch', () => {
    const outgoing = { text: '保留这句', attachments: [], status: { kind: 'blocked', code: 'MODEL_UNAVAILABLE' } } as const
    const html = renderToStaticMarkup(<ConversationPreview scenario={{ outgoing }} openFeatures={allFeatures} onNotify={() => undefined} />)
    expect(html).toContain('>更换模型</')
    expect(html).toContain('>重试</')
    expect(html).not.toContain('>继续</')
  })

  it.each([true, false])('warns only when retrying a dispatched turn stopped before progress (standalone: %s)', (standalone) => {
    const user = { messageId: 'question', turnId: 't1', role: 'user', content: '写通知', createdAt: '2025-12-26T06:32:00.000Z', status: 'completed' } as const
    const back = standalone ? { label: '历史对话', onBack: () => undefined } : undefined
    function draw({ requestSent, hasProgress = false, lastStopRequestSent, historical }: { requestSent?: boolean; hasProgress?: boolean; lastStopRequestSent?: boolean; historical?: boolean }) {
      const stopped = { ...user, messageId: 't1:end', role: 'system', content: '', status: 'stopped', stopReason: 'user-stopped', hasProgress, requestSent } as const
      const messages = historical ? [user, stopped, { ...user, messageId: 'next', turnId: 't2' }] : [user, stopped]
      const scenario = { detail: { messages, lastStopRequestSent } }
      return renderToStaticMarkup(<ConversationPreview scenario={scenario} openFeatures={allFeatures} back={back} onNotify={() => undefined} />)
    }
    for (const html of [draw({ requestSent: true }), draw({ lastStopRequestSent: true })]) {
      expect(html).toContain('已停止，重试可能再次扣费')
      expect(html).toContain('>重试</')
      expect(html.match(/重试可能再次扣费/g)).toHaveLength(1)
    }
    for (const html of [draw({ requestSent: false }), draw({})]) {
      expect(html).toContain('>重试</')
      expect(html).not.toContain('重试可能再次扣费')
    }
    const working = draw({ requestSent: true, hasProgress: true })
    expect(working).toContain('>继续</')
    expect(working).not.toContain('重试可能再次扣费')
    expect(draw({ requestSent: true, historical: true })).not.toMatch(/>重试<|重试可能再次扣费/)
  })

  it.each([true, false])('warns before retrying a sent request after recharge (standalone: %s)', (standalone) => {
    function draw(requestSent: boolean | undefined, hasProgress: boolean, lastStopRequestSent?: boolean) {
      const user = { messageId: 'question', turnId: 't1', role: 'user', content: '写通知', createdAt: '2025-12-26T06:32:00.000Z', status: 'completed' } as const
      const answer = { ...user, messageId: 'answer', role: 'assistant', content: '', status: 'stopped', stopReason: 'insufficient-balance', hasProgress, requestSent } as const
      const scenario = { rechargedBalanceLabel: '$12.00', detail: { messages: [user, answer], lastStopRequestSent } }
      const back = standalone ? { label: '历史对话', onBack: () => undefined } : undefined
      return renderToStaticMarkup(<ConversationPreview scenario={scenario} openFeatures={allFeatures} back={back} onNotify={() => undefined} />)
    }
    for (const html of [draw(true, false), draw(undefined, false, true)]) {
      expect(html).toContain('充值成功，当前余额 $12.00')
      expect(html).toContain('>重试</')
      expect(html.match(/重试可能再次扣费/g)).toHaveLength(1)
    }
    const unsent = draw(false, false)
    expect(unsent).toContain('>重试</')
    expect(unsent).not.toContain('重试可能再次扣费')
    const working = draw(true, true)
    expect(working).toContain('>继续</')
    expect(working).not.toContain('重试可能再次扣费')
  })

  it('names only the model refused on this attempt, never the previous turn or next selection', () => {
    function notice(modelId?: string) {
      const outgoing = { text: '这次的问题', attachments: [], status: { kind: 'blocked', code: 'MODEL_UNAVAILABLE', modelId } } as const
      const scenario = { outgoing, detail: { modelId: 'GPT-6.2-Sol' }, selection: { modelId: 'GPT-6-Luna' } }
      return renderToStaticMarkup(<ConversationPreview scenario={scenario} openFeatures={allFeatures} onNotify={() => undefined} />)
    }
    expect(notice('GPT-6.1-Terra')).toContain('GPT-6.1-Terra 暂不可用')
    expect(notice('no-longer-listed')).toContain('>模型暂不可用<')
    expect(notice()).toContain('>模型暂不可用<')
  })

  it('offers only retry for an occupied code cell and no action while it is busy', () => {
    const outgoing = { text: '保留这句', attachments: [], status: { kind: 'blocked', code: 'CONVERSATION_IN_USE' } } as const
    const back = { label: '历史对话', onBack: () => undefined }
    const draw = (standalone: boolean) => renderToStaticMarkup(<ConversationPreview scenario={{ outgoing }} openFeatures={allFeatures} back={standalone ? back : undefined} onNotify={() => undefined} />)
    const page = draw(true)
    expect(page).toContain('新开一条接着聊')
    expect(page).toContain('重试')
    expect(page).not.toContain('重新发送')
    const cell = draw(false)
    expect(cell).toContain('保留这句')
    expect(cell).toContain('这段对话正在 Codex 里打开着')
    expect(cell).toContain('完全退出 Codex 后可以重试')
    expect(cell).toContain('>重试</')
    expect(cell).not.toMatch(/新开一条|重新发送|CONVERSATION_IN_USE/)
    const busy = renderToStaticMarkup(<ConversationPreview scenario={{ outgoing, detail: { runState: 'running' } }} openFeatures={allFeatures} onNotify={() => undefined} />)
    expect(busy).toContain('这段对话正在 Codex 里打开着')
    expect(busy).not.toMatch(/新开一条|重试|重新发送|CONVERSATION_IN_USE/)
  })

  it('puts the approval where the input was, and offers no way to allow an incomplete one', () => {
    const complete = render('对话状态12_批准运行命令')
    expect(complete).toContain('允许一次')
    expect(complete).not.toContain('<textarea')
    const incomplete = render('对话状态45_批准_内容不完整')
    expect(incomplete).toContain('拒绝')
    expect(incomplete).not.toContain('允许一次')
  })

  it('shows neither an input nor an empty conversation when reading fails', () => {
    const html = render('对话状态33_内容读取失败')
    expect(html).toContain('对话内容读取失败')
    expect(html).not.toContain('<textarea')
  })

  it('does not claim that nothing was changed while earlier messages are still unread', () => {
    const draw = (hasEarlier: boolean) => renderToStaticMarkup(<ConversationPreview scenario={{ workPanelOpen: true, detail: { historyPagination: { hasEarlier, nextBeforeMessageId: hasEarlier ? 'user' : null } } }} openFeatures={allFeatures} back={{ label: '历史对话', onBack: () => undefined }} onNotify={() => undefined} />)
    expect(draw(true)).toContain('较早的内容未显示')
    expect(draw(false)).not.toContain('conversation-panel')
  })

  it('lists changed files after an interruption too', () => {
    expect(render('对话状态23_网络中断')).toContain('已修改 4 个文件')
  })

  it('warns in both the turn and the panel when the only recorded edit is incomplete', () => {
    const fileChanges = { turnId: 't1', complete: false, items: [], totalCount: 0 }
    const reply = { messageId: 'answer', turnId: 't1', role: 'assistant', content: '', createdAt: '2025-12-26T06:32:00.000Z', status: 'completed', fileChanges } as const
    const html = renderToStaticMarkup(<ConversationPreview scenario={{ workPanelOpen: true, detail: { messages: [reply] } }}
      openFeatures={allFeatures} back={{ label: '历史对话', onBack: () => undefined }} onNotify={() => undefined} />)
    expect(html.match(/可能还有其他改动/g)).toHaveLength(2)
    expect(html).not.toContain('已修改 0 个文件')
    expect(html).not.toContain('查看改动')
  })
})

describe('what an AI wrote', () => {
  it('keeps HTML as text and loads no remote picture', () => {
    const html = markdown('<img src=x onerror=alert(1)> ![图](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
    expect(html).toContain('来自 example.com，未加载')
  })

  it('only turns web addresses into links', () => {
    expect(markdown('[a](https://example.com/x)')).toContain('href="https://example.com/x"')
    for (const url of ['javascript:alert(1)', 'file:///C:/x', 'mailto:a@example.com', 'xingmang://open', '../x', '//example.com']) expect(markdown(`[a](${url})`), url).not.toContain('<a')
  })

  it('folds long code of an old answer, but not code that is being written', () => {
    const code = `\`\`\`js\n${'x\n'.repeat(30)}\`\`\``
    expect(markdown(code)).toContain('展开全部 30 行')
    expect(markdown(code, true)).not.toContain('展开全部')
  })
})

describe('small texts', () => {
  it('writes durations and sizes the way people read them', () => {
    expect([undefined, 400, 8000, 72_000, 120_000, 3_660_000].map(formatDuration)).toEqual(['', '', '8 秒', '1 分 12 秒', '2 分', '1 小时 1 分'])
    expect([undefined, 12, 48 * 1024, 1.5 * 1024 * 1024].map(formatFileSize)).toEqual(['', '12 B', '48 KB', '1.5 MB'])
  })

  it('makes characters that could disguise a command visible', () => {
    expect(revealHidden('rm \u202egnp.exe\u200b')).toBe('rm \\u202egnp.exe\\u200b')
    expect(revealHidden('a\r\n\tb')).toBe('a\n\tb')
  })

  it('does not trip over a file named after an object property', () => {
    expect(iconForFile('x.constructor')).toBe('file-text')
    expect(iconForFile('.gitignore')).toBe('file-text')
  })
})
