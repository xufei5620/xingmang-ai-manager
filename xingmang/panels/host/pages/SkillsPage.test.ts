import { describe, expect, it, vi } from 'vitest'
import type { SkillItem, SkillsDomainEvent, SkillsOverview } from '../../../core/skills-contract'
import { connectServer, sendSkillAction, toExtensionItem, toExtensionsState, watchSkills } from './SkillsPage'

const item: SkillItem = {
  id: 'plugin:1', kind: 'plugin', name: 'GitHub', summary: '说明', catalogId: 'github', category: 'development', publisher: 'GitHub 官方',
  abilities: [], caution: '请留意', needsFolder: false, addsTo: ['Codex'], installs: [], busy: false,
}
const overview: SkillsOverview = { ready: true, items: [item], problems: ['Codex 的插件没有读全'], hasTools: true }

describe('skills host page', () => {
  it('explains home chat support only after a custom server was connected', async () => {
    const notify = vi.fn()
    const connection = { name: 'shop', url: 'https://mcp.example.test/' }
    await connectServer({ connectServer: async () => { throw new Error('EPERM') } }, connection, notify)
    expect(notify).not.toHaveBeenCalled()
    await connectServer({ connectServer: async () => ({ ok: true, data: { connected: true } }) }, connection, notify)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('已连接'))
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Claude Code 不使用这里的外部服务'))
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Codex 按自身设置连接'))
  })

  it('recommends only catalog entries and gives the customer\'s own ones a plain icon', () => {
    expect(toExtensionItem(item)).toMatchObject({ listed: true, art: { kind: 'logo' }, examples: [] })
    expect(toExtensionItem({ ...item, catalogId: null })).toMatchObject({ listed: false, art: { kind: 'icon', icon: 'puzzle' } })
    expect(toExtensionItem({ ...item, catalogId: null, kind: 'skill' })).toMatchObject({ art: { icon: 'wand-sparkles' } })
    expect(toExtensionItem({ ...item, catalogId: 'something-new' })).toMatchObject({ listed: true, art: { icon: 'puzzle' } })
  })

  it('does not call an unread list empty', () => {
    expect(toExtensionsState(null, null)).toEqual({ status: 'loading' })
    expect(toExtensionsState({ ...overview, ready: false, items: [] }, null)).toEqual({ status: 'loading' })
    expect(toExtensionsState(null, '读不到')).toEqual({ status: 'failed', message: '读不到' })
    expect(toExtensionsState(overview, null)).toMatchObject({ status: 'ready', problems: ['Codex 的插件没有读全'], bundles: [] })
  })

  it('keeps the current list and problems visible during a reread', () => {
    expect(toExtensionsState({ ...overview, refreshing: true }, null)).toMatchObject({
      status: 'ready', refreshing: true, items: [{ name: 'GitHub' }], problems: overview.problems,
    })
    expect(toExtensionsState(overview, null, true)).toMatchObject({ status: 'ready', refreshing: true })
    expect(toExtensionsState(overview, null)).not.toMatchObject({ refreshing: true })
  })

  it('names the skills page on an initial read failure', async () => {
    const onError = vi.fn()
    const stop = watchSkills({
      getOverview: async () => { throw new Error('EPERM') },
      subscribe: () => vi.fn(),
    }, vi.fn(), onError, vi.fn())
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
    stop()
    expect(onError).toHaveBeenCalledWith('技能插件暂时读不到，请重新读取')
  })

  it('prefers what it heard over a slower first read, and stops after it is closed', async () => {
    let listener: (event: SkillsDomainEvent) => void = () => undefined
    const unsubscribe = vi.fn()
    let answer: (value: unknown) => void = () => undefined
    const api = {
      getOverview: vi.fn(() => new Promise<never>((resolve) => { answer = resolve as never })),
      subscribe: (next: typeof listener) => { listener = next; return unsubscribe },
    }
    const seen: SkillsOverview[] = []
    const said: string[] = []
    const stop = watchSkills(api, (next) => seen.push(next), () => said.push('error'), (message) => said.push(message))
    listener({ type: 'changed', overview })
    listener({ type: 'finished', ok: true, message: '已添加' })
    answer({ ok: true, data: { ...overview, items: [] } })
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([overview])
    expect(said).toEqual(['已添加'])
    stop()
    listener({ type: 'finished', ok: true, message: '晚到的' })
    expect(said).toEqual(['已添加'])
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('says why at once when a request was refused, and never shows a raw error', async () => {
    const notify = vi.fn()
    await sendSkillAction(async () => ({ ok: true }), notify)
    expect(notify).not.toHaveBeenCalled()
    await sendSkillAction(async () => ({ ok: false, error: { customerMessage: '这一项还在处理，请稍等' } }), notify)
    await sendSkillAction(async () => { throw new Error('EPERM') }, notify)
    expect(notify.mock.calls.map(([text]) => text)).toEqual(['这一项还在处理，请稍等', '没有做成，请稍后再试'])
    const connection = { name: 'shop', url: 'https://mcp.example.test/' }
    expect(await connectServer({ connectServer: async () => ({ ok: true, data: { connected: true } }) }, connection)).toBeNull()
    expect(await connectServer({ connectServer: async () => { throw new Error('EPERM') } }, connection)).toBe('没有连接成功，请核对名称和地址')
  })
})
