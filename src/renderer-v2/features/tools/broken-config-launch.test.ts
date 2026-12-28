import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { brokenConfigDetails, type BrokenConfig } from './model'
import { brokenConfigLaunchMessages, isBrokenConfigLaunchMessage } from './broken-config-launch'
import { presentOperationFailure } from '../../operation-error'
import { useToolLaunch } from './useToolLaunch'

describe('broken config launch messages', () => {
  it('stops the Grok launch before checking models and offers repair even with a valid official login', async () => {
    const installed = { installed: true }
    const blank = { hasApiKey: false, matchesRelay: false, actualBaseUrl: '', model: '', exists: true }
    const grok = { ...blank, grokLoginMode: 'oidc', configBroken: true }
    const snapshot = {
      system: { clis: { grok: installed, codex: installed, claude: installed } },
      platform: { codexDesktop: { launch: false } },
      config: { providers: { grok, codex: blank, claude: blank } },
    }
    const checkModels = vi.fn(async () => ({ status: 'skipped' }))
    const openToolConfig = vi.fn()
    let actions!: ReturnType<typeof useToolLaunch>
    function Probe() {
      actions = useToolLaunch({
        toolbox: { snapshot },
        toolsApi: { readConfig: async () => snapshot.config, checkModels },
        mounted: { current: true }, accountBootstrapRef: { current: null }, openToolConfig,
      } as unknown as Parameters<typeof useToolLaunch>[0])
      return null
    }
    renderToStaticMarkup(createElement(Probe))
    const message = 'Grok CLI 无法读取此配置，打开时将报错。'
    await expect(actions.prepareToolLaunch('grok', () => true)).rejects.toThrow(message)
    expect(checkModels).not.toHaveBeenCalled()
    expect(openToolConfig).not.toHaveBeenCalled()
    expect(presentOperationFailure({ message })).toMatchObject({ key: 'configBroken', actions: [{ id: 'repairConfig', label: '立即修复' }, { id: 'support' }] })
  })

  // 这几句是首页那行小字的前半句（yoyo 2026-10-06 定的原话），两边改字要一起改。
  it('reuses the first sentence of the home card line for every broken file', () => {
    for (const broken of Object.keys(brokenConfigDetails) as BrokenConfig[]) {
      expect(brokenConfigDetails[broken].startsWith(brokenConfigLaunchMessages[broken])).toBe(true)
    }
  })

  it('is recognised only word for word, so the error dialog offers 修好它 for exactly these', () => {
    for (const message of Object.values(brokenConfigLaunchMessages)) {
      expect(isBrokenConfigLaunchMessage(message)).toBe(true)
      expect(presentOperationFailure({ message })).toMatchObject({ key: 'configBroken', title: '配置文件已损坏', actions: [{ id: 'repairConfig', label: '立即修复' }, { id: 'support', label: '联系客服' }] })
    }
    expect(isBrokenConfigLaunchMessage('请先确认账号连接，再打开工具。')).toBe(false)
    expect(isBrokenConfigLaunchMessage(`前面还有话。${brokenConfigLaunchMessages.codexConfig}`)).toBe(false)
    expect(presentOperationFailure({ message: '请先确认账号连接，再打开工具。' })?.key).not.toBe('configBroken')
  })
})
