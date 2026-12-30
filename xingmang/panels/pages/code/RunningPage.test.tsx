import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { codeTools } from '../../fixtures/code'
import { RunningPage } from './RunningPage'

function draw(detail: string, hasProgress?: boolean) {
  const noop = () => undefined
  return renderToStaticMarkup(<RunningPage
    back={{ label: '首页', onBack: noop }} capabilities={{}} tools={codeTools} projects={[]} defaultView="chat"
    onNewWindow={noop} onMoreTools={noop} onOpenSection={noop} onOpenProject={noop} onOpenConversation={noop}
    onOpenWork={noop} onStop={noop} onContinue={noop} onDeny={noop}
    works={[{ id: 'w', conversationId: 'c', toolId: 'codex', title: '改首页', projectName: '网站', state: 'failed', detail, hasProgress }]}
  />)
}

describe('running work from saved conversations', () => {
  it.each([
    '对话密钥（尾号 X7a9）的每日限额已用完，下一周期开始时自动恢复。',
    '对话密钥的剩余额度不足以支付本次请求，请调高上限。',
    '没有生效的订阅，请检查订阅或调整扣费顺序。',
    '订阅的每周限额已用完，下一周期开始时自动恢复。',
    '订阅额度暂不可用，请检查订阅或调整扣费顺序。',
    '这个模型暂时用不了，换一个模型试试',
  ])('opens the reason for %s even on an old card with progress', detail => {
    for (const progress of [false, true, undefined]) {
      const html = draw(detail, progress)
      expect(html).toContain('>查看原因<')
      expect(html).not.toMatch(/>继续<|>重试</)
    }
  })

  it('keeps the normal controls for a network failure', () => {
    expect(draw('网络中断', false)).toContain('>重试<')
    expect(draw('网络中断', true)).toContain('>继续<')
    expect(draw('网络中断')).toContain('>查看对话<')
  })
})
