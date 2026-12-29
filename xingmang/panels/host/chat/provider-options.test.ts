import { describe, expect, it } from 'vitest'
import { findSendBlock } from '../../pages/home/composer-state'
import { createFakeProvider } from '../fake-bridge'
import { applySelectionChange, diffChoice, emptyChoice, settleChoice, toComposerProvider, toExplicitOptions, toSelection } from './provider-options'

const codex = toComposerProvider(createFakeProvider('codex'))
const claude = toComposerProvider(createFakeProvider('claude'))
const full = { modelId: 'codex-large', reasoningEffort: 'high', permissionMode: 'full-access', interactionMode: 'default', fastMode: null } as const

describe('provider options', () => {
  it('only ever falls back to asking every time when a permission is gone', () => {
    const limited = toComposerProvider(createFakeProvider('codex', { permissionSupport: { supported: true, modes: ['ask', 'auto'], defaultMode: 'auto' } } as never))
    expect(settleChoice(limited, full).permissionMode).toBe('ask')
    const withoutAsk = toComposerProvider(createFakeProvider('codex', { permissionSupport: { supported: true, modes: ['auto'], defaultMode: 'auto' } } as never))
    const settled = settleChoice(withoutAsk, full)
    expect(settled.permissionMode).toBeNull()
    expect(findSendBlock(withoutAsk, toSelection(withoutAsk, settled, null), [])).toBe('请选择权限后再发送')
  })

  it('says that Codex changes and deletes project files without asking first', () => {
    const codex = toComposerProvider(createFakeProvider('codex', { permissionSupport: { supported: true, modes: ['ask'], defaultMode: 'ask' } } as never))
    expect(codex.permissions.map(({ description }) => description)).toEqual(['可直接修改和删除项目文件，联网或访问外部文件时需要确认'])
  })

  it('keeps the permission while Claude Code is planning', () => {
    const planning = applySelectionChange(claude, settleChoice(claude, { ...emptyChoice, modelId: 'claude-large', permissionMode: 'auto' }), { permissionId: 'plan' })
    expect(planning).toMatchObject({ permissionMode: 'auto', interactionMode: 'plan' })
    expect(toSelection(claude, planning, null)).toMatchObject({ permissionId: 'plan', planMode: false })
    expect(applySelectionChange(claude, planning, { permissionId: 'ask' })).toMatchObject({ permissionMode: 'ask', interactionMode: 'default' })
  })

  it('turns planning on for Codex with its own switch', () => {
    const planning = applySelectionChange(codex, settleChoice(codex, full), { planMode: true })
    expect(toSelection(codex, planning, null)).toMatchObject({ permissionId: 'full-access', planMode: true })
  })

  it('writes only what is chosen and only what changed', () => {
    expect(toExplicitOptions(emptyChoice)).toEqual({})
    expect(diffChoice(full, { ...full, permissionMode: 'ask' })).toEqual({ permissionMode: 'ask' })
  })

  it('blocks sending to an AI that is not installed', () => {
    const missing = toComposerProvider(createFakeProvider('claude', { availability: 'not-installed', models: [] }))
    expect(missing).toMatchObject({ unavailable: true, stateLabel: '未安装' })
    expect(findSendBlock(missing, toSelection(missing, emptyChoice, null), [])).toMatch(/ 未安装$/)
    expect(findSendBlock({ ...missing, stateLabel: '暂不可用' }, toSelection(missing, emptyChoice, null), [])).toMatch(/ 暂无可用模型$/)
  })

  it('keeps a failed model lookup distinct from an empty account and a missing tool', () => {
    const reason = '设备当前未连接网络，请先连接网络后重试。'
    const offline = toComposerProvider(createFakeProvider('codex', { availability: 'unavailable', models: [], unavailableReason: reason }))
    expect(findSendBlock(offline, toSelection(offline, full, null), [])).toContain(reason)
    expect(findSendBlock(offline, toSelection(offline, full, null), [])).not.toContain('暂无可用模型')
    const empty = toComposerProvider(createFakeProvider('codex', { availability: 'not-configured', models: [] }))
    expect(findSendBlock(empty, toSelection(empty, full, null), [])).toBe('Codex 暂无可用模型')
  })
})
