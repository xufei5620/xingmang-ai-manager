import { describe, expect, it } from 'vitest'
import { composerProviders } from '../../fixtures/home'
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

  it('distinguishes DeepSeek project commands from edits that still need approval', () => {
    const deepseek = toComposerProvider(createFakeProvider('dsh', { permissionSupport: { supported: true, modes: ['ask', 'accept-edits', 'full-access'], defaultMode: 'ask' } }))
    expect(deepseek.permissions).toMatchObject([
      { id: 'ask', name: '每次询问', description: '修改文件和运行命令前需要确认' },
      { id: 'accept-edits', name: '接受编辑', description: '直接修改项目文件并运行命令，访问项目外的文件时需要确认（仅读取时可能不询问）' },
      { id: 'full-access', risky: true, description: '可直接读写本机文件和运行命令，无需确认' },
    ])
    expect(composerProviders.find(({ id }) => id === 'deepseek')?.permissions).toEqual(deepseek.permissions)
  })

  it('says that Codex changes and deletes project files without asking first', () => {
    const provider = toComposerProvider(createFakeProvider('codex', { permissionSupport: { supported: true, modes: ['ask', 'full-access'], defaultMode: 'ask' } }))
    expect(provider.permissions).toMatchObject([
      { id: 'ask', description: '可直接修改和删除项目文件，联网、修改项目外的文件或运行高风险命令通常需要确认。可能读到这台电脑上的其他文件' },
      { id: 'full-access', risky: true, description: '可直接读写本机文件、运行命令和联网，无需确认' },
    ])
    expect(composerProviders.find(({ id }) => id === 'codex')?.permissions).toEqual(provider.permissions)
  })

  it('keeps command approval specific to Claude edits and distinguishes automatic checks from planning', () => {
    const provider = toComposerProvider(createFakeProvider('claude', { permissionSupport: { supported: true, modes: ['ask', 'accept-edits', 'auto', 'full-access'], defaultMode: 'ask' } }))
    expect(provider.permissions).toMatchObject([
      { id: 'ask', description: '修改文件和运行命令前需要确认' },
      { id: 'accept-edits', description: '自动修改项目内和已授权的文件，修改其他文件或运行命令前需要确认' },
      { id: 'plan', description: '先制定计划，确认后执行' },
      { id: 'auto', description: '自动放行低风险操作，拦截高风险操作' },
      { id: 'full-access', risky: true, description: '可直接读写本机文件和运行命令，提问和计划仍需您确认' },
    ])
    expect(composerProviders.find(({ id }) => id === 'claude-code')?.permissions).toEqual(provider.permissions)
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

  it.each([['dsh', 'DeepSeek'], ['codex', 'Codex'], ['claude', 'Claude Code']])('keeps only the fixed network sign-in notice in the %s composer', (id, displayName) => {
    const message = '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。'
    const blocked = (unavailableReason: string) => {
      const provider = toComposerProvider(createFakeProvider(id, { displayName, availability: 'unavailable', models: [], unavailableReason }))
      return findSendBlock(provider, toSelection(provider, emptyChoice, null), [])
    }
    expect(blocked(message)).toBe(message)
    expect(blocked(message + ' private-portal')).toBe(displayName + ' 模型读取失败，请检查网络后重试。')
  })

  it('blocks sending to an AI that is not installed', () => {
    const missing = toComposerProvider(createFakeProvider('claude', { availability: 'not-installed', models: [] }))
    expect(missing).toMatchObject({ unavailable: true, stateLabel: '未安装' })
    expect(findSendBlock(missing, toSelection(missing, emptyChoice, null), [])).toMatch(/ 未安装$/)
    expect(findSendBlock({ ...missing, stateLabel: '暂不可用' }, toSelection(missing, emptyChoice, null), [])).toMatch(/ 暂无可用模型$/)
  })

  it.each([
    ['codex', '当前账号没有可供这个工具使用的模型。', 'Codex 暂无可用模型'],
    ['claude', '当前账号与这个工具没有共同可用的模型。', '暂无可用模型'],
    ['dsh', '当前无法确认 DeepSeek 模型的付款分组，请重新选择可用模型。', '付款分组'],
  ])('keeps the model restriction for %s available to the composer and its reload button', (id, unavailableReason, shown) => {
    const provider = toComposerProvider(createFakeProvider(id, { availability: 'not-configured', models: [], unavailableReason }))
    expect(provider.modelReadFailure).toContain(shown)
    expect(findSendBlock(provider, toSelection(provider, full, null), [])).toBe(provider.modelReadFailure)
    expect(provider.installable).toBeUndefined()
  })

  it('keeps a failed model lookup distinct from an empty account and a missing tool', () => {
    const reason = '设备当前未连接网络，请先连接网络后重试。'
    const offline = toComposerProvider(createFakeProvider('codex', { availability: 'unavailable', models: [], unavailableReason: reason }))
    expect(findSendBlock(offline, toSelection(offline, full, null), [])).toContain(reason)
    expect(findSendBlock(offline, toSelection(offline, full, null), [])).not.toContain('暂无可用模型')
    const empty = toComposerProvider(createFakeProvider('codex', { availability: 'not-configured', models: [] }))
    expect(findSendBlock(empty, toSelection(empty, full, null), [])).toBe('Codex 暂无可用模型')
  })

  it('keeps known recovery steps on an empty catalog without displaying arbitrary details', () => {
    function reason(unavailableReason: string) {
      const provider = toComposerProvider(createFakeProvider('codex', { availability: 'unavailable', models: [], unavailableReason }))
      return findSendBlock(provider, toSelection(provider, full, null), [])
    }
    expect(reason('请在星芒里重新安装 Codex。')).toContain('重新安装 Codex')
    expect(reason('当前账号的密钥已失效，重新发送后将自动更换新密钥')).toContain('密钥已失效')
    expect(reason('当前账号的密钥已失效，重新发送后将自动更换新密钥')).not.toContain('重新发送')
    expect(reason('请在星芒里重新安装 Codex。private')).not.toMatch(/重新安装|private/)
  })
})
