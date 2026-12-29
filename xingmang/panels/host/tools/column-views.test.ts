import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatBridgeService, type ChatToolColumnPreferences } from '../../../core/index'
import { settle } from '../fake-bridge'
import { createToolColumnViews } from './column-views'

function open(saved: Record<string, ChatToolColumnPreferences>) {
  const getToolColumnPreferences = vi.fn<ChatBridgeService['getToolColumnPreferences']>(async ({ providerId }) => uiOk(saved[providerId] ?? { collapsed: false, order: 'project' }))
  const updateToolColumnPreferences = vi.fn<ChatBridgeService['updateToolColumnPreferences']>(async ({ providerId }) => uiOk(saved[providerId]))
  return { views: createToolColumnViews({ getToolColumnPreferences, updateToolColumnPreferences }), getToolColumnPreferences, updateToolColumnPreferences }
}

describe('how the column of each tool looks', () => {
  it('reads each tool once, and changes and saves only what the customer changed there', async () => {
    const { views, getToolColumnPreferences, updateToolColumnPreferences } = open({ codex: { collapsed: true, order: 'time' } })
    for (const id of ['codex', 'claude', 'codex']) void views.load(id)
    await settle()
    expect(getToolColumnPreferences).toHaveBeenCalledTimes(2)
    expect(views.getState()).toEqual({ codex: { collapsed: true, order: 'time' }, claude: { collapsed: false, order: 'project' } })
    views.change('codex', { collapsed: false })
    expect(views.getState()).toEqual({ codex: { collapsed: false, order: 'time' }, claude: { collapsed: false, order: 'project' } })
    expect(updateToolColumnPreferences.mock.calls).toEqual([[{ providerId: 'codex', collapsed: false }]])
  })

  it('does not undo what the customer changed before the saved one was read', async () => {
    const { views } = open({ codex: { collapsed: true, order: 'time' } })
    void views.load('codex')
    views.change('codex', { order: 'project' })
    await settle()
    expect(views.getState().codex).toEqual({ collapsed: true, order: 'project' })
  })

  it('reads again after a failure and never bothers the customer about one', async () => {
    const { views, getToolColumnPreferences, updateToolColumnPreferences } = open({ codex: { collapsed: true, order: 'time' } })
    getToolColumnPreferences.mockResolvedValueOnce(uiErr('CONVERSATION_RECORDS_UNREADABLE', '读不出来')).mockRejectedValueOnce(new Error('gone'))
    updateToolColumnPreferences.mockRejectedValue(new Error('gone'))
    await views.load('codex')
    await views.load('codex')
    expect(views.getState().codex).toBeUndefined()
    await views.load('codex')
    expect(views.getState().codex).toEqual({ collapsed: true, order: 'time' })
    views.change('codex', { collapsed: false })
    await settle()
    expect(views.getState().codex?.collapsed).toBe(false)
  })
})
