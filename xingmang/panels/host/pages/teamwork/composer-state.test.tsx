import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { describeComposer } from './composer-state'
import { TeamworkComposer } from './TeamworkComposer'

function render(change: Partial<TeamworkSnapshot>, text = ''): string {
  const snapshot = { coordinatorProviderId: 'claude', providers: [{ providerId: 'claude', displayName: 'Claude Code' }], ...change } as TeamworkSnapshot
  return renderToStaticMarkup(<TeamworkComposer {...describeComposer(snapshot)} text={text} onTextChange={() => undefined} onPasteFiles={() => undefined} onSend={() => undefined} onStop={() => undefined} />)
}

describe('teamwork composer', () => {
  it('offers to stop a reply that was asked for after everything was done, even with text already typed', () => {
    for (const text of ['', '再加一列']) {
      const page = render({ status: 'completed', coordinatorBusy: true }, text)
      expect(page).toContain('aria-label="停止"')
      expect(page).not.toContain('aria-label="发送"')
    }
    expect(render({ status: 'completed', coordinatorBusy: true }, '再加一列')).toContain('Claude Code 正在处理，请稍后发送')
  })

  it('goes back to sending once the reply is over', () => {
    const page = render({ status: 'completed', coordinatorBusy: false }, '再加一列')
    expect(page).toContain('aria-label="发送"')
    expect(page).not.toContain('disabled')
    expect(page).not.toContain('aria-label="停止"')
  })

  it('still lets the customer write while the tasks are running', () => {
    expect(render({ status: 'running', coordinatorBusy: false }, '再加一列')).toContain('aria-label="发送"')
    expect(render({ status: 'running', coordinatorBusy: false })).toContain('aria-label="停止"')
  })
})
