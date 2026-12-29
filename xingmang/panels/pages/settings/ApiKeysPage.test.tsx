import type { ComponentProps, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ApiKeysPage, DisableKeyDialog, groupAccessKeys, type AccessKeySummary } from './ApiKeysPage'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

function entry(name: string, fields: Partial<AccessKeySummary> = {}): AccessKeySummary {
  return { id: name, name, tail: '', enabled: true, ...fields }
}

function draw(keys: readonly AccessKeySummary[], overrides: Partial<ComponentProps<typeof ApiKeysPage>> = {}) {
  const unused = vi.fn()
  return renderToStaticMarkup(<ApiKeysPage keys={keys} modelScopes={null} onReload={unused} onCreate={unused}
    onCopySecret={unused} onCopyAddress={unused} onTest={unused} onEnable={unused} onDisable={unused}
    onDelete={unused} {...overrides} />)
}

const localUse = { consumers: ['Codex', 'Claude Code'], automatic: true }
const automatic = { consumers: [], automatic: true }

describe('API key groups', () => {
  it('lists each local consumer and keeps automatic keys on other devices distinct from local ones', () => {
    const html = draw([
      entry('别处', { usage: automatic }),
      entry('本机', { usage: localUse }),
      entry('手动创建', { usage: { consumers: [], automatic: false } }),
    ])
    expect(html).toMatch(/aria-expanded="true"[^>]*>.*?这台电脑在用的.*?本机.*?Codex、Claude Code.*?其他.*?别处/s)
    expect(html.match(/星芒自动创建，可能是另一台电脑在用/g)).toHaveLength(1)
    expect(html).not.toMatch(/停用和过期的|没人在用|显示全部/)
  })

  it('counts disabled, expired and exhausted entries together and respects saved disclosure choices', () => {
    const keys = [
      entry('工作', { usage: localUse }),
      entry('旧电脑', { enabled: false }),
      entry('临时', { enabled: false, stoppedReason: 'expired', usage: automatic }),
      entry('原来在用', { enabled: false, stoppedReason: 'exhausted', usage: localUse }),
    ]
    const initial = draw(keys)
    expect(initial).toMatch(/aria-expanded="false"[^>]*>.*?停用和过期的.*?3 把/s)
    expect(initial).not.toMatch(/旧电脑|临时|原来在用|其他/)
    const saved = draw(keys, { expandedGroups: { local: false, other: false, stopped: true } })
    expect(saved).not.toMatch(/工作|可能是另一台电脑在用/)
    expect(saved).toMatch(/已停用.*已到期.*额度已用完/s)
    expect(saved).toContain('启用 旧电脑')
    expect(saved).not.toMatch(/启用 临时|启用 原来在用/)
  })

  it('shows the five newest other keys without changing the source order or treating a partial list as complete', () => {
    const keys = [
      entry('缺失时间', { createdAt: null }),
      entry('日期损坏', { createdAt: 'invalid' }),
      ...[5, 1, 4, 2, 6, 3].map((day) => entry(`记录${day}`, { createdAt: `2026-12-0${day}T00:00:00Z` })),
    ]
    const html = draw(keys, { note: '仅显示前 8 个' })
    expect(html).toMatch(/其他.*已读取 8 把.*记录6.*记录5.*记录4.*记录3.*记录2.*显示全部/s)
    expect(html).not.toMatch(/记录1|日期损坏|缺失时间|这台电脑在用的|停用和过期的/)
    expect(html).toContain('仅显示前 8 个')
    expect(keys[0].name).toBe('缺失时间')
  })

  it('offers search only above ten entries regardless of disclosure and preview limits', () => {
    const keys = Array.from({ length: 10 }, (_, i) => entry(`第${i}把`))
    expect(draw(keys)).not.toContain('搜索名称或尾号')
    expect(draw([...keys, entry('停用', { enabled: false })])).toContain('搜索名称或尾号')
  })

  it('temporarily opens the stopped group when arriving from chat without saving that choice', () => {
    const keys = [entry('本机', { usage: localUse }), entry('别处'), entry('对话', { enabled: false })]
    const saved = { local: true, other: true, stopped: false }
    const remember = vi.fn()
    const html = draw(keys, { expandedGroups: saved, onExpandedGroupsChange: remember, showStoppedInitially: true })
    expect(html).toContain('启用 对话')
    expect(html).not.toMatch(/本机 的接入信息|别处 的接入信息/)
    expect(remember).not.toHaveBeenCalled()
    expect(draw(keys, { expandedGroups: saved })).not.toContain('启用 对话')
  })

  it('keeps the original name searchable without inferring automatic creation from its prefix', () => {
    const keys = [entry('xingmang-desktop-codex'), entry('xingmang-chat-team', { usage: localUse })]
    const html = draw(keys)
    expect(html).toContain('xingmang-desktop-codex')
    expect(draw([keys[0]])).not.toContain('星芒自动创建')
    expect(html.match(/星芒自动创建/g)).toHaveLength(1)
    expect(html).toContain('星芒自动创建，用于 Codex、Claude Code')
    expect(html).toContain('xingmang-chat-team 的接入信息')
    expect(groupAccessKeys(keys, 'Desktop-CODEX').other).toEqual([keys[0]])
    expect(groupAccessKeys(keys, 'chat-TEAM').local).toEqual([keys[1]])
  })

  it('finds hidden and stopped keys by name or tail, never by id, consumer or quota', () => {
    const keys = [
      ...Array.from({ length: 5 }, (_, i) => entry(`最近${i}`)),
      entry('Client', { tail: 'bEef', id: 'private-id' }),
      entry('旧设备', { enabled: false, tail: 'BEEF' }),
      entry('本机', { usage: localUse, usedLabel: '1.99' }),
    ]
    expect(groupAccessKeys(keys, '  BEe ').other).toEqual([keys[5]])
    expect(groupAccessKeys(keys, 'eef').stopped).toEqual([keys[6]])
    expect(groupAccessKeys(keys, 'lIeN').other).toEqual([keys[5]])
    expect(groupAccessKeys(keys, '旧设').stopped).toEqual([keys[6]])
    for (const hidden of ['private-id', 'Codex', '1.99']) {
      expect(groupAccessKeys(keys, hidden)).toEqual({ local: [], other: [], stopped: [] })
    }
    expect(groupAccessKeys(keys, '  ').other).toEqual(keys.slice(0, 6))
  })
})

describe('disable confirmation', () => {
  it.each(['首页对话（GPT 模型）', 'AI 对话与画布'])('warns about interrupted chat and preserved limits before disabling %s', (consumer) => {
    const key = entry('聊天', { usage: { consumers: ['Codex', consumer], automatic: true } })
    const html = renderToStaticMarkup(<DisableKeyDialog entry={key} onDisable={vi.fn()} onClose={vi.fn()} />)
    expect(html).toContain(`Codex、${consumer}`)
    expect(html).toMatch(/对话将暂停.*不会自动换.*保留.*额度.*有效期/s)
  })

  it('identifies the key and every affected local tool before asking, with cancellation focused', () => {
    const onDisable = vi.fn()
    const key = entry('工作', { usage: localUse, tail: 'f003' })
    const html = renderToStaticMarkup(<DisableKeyDialog entry={key} onDisable={onDisable} onClose={vi.fn()} />)
    expect(html).toContain('工作（尾号 f003）')
    expect(html).toContain('Codex、Claude Code')
    expect(html).toMatch(/data-autofocus[^>]*>取消<\/button>.*确认停用/s)
    expect(onDisable).not.toHaveBeenCalled()
  })

  it('warns about software on other computers even when no local consumer is known', () => {
    const key = entry('外部工具', { usage: automatic })
    const html = renderToStaticMarkup(<DisableKeyDialog entry={key} onDisable={vi.fn()} onClose={vi.fn()} />)
    expect(html).toMatch(/使用这把密钥的软件.*其他电脑/s)
    expect(html).not.toMatch(/没人在用|尾号/)
  })
})
