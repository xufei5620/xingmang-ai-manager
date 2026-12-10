import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  antigravityDefaultModel,
  antigravityGatewayVariableNames,
  antigravityImageModels,
  antigravityOfficialModels,
  antigravityOrchestratorModel,
  buildAntigravityGatewayEnvironment,
  buildAntigravityModelMenu,
  normalizeAntigravityGatewayUrl,
} from './antigravity-gateway'
import { isCliModelName } from './cli-model-defaults'
import { relayProviderBaseUrls } from './relay-sites'

const key = 'sk-0123456789abcdefABCDEF'

describe('buildAntigravityModelMenu', () => {
  // The Gemini group listing behind yoyo's 2026-12-04 screenshot, as parseModelIds sorts it.
  const screenshotListing = [
    'gemini-3-flash', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.1-pro-high',
    'gemini-3.1-pro-low', 'gemini-3.1-pro-max', 'gemini-3.1-pro-medium', 'gemini-3.1-pro-preview', 'gemini-3.5-flash',
    'gemini-3.5-flash-lite', 'gemini-3.7-flash', 'gemini-3.7-flash-max', 'gemini-3.8-flash', 'gemini-3.8-flash-max',
    'gemini-4-argon', 'gemini-4-argon-max', 'gemini-4-carbon', 'gemini-4-carbon-max', 'gemini-4-hydrogen',
    'gemini-4-hydrogen-max', 'gemini-4-neon', 'gemini-4-neon-max',
  ]

  it('keeps the three official models in the official order with Gemini 4 Neon first, then the orchestrator', () => {
    expect(buildAntigravityModelMenu(screenshotListing))
      .toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator'])
  })

  it('defaults to Gemini 4 Neon like the official menu', () => {
    expect(antigravityDefaultModel).toBe('gemini-4-neon')
    expect(antigravityOfficialModels[0]).toBe(antigravityDefaultModel)
  })

  it('drops the orchestrator and leads with Carbon once the group stops listing Gemini 4 Neon', () => {
    expect(buildAntigravityModelMenu(screenshotListing.filter((model) => model !== 'gemini-4-neon')))
      .toEqual(['gemini-4-carbon', 'gemini-4-hydrogen'])
  })

  it('offers the orchestrator only when both its planner and its executor are listed', () => {
    expect(buildAntigravityModelMenu(['gemini-4-neon', 'gemini-4-carbon'])).toEqual(['gemini-4-neon', 'gemini-4-carbon'])
    expect(buildAntigravityModelMenu(['gemini-4-hydrogen', 'gemini-4-neon'])).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', antigravityOrchestratorModel])
  })

  it('rebuilds a menu it wrote earlier unchanged, as following a line change does', () => {
    const written = buildAntigravityModelMenu(screenshotListing)
    expect(buildAntigravityModelMenu(written)).toEqual(written)
  })

  it('adds one built-in image model after the chat models when the group lists one', () => {
    expect(buildAntigravityModelMenu([...screenshotListing, 'gemini-3.1-flash-image']))
      .toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator', 'gemini-3.1-flash-image'])
    expect(buildAntigravityModelMenu(['gemini-4-carbon', 'gemini-3-pro-image'])).toEqual(['gemini-4-carbon', 'gemini-3-pro-image'])
  })

  it('offers only the first image model in its own order however many the group lists', () => {
    expect(buildAntigravityModelMenu(['gemini-2.5-flash-image', 'gemini-3-pro-image', 'gemini-3.1-flash-image', 'gemini-4-neon']))
      .toEqual(['gemini-4-neon', 'gemini-3.1-flash-image'])
    expect(buildAntigravityModelMenu(['gemini-2.5-flash-image', 'gemini-3-pro-image', 'gemini-4-neon']))
      .toEqual(['gemini-4-neon', 'gemini-3-pro-image'])
  })

  it('leaves out image model names Antigravity would show as chat models instead', () => {
    expect(buildAntigravityModelMenu([...screenshotListing, 'nano-banana-pro-preview', 'gemini-nano-banana-2.1', 'gemini-nano-banana-3', 'nano-banana-3', 'nano-banana-pro']))
      .toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator'])
  })

  it('keeps the image model when it rebuilds a menu it wrote, as following a line change does', () => {
    const written = buildAntigravityModelMenu([...screenshotListing, 'gemini-3.1-flash-image'])
    expect(buildAntigravityModelMenu(written)).toEqual(written)
  })

  it('falls back to every listed model when none of them is on the official menu', () => {
    expect(buildAntigravityModelMenu(['gemini-ultra-high', 'gemini-ultra'])).toEqual(['gemini-ultra-high', 'gemini-ultra'])
    expect(buildAntigravityModelMenu(['gemini-3.8-flash', 'gemini-4-argon-high'])).toEqual(['gemini-3.8-flash', 'gemini-4-argon-high'])
  })

  it('drops repeats and names that cannot sit in a comma separated list', () => {
    expect(buildAntigravityModelMenu([' gemini-4-carbon ', 'gemini-4-carbon', 'a,b', 'two words', '"quoted"', '', 'gemini-4-neon']))
      .toEqual(['gemini-4-neon', 'gemini-4-carbon'])
    expect(buildAntigravityModelMenu(['x,y', 'only-unofficial', ' only-unofficial'])).toEqual(['only-unofficial'])
  })
})

describe('normalizeAntigravityGatewayUrl', () => {
  it('accepts the Gemini address of every line of both account sites', () => {
    for (const siteId of ['solov', 'solov-api']) {
      for (const endpointId of ['primary', 'direct'] as const) {
        const url = relayProviderBaseUrls(siteId, endpointId).gemini
        expect(normalizeAntigravityGatewayUrl(url)).toBe(url)
        expect(normalizeAntigravityGatewayUrl(`${url}/`)).toBe(url)
      }
    }
  })

  it.each([
    ['plain http', 'http://xm.solov.cc'],
    ['a path', 'https://xm.solov.cc/v1'],
    ['a query', 'https://xm.solov.cc/?key=1'],
    ['a fragment', 'https://xm.solov.cc/#x'],
    ['credentials', 'https://user:pass@xm.solov.cc'],
    ['a host that is not a relay line', 'https://xm.solov.cc.evil.com'],
    ['a retired alias', 'https://38.147.105.28:8443'],
    ['no URL at all', 'xm.solov.cc'],
  ])('refuses %s', (_name, value) => {
    expect(() => normalizeAntigravityGatewayUrl(value)).toThrow('连接地址无效，未修改 Antigravity 的设置')
  })
})

describe('buildAntigravityGatewayEnvironment', () => {
  it('gives the four variables in order, the Gemini native protocol and the menu', () => {
    const environment = buildAntigravityGatewayEnvironment({
      baseUrl: 'https://xm-direct.solov.cc',
      apiKey: ` ${key} `,
      models: ['gemini-3.8-flash', 'gemini-4-neon-max', 'gemini-4-carbon', 'gemini-4-neon'],
    })
    expect(Object.keys(environment)).toEqual([...antigravityGatewayVariableNames])
    expect(environment).toEqual({
      AGY_LLM_GATEWAY_URL: 'https://xm-direct.solov.cc',
      AGY_LLM_GATEWAY_API_KEY: key,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      AGY_LLM_GATEWAY_MODELS: 'gemini-4-neon,gemini-4-carbon',
    })
  })

  it.each([
    ['empty', ''],
    ['too short', 'sk-1'],
    ['with a space', 'sk-0123 456789'],
    ['with a quote', "sk-0123456789'"],
    ['with a percent sign', 'sk-%USERPROFILE%'],
    ['with a dollar sign', 'sk-$(whoami)xx'],
    ['with a newline', 'sk-0123456789\nexport X=1'],
  ])('refuses a key that is %s', (_name, apiKey) => {
    expect(() => buildAntigravityGatewayEnvironment({ baseUrl: 'https://xm.solov.cc', apiKey, models: ['gemini-3.8-flash'] }))
      .toThrow('密钥格式无效，未修改 Antigravity 的设置')
  })

  it('refuses a key list with no usable model', () => {
    expect(() => buildAntigravityGatewayEnvironment({ baseUrl: 'https://xm.solov.cc', apiKey: key, models: ['a,b', ' '] }))
      .toThrow('当前密钥没有可用的模型，未修改 Antigravity 的设置')
  })

  it('refuses an address that is not a relay line before looking at the key', () => {
    expect(() => buildAntigravityGatewayEnvironment({ baseUrl: 'https://example.com', apiKey: '', models: [] }))
      .toThrow('连接地址无效')
  })
})

describe('antigravity-gateway with random inputs', () => {
  const modelName = fc.oneof(
    fc.constantFrom(...antigravityOfficialModels, ...antigravityImageModels, antigravityOrchestratorModel, 'gemini-3.8-flash', 'gemini-4-neon-max', 'gemini-3.1-pro-preview', 'nano-banana-pro-preview'),
    fc.string({ maxLength: 20 }),
  )

  it('keeps the menu to distinct, list-safe names that were listed, plus the orchestrator only when it can run', () => {
    fc.assert(fc.property(fc.array(modelName, { maxLength: 12 }), (models) => {
      const menu = buildAntigravityModelMenu(models)
      const listed = new Set(models.map((model) => model.trim()))
      expect(new Set(menu).size).toBe(menu.length)
      for (const model of menu) {
        expect(listed.has(model) || model === antigravityOrchestratorModel).toBe(true)
        expect(isCliModelName(model)).toBe(true)
        expect(model).not.toContain(',')
      }
      expect(menu[0] === antigravityDefaultModel).toBe(listed.has(antigravityDefaultModel))
      const official = antigravityOfficialModels.filter((model) => listed.has(model))
      if (official.length) {
        // Only the official models that were listed, in the official order, then the orchestrator when Neon and Hydrogen are there,
        // then at most one image model for the built-in image generator.
        const orchestrator = listed.has('gemini-4-neon') && listed.has('gemini-4-hydrogen') ? [antigravityOrchestratorModel] : []
        const image = antigravityImageModels.filter((model) => listed.has(model)).slice(0, 1)
        expect(menu).toEqual([...official, ...orchestrator, ...image])
      } else {
        // Nothing listed and usable is left off when the official menu has nothing to offer.
        expect(menu.length).toBe([...listed].filter(isCliModelName).length)
      }
      // Writing the menu and building it again (following a line change) gives the same menu.
      expect(buildAntigravityModelMenu(menu)).toEqual(menu)
    }))
  })

  it('never hands back a key or menu that could break out of a registry value or an export line', () => {
    fc.assert(fc.property(fc.string({ maxLength: 40 }), fc.array(modelName, { maxLength: 6 }), (apiKey, models) => {
      let environment
      try {
        environment = buildAntigravityGatewayEnvironment({ baseUrl: 'https://xm.solov.cc', apiKey, models })
      } catch {
        return
      }
      for (const value of Object.values(environment)) {
        expect(value).not.toMatch(/[\s'"`$%\\;&|<>()\x00-\x1f\x7f]/)
      }
    }))
  })
})
