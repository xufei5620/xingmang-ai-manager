import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import type { ProviderId } from './catalog'
import {
  codexAuthSnapshotPaths,
  codexConfigSnapshotPaths,
  defaultCodexRelayProvider,
  providerConfigPaths,
} from './config-files'
import { resolveBundledCodexModelCatalogPath, resolveBundledDeepSeekCodexModelCatalogPath, type CodexDesktopCatalogProbe } from './codex-model-catalog'
import type { CliModelHints } from './cli-model-defaults'
import type { CliInstallation } from './tool-installation'
import { createSystemService } from './system-service'
import { resetSystemServiceTestState, temporaryDirectories } from './system-service.test-support'

afterEach(resetSystemServiceTestState)

describe('createSystemService', () => {
  it('saves provider configuration under the injected roots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rooted-system-save-'))
    temporaryDirectories.push(root)
    const userHome = path.join(root, 'home')
    const codexHome = path.join(root, 'custom-codex')
    const fallbackCodexHome = path.join(root, 'default-codex-trap')
    vi.stubEnv('HOME', userHome)
    vi.stubEnv('CODEX_HOME', fallbackCodexHome)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'gpt-5.6-sol' }],
    }), { status: 200 })))
    const service = createSystemService(
      new AppSettingsStore(path.join(root, 'settings.json'), root),
      {
        providerRoots: { userHome, codexHome },
        codexEnv: { ...process.env, HOME: userHome, CODEX_HOME: codexHome },
      },
    )

    const result = await service.saveConfig({
      provider: 'codex',
      apiKey: 'sk-rooted-save',
      model: 'gpt-5.6-sol',
      mode: 'reset',
    }, false)

    const configSnapshots = codexConfigSnapshotPaths({ userHome, codexHome })
    const authSnapshots = codexAuthSnapshotPaths({ userHome, codexHome })
    expect(result.files).toEqual([
      configSnapshots.relay,
      configSnapshots.active,
      authSnapshots.apikey,
      authSnapshots.active,
      path.join(codexHome, 'AGENTS.md'),
    ])
    expect(fs.existsSync(fallbackCodexHome)).toBe(false)
  })

  function codexCatalogFixture(cliModelHints?: () => Promise<CliModelHints | null>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-catalog-save-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const packageRoot = path.join(root, 'npm', 'lib', 'node_modules', '@openai', 'codex')
    // 测试中途换成别的版本或「读不出来」，看同一个服务下一次保存怎么处理那一行。
    const cli: { installation: CliInstallation | null | Error } = { installation: null }
    // 桌面端自带的那份 Codex：缺省是没装；真去探在 Windows / Mac CI 上会问到 runner 自己的系统。
    const desktop: { probe: CodexDesktopCatalogProbe } = { probe: { installed: false, version: null } }
    const account = { models: ['gpt-5.5', 'claude-opus-5', 'gpt-6.1-sol'] }
    const fetchModels = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      data: account.models.map((id) => ({ id })),
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchModels)
    const running = vi.fn(async () => ({ running: [] as ProviderId[], unknown: [] as ProviderId[], codexDesktopRunning: false as boolean | null, canRestartCodexDesktop: false }))
    const session = { account: JSON.stringify(['solov', 36]) as string | null }
    const desktopProbe = vi.fn(async () => desktop.probe)
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      providerRoots: roots,
      bundledCodexModelCatalogPath: resolveBundledCodexModelCatalogPath(path.resolve(__dirname, '..')),
      bundledDeepSeekCodexModelCatalogPath: resolveBundledDeepSeekCodexModelCatalogPath(path.resolve(__dirname, '..')),
      resolveCliInstallation: async () => {
        if (cli.installation instanceof Error) throw cli.installation
        return cli.installation
      },
      inspectCodexDesktopForModelCatalog: desktopProbe,
      inspectRunningToolsForTemplateFill: running,
      getExternalClientAccountId: () => session.account,
      ...(cliModelHints ? { cliModelHints } : {}),
    })
    function installCodexCli(version: string): void {
      cli.installation = {
        commandPath: path.join(root, 'npm', 'bin', 'codex'),
        installDirectory: packageRoot,
        packageRoot,
        npmPrefix: path.join(root, 'npm'),
        packageVersion: version,
        source: 'npm',
      }
    }
    function save(model = 'gpt-6.1-sol') {
      return service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model, mode: 'merge' }, false)
    }
    function catalogSetting(): unknown {
      return asTomlRecord(TOML.parse(fs.readFileSync(providerConfigPaths('codex', roots)[0], 'utf8'))).model_catalog_json
    }
    function storedRelaySetting(): unknown {
      return asTomlRecord(TOML.parse(fs.readFileSync(codexConfigSnapshotPaths(roots).relay, 'utf8'))).model_catalog_json
    }
    return {
      cli, desktop, desktopProbe, account, session, fetchModels, running, roots, service, installCodexCli, save, catalogSetting, storedRelaySetting,
      catalogPath: path.join(roots.codexHome, 'xingmang-models.json'),
      catalogSlugs: () => (JSON.parse(fs.readFileSync(path.join(roots.codexHome, 'xingmang-models.json'), 'utf8')) as { models: Array<{ slug: string }> })
        .models.map((model) => model.slug),
    }
  }

  function asTomlRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  }

  /** 本机版本探测 30 秒内复用；测试里让时间走过去，下一次保存才会重新探。 */
  function letCatalogReaderProbesExpire(): void {
    vi.setSystemTime(Date.now() + 31_000)
  }

  // 开机那轮在后台跑，测试只能等结果落盘。Windows CI 上保存一次配置就要 0.8 秒上下，
  // waitFor 缺省的 1 秒连一次保存都等不完。
  const backgroundStartupWait = { timeout: 10_000 }

  it('writes the official Codex entries for the models the account can use, so the desktop menu lists GPT-6.1 Sol', async () => {
    const f = codexCatalogFixture()
    f.installCodexCli('0.156.1')

    const result = await f.save()

    expect(result.files[0]).toBe(f.catalogPath)
    expect(f.catalogSetting()).toBe('xingmang-models.json')
    const written = JSON.parse(fs.readFileSync(f.catalogPath, 'utf8')) as { models: Array<{ slug: string }> }
    expect(written.models.map((model) => model.slug)).toEqual(['gpt-6.1-sol', 'gpt-5.5'])
  })

  // 中转上了 DeepSeek，客户在「换用别家模型」选上它：以前默认型号不在名单里，名单整份不写，Codex 退回
  // 通用资料、不发改文件的 apply_patch 工具。现在带着 DeepSeek 给的资料写进名单，GPT 那几个照旧在。
  it('writes DeepSeek\'s own entries when the customer switches Codex to a DeepSeek model the account offers', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-5.5', 'gpt-6.1-sol', 'deepseek-flash', 'deepseek-v4-pro', 'deepseek-flash-max']
    f.installCodexCli('0.171.0')

    await f.save('deepseek-flash')

    expect(f.catalogSetting()).toBe('xingmang-models.json')
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5', 'deepseek-flash', 'deepseek-v4-pro'])
    const written = JSON.parse(fs.readFileSync(f.catalogPath, 'utf8')) as { models: Array<Record<string, unknown>> }
    expect(written.models[2]).toMatchObject({ slug: 'deepseek-flash', display_name: 'DeepSeek-Flash', apply_patch_tool_type: 'freeform' })
    const config = asTomlRecord(TOML.parse(fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8')))
    expect(config.model).toBe('deepseek-flash')
    expect(asTomlRecord(asTomlRecord(config.model_providers)[defaultCodexRelayProvider]).supports_websockets).toBe(false)
  })

  it('leaves the DeepSeek entries out when the installed Codex CLI is older than DeepSeek asks for', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-5.5', 'deepseek-v4-pro']
    f.installCodexCli('0.160.0')

    await f.save('gpt-5.5')

    expect(f.catalogSlugs()).toEqual(['gpt-5.5'])
  })

  it('puts GPT-6.2 Sol and Astra in the Codex menu when the account offers them and the CLI is recent enough', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-5.5', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']
    f.installCodexCli('0.169.0')

    await f.save('gpt-6.2-sol')

    expect(f.catalogSetting()).toBe('xingmang-models.json')
    expect(f.catalogSlugs()).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-5.5'])
  })

  it('puts a GPT model the bundled catalog does not know yet in the Codex menu, on its newest sibling\'s entry', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-sol']
    f.installCodexCli('0.169.0')

    await f.save('gpt-6.3-sol')

    expect(f.catalogSetting()).toBe('xingmang-models.json')
    expect(f.catalogSlugs()).toEqual(['gpt-6.3-sol', 'gpt-6.2-sol', 'gpt-6.1-sol'])
    const written = JSON.parse(fs.readFileSync(f.catalogPath, 'utf8')) as { models: Array<Record<string, unknown>> }
    const [borrowed, sibling] = written.models
    expect(borrowed).toEqual({ ...sibling, slug: 'gpt-6.3-sol', display_name: 'GPT-6.3-Sol', availability_nux: null, upgrade: null })
  })

  // 命令行 0.160.0 够不上 GPT-6.2 官方那份资料（0.166.0）：以前这两个型号直接不进菜单，2026-12-12 换上 GPT-6.3
  // Astra（0.177.0）的名单起改成借它读得懂的同系列旧一档资料，跟账号上了资料里还没有的新型号时一样。
  it('keeps GPT-6.2 in the Codex menu for a CLI too old for its official entry, on an older sibling\'s data', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-5.5', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']
    f.installCodexCli('0.160.0')

    await f.save()

    expect(f.catalogSetting()).toBe('xingmang-models.json')
    expect(f.catalogSlugs()).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-5.5'])
    const written = JSON.parse(fs.readFileSync(f.catalogPath, 'utf8')) as { models: Array<Record<string, unknown>> }
    expect(written.models[0]).toMatchObject({ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', minimal_client_version: '0.153.0' })
    expect(written.models[1]).toMatchObject({ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', minimal_client_version: '0.153.0' })
    expect(written.models[2]).toMatchObject({ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', minimal_client_version: '0.153.0' })
  })

  // 名单命令行和桌面端共用一份。命令行 0.171.0 时以前给 GPT-6.3 Astra 借 6.2 Astra 的资料，桌面端自带的 Codex
  // 明明认得「持续」，设置里也没有「Persistent 模式」（2026-12-17 无影云电脑）。现在照写官方那一项。
  it('writes the official GPT-6.3 Astra entry with the persistent level for a Codex CLI older than 0.177.0', async () => {
    const f = codexCatalogFixture()
    f.account.models = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra']
    f.installCodexCli('0.171.0')

    await f.save('gpt-6.3-astra')

    expect(f.catalogSetting()).toBe('xingmang-models.json')
    expect(f.catalogSlugs()).toEqual(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'])
    const written = JSON.parse(fs.readFileSync(f.catalogPath, 'utf8')) as { models: Array<Record<string, unknown>> }
    expect(written.models[0]).toMatchObject({ slug: 'gpt-6.3-astra', minimal_client_version: '0.177.0' })
    const levels = (written.models[0].supported_reasoning_levels as Array<{ effort: string }>).map((level) => level.effort)
    expect(levels).toContain('persistent')
  })

  it('writes the catalog when only a Codex desktop app from a release that reads it is on this computer', async () => {
    const f = codexCatalogFixture()
    f.desktop.probe = { installed: true, version: '26.930.2377.0' }

    await f.save()

    expect(f.catalogSetting()).toBe('xingmang-models.json')
  })

  it('does not write the catalog for a Codex desktop app from a release that predates it', async () => {
    const f = codexCatalogFixture()
    f.desktop.probe = { installed: true, version: '26.909.1234.0' }

    const result = await f.save()

    expect(f.catalogSetting()).toBeUndefined()
    expect(result.files).not.toContain(f.catalogPath)
    expect(fs.existsSync(f.catalogPath)).toBe(false)
  })

  it('does not write a catalog that would leave out the configured default model', async () => {
    const f = codexCatalogFixture()

    await f.save('claude-opus-5')

    expect(f.catalogSetting()).toBeUndefined()
    expect(fs.existsSync(f.catalogPath)).toBe(false)
  })

  it('takes its catalog back once the Codex CLI on this computer is too old to read it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    // 0.147.0 起才读得懂不带 base_instructions 的资料（codexModelCatalogMinimumCliVersion）。
    f.installCodexCli('0.146.0')
    letCatalogReaderProbesExpire()

    await f.save()

    expect(f.catalogSetting()).toBeUndefined()
  })

  it('leaves the catalog as it is when the Codex CLI version cannot be read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    f.cli.installation = new Error('注册表读取失败')
    letCatalogReaderProbesExpire()

    await f.save()

    expect(f.catalogSetting()).toBe('xingmang-models.json')
  })

  it('leaves the catalog as it is when it cannot tell whether the Codex desktop app is installed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    f.desktop.probe = { installed: null, version: null }
    letCatalogReaderProbesExpire()

    await f.save()

    expect(f.catalogSetting()).toBe('xingmang-models.json')
  })

  it('takes the catalog back on this computer before a launch once the Codex CLI was swapped for an older one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    f.installCodexCli('0.146.1')
    letCatalogReaderProbesExpire()

    expect(await f.service.checkToolModels!('codex')).toEqual({ status: 'skipped' })

    expect(f.catalogSetting()).toBeUndefined()
    expect(f.storedRelaySetting()).toBeUndefined()
    // 名单文件留着：星芒的快照和旧备份可能还指向它。
    expect(fs.existsSync(f.catalogPath)).toBe(true)
  })

  it('takes the catalog back before a launch when its file went missing', async () => {
    const f = codexCatalogFixture()
    await f.save()
    fs.rmSync(f.catalogPath)

    await f.service.checkToolModels!('codex')

    expect(f.catalogSetting()).toBeUndefined()
  })

  it('keeps a readable catalog before a launch while the Codex CLI still reads it', async () => {
    const f = codexCatalogFixture()
    f.installCodexCli('0.156.1')
    await f.save()
    const before = fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8')

    await f.service.checkToolModels!('codex')

    expect(fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8')).toBe(before)
  })

  it('brings the catalog up to the account at startup, backing the config up first, once Codex is closed', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5'])
    f.account.models.push('gpt-6-astra')
    const backups: Array<{ provider: ProviderId; slugs: string[] }> = []

    expect(await f.service.fillToolTemplateDefaults!((provider) => { backups.push({ provider, slugs: f.catalogSlugs() }) })).toEqual({ filled: [] })

    // 刷新菜单只重写名单文件，来源记录照旧是「账号」（#1154 后续之前要等整份重写完再写回一次）。
    await vi.waitFor(() => {
      expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.5'])
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'codex', slugs: ['gpt-6.1-sol', 'gpt-5.5'] }])
    expect(f.running).toHaveBeenCalledWith(['codex'])
  })

  it('swaps a retired gpt-5.5 for the current default at startup once Codex is closed, backing the config up first', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-5.5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5'])
    // 两站都下架了 gpt-5.5：模型列表不再列它。
    f.account.models = ['claude-opus-5', 'gpt-6-astra', 'gpt-6.1-sol']
    const backups: Array<{ provider: ProviderId; model: unknown }> = []
    function configured(): Record<string, unknown> {
      return asTomlRecord(TOML.parse(fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8')))
    }

    expect(await f.service.fillToolTemplateDefaults!((provider) => { backups.push({ provider, model: configured().model }) })).toEqual({ filled: [] })

    await vi.waitFor(() => {
      expect(configured().model).toBe('gpt-6-astra')
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(configured().review_model).toBe('gpt-6-astra')
    expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol'])
    expect(backups).toEqual([{ provider: 'codex', model: 'gpt-5.5' }])
  })

  it('swaps a Codex model the published table retires for its published default, and the WebSocket switch follows the model', async () => {
    const f = codexCatalogFixture(async () => ({ codex: { default: 'deepseek-v4-flash', retired: ['gpt-6.1-sol'] } }))
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    function configured(): Record<string, unknown> {
      return asTomlRecord(TOML.parse(fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8')))
    }
    function websockets(): unknown {
      return asTomlRecord(asTomlRecord(configured().model_providers)[defaultCodexRelayProvider]).supports_websockets
    }
    expect(websockets()).toBe(true)
    f.account.models = ['deepseek-v4-flash', 'gpt-6-astra']

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })

    await vi.waitFor(() => {
      expect(configured().model).toBe('deepseek-v4-flash')
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(websockets()).toBe(false)
  })

  // #1154 第 4 条：换下架型号只改型号那几处，客户自己定的审查型号、写的注释原样留着。
  it('keeps the customer\'s own review model and comments in Codex when it swaps a retired model at startup', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-5.5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    const [config] = providerConfigPaths('codex', f.roots)
    const written = fs.readFileSync(config, 'utf8')
    expect(written).toContain('review_model = "gpt-5.5"')
    const customized = `# 我自己的注释\n${written.replace('review_model = "gpt-5.5"', 'review_model = "gpt-6.1-sol"')}`
    fs.writeFileSync(config, customized)
    f.account.models = ['claude-opus-5', 'gpt-6-astra', 'gpt-6.1-sol']

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })

    await vi.waitFor(() => {
      expect(fs.readFileSync(config, 'utf8')).toBe(customized.replace('model = "gpt-5.5"', 'model = "gpt-6-astra"'))
      expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol'])
    }, backgroundStartupWait)
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  it('keeps where Grok sends images when it swaps a retired Grok model at startup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-grok-retired-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const account = { models: ['grok-4.6', 'grok-4.7'] }
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      data: account.models.map((id) => ({ id })),
    }), { status: 200 })))
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      providerRoots: roots,
      inspectRunningToolsForTemplateFill: async () => ({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }),
      getExternalClientAccountId: () => JSON.stringify(['solov', 36]),
      cliModelHints: async () => ({ grok: { default: 'grok-4.7', retired: ['grok-4.6'] } }),
    })
    await service.saveConfig({ provider: 'grok', apiKey: 'sk-grok', model: 'grok-4.6', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    const [config] = providerConfigPaths('grok', roots)
    const written = fs.readFileSync(config, 'utf8')
    const relayImages = written.match(/^xai_api_base_url = .*$/m)?.[0]
    if (!relayImages) throw new Error('fixture needs the image address the app wrote')
    const customized = `# 出图走我自己的地址\n${written.replace(relayImages, 'xai_api_base_url = "https://images.example.com/v1"')}`
    fs.writeFileSync(config, customized)
    account.models = ['grok-4.7']

    expect(await service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(fs.readFileSync(config, 'utf8')).toBe(customized.replace('model = "grok-4.6"', 'model = "grok-4.7"')), backgroundStartupWait)
    expect(service.getConfig(false).providers.grok.configurationOwnership).toBe('account')
  })

  it('leaves a retired gpt-5.5 alone at startup in a Codex config the account did not write', async () => {
    const f = codexCatalogFixture()
    await f.save('gpt-5.5')
    f.account.models = ['claude-opus-5', 'gpt-6-astra', 'gpt-6.1-sol']

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(asTomlRecord(TOML.parse(fs.readFileSync(providerConfigPaths('codex', f.roots)[0], 'utf8'))).model).toBe('gpt-5.5')
    expect(f.running).not.toHaveBeenCalled()
  })

  it('refreshes the Claude Code menu before a launch and keeps the account as the source of the config', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-claude-picker-refresh-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const account = { models: ['claude-opus-5', 'claude-sonnet-5'] }
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      data: account.models.map((id) => ({ id })),
    }), { status: 200 })))
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      providerRoots: roots,
      getExternalClientAccountId: () => JSON.stringify(['solov', 36]),
    })
    await service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    account.models.push('claude-haiku-5')

    // 刷新那次写入会先把来源记录改成「手动」再写：按记录认人的话写到一半就作废，记录还留在「手动」。
    expect(await service.checkToolModels!('claude')).toEqual({ status: 'ok', pickerRefreshed: true })

    expect(service.getConfig(false).providers.claude.configurationOwnership).toBe('account')
  })

  // #1154 后续：刷新菜单以前也走整份合并，模板里的每一项都按当前版本重写一遍。
  it('keeps what the customer changed in Claude Code when it refreshes the /model menu before a launch', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-claude-picker-only-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const account = { models: ['claude-opus-5', 'claude-sonnet-5'] }
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      data: account.models.map((id) => ({ id })),
    }), { status: 200 })))
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      providerRoots: roots,
      getExternalClientAccountId: () => JSON.stringify(['solov', 36]),
    })
    await service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    const [settingsPath] = providerConfigPaths('claude', roots)
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { env: Record<string, unknown>; permissions: Record<string, unknown> }
    // 客户放开了星芒拦掉的工具，「Default」那一行指去别的型号，还换成了四格缩进。
    settings.permissions.deny = []
    settings.env.ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5'
    const customized = `${JSON.stringify(settings, null, 4)}\n`
    fs.writeFileSync(settingsPath, customized)
    account.models.push('claude-haiku-5')

    expect(await service.checkToolModels!('claude')).toEqual({ status: 'ok', pickerRefreshed: true })

    const after = fs.readFileSync(settingsPath, 'utf8')
    const refreshed = JSON.parse(after) as { modelPicker: { options: Array<{ model: string }> } }
    expect(refreshed.modelPicker.options.map((option) => option.model)).toEqual(['claude-haiku-5', 'claude-opus-5', 'claude-sonnet-5'])
    expect(refreshed).toEqual({ ...settings, modelPicker: refreshed.modelPicker })
    const untilPicker = customized.indexOf('"modelPicker"')
    expect(after.slice(0, untilPicker)).toBe(customized.slice(0, untilPicker))
    expect(service.getConfig(false).providers.claude.configurationOwnership).toBe('account')
  })

  it('keeps the customer\'s own review model and comments in Codex when it refreshes the model menu before a launch', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    const [config] = providerConfigPaths('codex', f.roots)
    const written = fs.readFileSync(config, 'utf8')
    expect(written).toContain('review_model = "gpt-6.1-sol"')
    const customized = `# 我自己的注释\n${written
      .replace('review_model = "gpt-6.1-sol"', 'review_model = "gpt-5.5"')
      .replace('check_for_update_on_startup = false', 'check_for_update_on_startup = true')}`
    fs.writeFileSync(config, customized)
    f.account.models.push('gpt-6-astra')

    expect(await f.service.checkToolModels!('codex')).toEqual({ status: 'ok', pickerRefreshed: true })

    expect(fs.readFileSync(config, 'utf8')).toBe(customized)
    expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.5'])
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  function retiredClaudeFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-claude-retired-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const account = { models: ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5'] }
    const fetchModels = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      data: account.models.map((id) => ({ id })),
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchModels)
    const running = vi.fn(async () => ({ running: [] as ProviderId[], unknown: [] as ProviderId[], codexDesktopRunning: false as boolean | null, canRestartCodexDesktop: false }))
    const hints = { value: { claude: { default: 'claude-opus-5-5', retired: ['claude-sonnet-5'] } } as CliModelHints | null }
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      providerRoots: roots,
      inspectRunningToolsForTemplateFill: running,
      getExternalClientAccountId: () => JSON.stringify(['solov', 36]),
      cliModelHints: async () => hints.value,
    })
    function configuredModel(): unknown {
      return (JSON.parse(fs.readFileSync(providerConfigPaths('claude', roots)[0], 'utf8')) as Record<string, unknown>).model
    }
    return { account, fetchModels, running, hints, service, configuredModel, roots }
  }

  it('swaps a Claude Code model the published table retires at startup once it is closed, backing the config up first', async () => {
    const f = retiredClaudeFixture()
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    // 两站都下架了这个型号：模型列表不再列它。
    f.account.models = ['claude-opus-5', 'claude-opus-5-5']
    const backups: Array<{ provider: ProviderId; model: unknown }> = []

    expect(await f.service.fillToolTemplateDefaults!((provider) => { backups.push({ provider, model: f.configuredModel() }) })).toEqual({ filled: [] })

    await vi.waitFor(() => {
      expect(f.configuredModel()).toBe('claude-opus-5-5')
      expect(f.service.getConfig(false).providers.claude.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'claude', model: 'claude-sonnet-5' }])
    expect(f.running).toHaveBeenCalledWith(['claude'])
  })

  it('does not swap a retired Claude Code model at startup if it was opened while the relay was asked', async () => {
    const f = retiredClaudeFixture()
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models = ['claude-opus-5', 'claude-opus-5-5']
    // 开机那一眼还关着，问中转那几秒里客户从终端打开了它。
    f.running
      .mockResolvedValueOnce({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
      .mockResolvedValue({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.running).toHaveBeenCalledTimes(2), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.configuredModel()).toBe('claude-sonnet-5')
    expect(backup).not.toHaveBeenCalled()
  })

  // #1154：账号里只剩别的系列时不悄悄换成 Haiku，留给打开前那一问。
  it('leaves a retired Claude Code model alone at startup when the account only lists another family', async () => {
    const f = retiredClaudeFixture()
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models = ['claude-haiku-4-5']
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.fetchModels.mock.calls.length).toBeGreaterThan(1), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.configuredModel()).toBe('claude-sonnet-5')
    expect(backup).not.toHaveBeenCalled()
  })

  it('does not look at running tools or swap the model at startup when no configured model is retired', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models = ['claude-opus-5', 'claude-opus-5-5']
    const requests = f.fetchModels.mock.calls.length

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    // 只为对 /model 菜单问一遍中转；账号不列这个型号了，劝换留给打开前那一问，菜单也不刷。
    await vi.waitFor(() => expect(f.fetchModels.mock.calls.length).toBe(requests + 1), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(f.configuredModel()).toBe('claude-sonnet-5')
    expect(f.running).not.toHaveBeenCalled()
    expect(f.fetchModels.mock.calls.length).toBe(requests + 1)
  })

  it('leaves a retired Claude Code model alone at startup in a config the account did not write', async () => {
    const f = retiredClaudeFixture()
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false)
    f.account.models = ['claude-opus-5', 'claude-opus-5-5']

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(f.configuredModel()).toBe('claude-sonnet-5')
    expect(f.running).not.toHaveBeenCalled()
  })

  function deleteClaudeFallbackModels(roots: { userHome: string; codexHome: string }): void {
    const [settingsPath] = providerConfigPaths('claude', roots)
    const { fallbackModel: _written, ...settings } = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  }

  function withoutClaudeFallbackModels(roots: { userHome: string; codexHome: string }): void {
    // 备用型号以前没有：老版本写的配置，星芒那时也没记过它在这台电脑上出现过（retiredClaudeFixture 的设置文件）。
    deleteClaudeFallbackModels(roots)
    const settingsPath = path.join(path.dirname(roots.userHome), 'settings.json')
    const { seededToolDefaults: _seen, ...settings } = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(settingsPath, JSON.stringify(settings), 'utf8')
  }

  function claudeFallbackModels(roots: { userHome: string; codexHome: string }): unknown {
    return (JSON.parse(fs.readFileSync(providerConfigPaths('claude', roots)[0], 'utf8')) as Record<string, unknown>).fallbackModel
  }

  it('fills in Claude Code fallback models at startup for settings written before they existed, backing up first', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(claudeFallbackModels(f.roots)).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    withoutClaudeFallbackModels(f.roots)
    const backups: Array<{ provider: ProviderId; fallbackModel: unknown }> = []

    expect(await f.service.fillToolTemplateDefaults!((provider) => { backups.push({ provider, fallbackModel: claudeFallbackModels(f.roots) }) })).toEqual({ filled: [] })

    await vi.waitFor(() => expect(claudeFallbackModels(f.roots)).toEqual(['claude-opus-5', 'claude-sonnet-5']), backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'claude', fallbackModel: undefined }])
    expect(f.running).toHaveBeenCalledWith(['claude'])
    expect(f.configuredModel()).toBe('claude-opus-5-5')
    expect(f.service.getConfig(false).providers.claude.configurationOwnership).toBe('account')
  })

  it('does not write Claude Code fallback models at startup while it may be open, or touch the ones settings already have', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    withoutClaudeFallbackModels(f.roots)
    f.running.mockResolvedValue({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })
    await vi.waitFor(() => expect(f.running).toHaveBeenCalledWith(['claude']), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(claudeFallbackModels(f.roots)).toBeUndefined()
    expect(backup).not.toHaveBeenCalled()

    // 客户自己写了备用型号：开机只为对菜单问一遍中转，菜单没变就不看工具开没开，备用型号一个字不动。
    const [settingsPath] = providerConfigPaths('claude', f.roots)
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, fallbackModel: ['claude-haiku-4-5'] }))
    f.running.mockClear()
    const requests = f.fetchModels.mock.calls.length
    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })
    await vi.waitFor(() => expect(f.fetchModels.mock.calls.length).toBe(requests + 1), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(claudeFallbackModels(f.roots)).toEqual(['claude-haiku-4-5'])
    expect(f.running).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()
  })

  it('does not put back Claude Code fallback models the customer deleted, at startup or on the next save', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(claudeFallbackModels(f.roots)).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    // 客户（或客服）把备用型号整行删了，或者恢复了一份 0.2.22 以前的备份。
    deleteClaudeFallbackModels(f.roots)
    const requests = f.fetchModels.mock.calls.length
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })
    // 开机对菜单那一问照旧去，但删掉的备用型号不算菜单落后，不补、不写。
    await vi.waitFor(() => expect(f.fetchModels.mock.calls.length).toBe(requests + 1), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(claudeFallbackModels(f.roots)).toBeUndefined()
    expect(f.running).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()

    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(claudeFallbackModels(f.roots)).toBeUndefined()
    expect(f.configuredModel()).toBe('claude-opus-5')
  })

  it('remembers fallback models it finds at startup so a later deletion sticks', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    // 设置是客户自己写的备用型号，星芒还没记过。
    withoutClaudeFallbackModels(f.roots)
    const [settingsPath] = providerConfigPaths('claude', f.roots)
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, fallbackModel: ['claude-haiku-4-5'] }))

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    deleteClaudeFallbackModels(f.roots)
    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(claudeFallbackModels(f.roots)).toBeUndefined()
    expect(f.running).not.toHaveBeenCalled()
  })

  function claudePickerModels(roots: { userHome: string; codexHome: string }): unknown {
    const settings = JSON.parse(fs.readFileSync(providerConfigPaths('claude', roots)[0], 'utf8')) as { modelPicker?: { options: Array<{ model: string }> } }
    return settings.modelPicker?.options.map((option) => option.model)
  }

  it('brings the Claude Code /model menu up to the account at startup, keeping the model the customer picked and backing up first', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    expect(claudePickerModels(f.roots)).toEqual(['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5'])
    // 客户后来在 Claude Code 里换了型号；站上又上了一个新型号。
    const [settingsPath] = providerConfigPaths('claude', f.roots)
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown> & { env: Record<string, unknown> }
    fs.writeFileSync(settingsPath, `${JSON.stringify({ ...settings, model: 'claude-sonnet-5' }, null, 2)}\n`)
    f.account.models.push('claude-sonnet-5-5')
    const backups: Array<{ provider: ProviderId; picker: unknown }> = []

    expect(await f.service.fillToolTemplateDefaults!((provider) => { backups.push({ provider, picker: claudePickerModels(f.roots) }) })).toEqual({ filled: [] })

    await vi.waitFor(() => expect(claudePickerModels(f.roots)).toEqual(['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-sonnet-5-5']), backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'claude', picker: ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5'] }])
    expect(f.running).toHaveBeenCalledWith(['claude'])
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown> & { env: Record<string, unknown> }
    expect(after.model).toBe('claude-sonnet-5')
    expect(after.env.ANTHROPIC_DEFAULT_MODEL).toBe(settings.env.ANTHROPIC_DEFAULT_MODEL)
    expect(after.fallbackModel).toEqual(settings.fallbackModel)
    expect(f.service.getConfig(false).providers.claude.configurationOwnership).toBe('account')
  })

  it('skips the Claude Code /model menu at startup while it may be open, without owing it', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models.push('claude-sonnet-5-5')
    f.running.mockResolvedValue({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.running).toHaveBeenCalledWith(['claude']), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(claudePickerModels(f.roots)).toEqual(['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5'])
    expect(backup).not.toHaveBeenCalled()
  })

  it('leaves a Claude Code /model menu the customer wrote alone at startup', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    const [settingsPath] = providerConfigPaths('claude', f.roots)
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    const ownPicker = { replaceBuiltInOptions: true, options: [{ model: 'claude-opus-5-5', label: '主力', description: '我自己的' }] }
    fs.writeFileSync(settingsPath, `${JSON.stringify({ ...settings, modelPicker: ownPicker }, null, 2)}\n`)
    f.account.models.push('claude-sonnet-5-5')
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.fetchModels).toHaveBeenCalled(), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>).modelPicker).toEqual(ownPicker)
    expect(f.running).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()
  })

  it('does not ask the relay for the Claude Code /model menu at startup in a config the account did not write', async () => {
    const f = retiredClaudeFixture()
    f.hints.value = null
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-opus-5-5', mode: 'merge' }, false)
    f.account.models.push('claude-sonnet-5-5')
    const before = claudePickerModels(f.roots)
    const requests = f.fetchModels.mock.calls.length

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(claudePickerModels(f.roots)).toEqual(before)
    expect(f.fetchModels.mock.calls.length).toBe(requests)
    expect(f.running).not.toHaveBeenCalled()
  })

  it('owes the swap while Claude Code may be open and makes it on a later try once it is closed', async () => {
    const f = retiredClaudeFixture()
    await f.service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-sonnet-5', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models = ['claude-opus-5', 'claude-opus-5-5']
    f.running.mockResolvedValue({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [], pending: ['claude'] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.configuredModel()).toBe('claude-sonnet-5')
    expect(backup).not.toHaveBeenCalled()

    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    expect(await f.service.fillToolTemplateDefaults!(backup, true)).toEqual({ filled: [] })
    await vi.waitFor(() => expect(f.configuredModel()).toBe('claude-opus-5-5'), backgroundStartupWait)
    expect(backup).toHaveBeenCalledWith('claude')
  })

  it('does not bring the catalog up to the account at startup if Codex was opened while the relay was asked', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models.push('gpt-6-astra')
    // 开机那一眼还关着，问中转那几秒里客户打开了 Codex 桌面端。
    f.running
      .mockResolvedValueOnce({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
      .mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false })
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.running).toHaveBeenCalledTimes(2), backgroundStartupWait)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5'])
    expect(backup).not.toHaveBeenCalled()
  })

  it('leaves the catalog for a later try while Codex may still be open, and says it is still owed', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models.push('gpt-6-astra')
    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: null, canRestartCodexDesktop: false })
    const requests = f.fetchModels.mock.calls.length
    const backup = vi.fn()

    expect(await f.service.fillToolTemplateDefaults!(backup)).toEqual({ filled: [], pending: ['codex'] })
    expect(f.running).toHaveBeenCalledWith(['codex'])
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(f.fetchModels.mock.calls.length).toBe(requests)
    expect(backup).not.toHaveBeenCalled()
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5'])
  })

  it('brings the catalog up to the account on a later try once Codex has been closed', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models.push('gpt-6-astra')
    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false })
    const backups: Array<{ provider: ProviderId; slugs: string[] }> = []
    function backup(provider: ProviderId): void { backups.push({ provider, slugs: f.catalogSlugs() }) }
    await f.service.fillToolTemplateDefaults!(backup)

    expect(await f.service.fillToolTemplateDefaults!(backup, true)).toEqual({ filled: [], pending: ['codex'] })
    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    expect(await f.service.fillToolTemplateDefaults!(backup, true)).toEqual({ filled: [] })

    await vi.waitFor(() => {
      expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.5'])
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'codex', slugs: ['gpt-6.1-sol', 'gpt-5.5'] }])
    // 核对过就不欠了：再来要不再起进程看 Codex 开没开，也不再问中转。
    const probes = f.running.mock.calls.length
    const requests = f.fetchModels.mock.calls.length
    expect(await f.service.fillToolTemplateDefaults!(backup, true)).toEqual({ filled: [] })
    expect(f.running.mock.calls.length).toBe(probes)
    expect(f.fetchModels.mock.calls.length).toBe(requests)
  })

  it('stops waiting for the Codex check once an account change begins, and still owes the catalog', async () => {
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    f.account.models.push('gpt-6-astra')
    // 安全软件拖住了 PowerShell：看 Codex 开没开这一下迟迟没有回音。
    f.running.mockImplementation(() => new Promise<never>(() => undefined))
    const requests = f.fetchModels.mock.calls.length
    const backups: Array<{ provider: ProviderId; slugs: string[] }> = []
    function backup(provider: ProviderId): void { backups.push({ provider, slugs: f.catalogSlugs() }) }

    const startup = f.service.fillToolTemplateDefaults!(backup)
    await vi.waitFor(() => expect(f.running).toHaveBeenCalledWith(['codex']), backgroundStartupWait)
    const resume = f.service.stopTemplateFillWaits!()

    expect(await startup).toEqual({ filled: [], pending: ['codex'] })
    expect(f.fetchModels.mock.calls.length).toBe(requests)
    expect(backups).toEqual([])
    expect(f.catalogSlugs()).toEqual(['gpt-6.1-sol', 'gpt-5.5'])

    // 换账号那段等完了、没换成，还是这个账号：再来要时照常看，Codex 关着就按账号核对。
    resume()
    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })
    expect(await f.service.fillToolTemplateDefaults!(backup, true)).toEqual({ filled: [] })
    await vi.waitFor(() => {
      expect(f.catalogSlugs()).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.5'])
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    }, backgroundStartupWait)
    expect(backups).toEqual([{ provider: 'codex', slugs: ['gpt-6.1-sol', 'gpt-5.5'] }])
  })

  it('stops waiting for the startup check of the catalog once an account change begins', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog', model: 'gpt-6.1-sol', mode: 'merge' }, false, undefined, { source: 'account', automatic: false })
    // 开机那次本机核对要重新问桌面端是哪一版，这一问迟迟没有回音。
    letCatalogReaderProbesExpire()
    f.desktopProbe.mockImplementation(() => new Promise<never>(() => undefined))
    const desktopProbes = f.desktopProbe.mock.calls.length

    const startup = f.service.fillToolTemplateDefaults!(() => undefined)
    await vi.waitFor(() => expect(f.desktopProbe.mock.calls.length).toBeGreaterThan(desktopProbes), backgroundStartupWait)
    f.service.stopTemplateFillWaits!()

    expect(await startup).toEqual({ filled: [], pending: ['codex'] })
    expect(f.running).not.toHaveBeenCalled()
  })

  it('owes nothing for a Codex config the account did not write, even while Codex is open', async () => {
    const f = codexCatalogFixture()
    await f.save()
    f.running.mockResolvedValue({ running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false })

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })
    expect(f.running).not.toHaveBeenCalled()
  })

  it('takes the catalog back at startup once the Codex desktop app turns out to predate it, without an account', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    f.desktop.probe = { installed: true, version: '26.827.5501.0' }
    letCatalogReaderProbesExpire()

    expect(await f.service.fillToolTemplateDefaults!(() => undefined)).toEqual({ filled: [] })

    await vi.waitFor(() => expect(f.catalogSetting()).toBeUndefined(), backgroundStartupWait)
  })

  it('takes the catalog back at startup while logged out, once for the whole startup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = codexCatalogFixture()
    await f.save()
    f.session.account = null
    f.desktop.probe = { installed: true, version: '26.827.5501.0' }
    letCatalogReaderProbesExpire()

    const startup = f.service.guardCodexModelCatalogAtStartup!()
    await startup

    expect(f.catalogSetting()).toBeUndefined()
    // 登录状态下开机那轮按账号同步也走这一次，不再问一遍。
    expect(f.service.guardCodexModelCatalogAtStartup!()).toBe(startup)
  })

  it('does not hold a launch behind another config write while the catalog is readable', async () => {
    const f = codexCatalogFixture()
    f.installCodexCli('0.156.1')
    await f.save()
    // 另一次保存（换了一把 Key，模型列表不在缓存里）卡在问中转：它拿着写配置的锁。
    let answer!: () => void
    f.fetchModels.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ data: f.account.models.map((id) => ({ id })) }), { status: 200 }))
    }))
    const pendingSave = f.service.saveConfig({ provider: 'codex', apiKey: 'sk-catalog-next', model: 'gpt-6.1-sol', mode: 'merge' }, false)
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'))

    // 排在锁后面的话要等到打开前那 3 秒上限才放行：给慢机器留些余量，但不能放到 3 秒。
    const launch = await Promise.race([
      f.service.checkToolModels!('codex').then(() => 'checked'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 2_000)),
    ])

    expect(launch).toBe('checked')
    answer()
    await pendingSave
    expect(f.catalogSetting()).toBe('xingmang-models.json')
  })
})
