import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as asar from '@electron/asar'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  codexDesktopLocaleNeedsChange,
  codexDesktopShipsChineseByVersion,
  inspectCodexDesktopLocale,
  shouldAutoConfigureCodexDesktopChineseLocale,
  shouldDefaultToCodexDesktopChineseRuntimePatch,
  readCodexDesktopLocale,
  updateCodexDesktopLocaleContent,
  writeCodexDesktopLocale,
} from './codex-desktop-locale'

function makeInstall(root: string, resources: { frontend?: boolean; menu?: boolean; pak?: boolean } = {}): string {
  const install = path.join(root, 'OpenAI.Codex_26.810.7004.0_x64__test')
  const asar = path.join(install, 'app', 'resources', 'app.asar')
  if (resources.frontend !== false) {
    fs.mkdirSync(path.join(asar, 'webview', 'assets'), { recursive: true })
    fs.writeFileSync(path.join(asar, 'webview', 'assets', 'zh-CN-jSttwbeY.js'), 'export default {}', 'utf8')
  }
  if (resources.menu !== false) {
    fs.mkdirSync(path.join(asar, 'native-menu-locales'), { recursive: true })
    fs.writeFileSync(path.join(asar, 'native-menu-locales', 'zh-CN.json'), '{}', 'utf8')
  }
  if (resources.pak !== false) {
    fs.mkdirSync(path.join(install, 'app', 'locales'), { recursive: true })
    fs.writeFileSync(path.join(install, 'app', 'locales', 'zh-CN.pak'), 'pak', 'utf8')
  }
  return install
}

describe('Codex Desktop locale content', () => {
  it('only auto-configures an existing healthy install with bundled Chinese resources', () => {
    const resources = { available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: 'C:\\Codex' }
    expect(shouldAutoConfigureCodexDesktopChineseLocale({
      installed: true,
      configuredLocale: null,
      error: null,
      chineseResources: resources,
    })).toBe(true)
    expect(shouldAutoConfigureCodexDesktopChineseLocale({
      installed: true,
      configuredLocale: 'system',
      error: null,
      chineseResources: resources,
    })).toBe(false)
    expect(shouldAutoConfigureCodexDesktopChineseLocale({
      installed: true,
      configuredLocale: null,
      error: '配置不可读',
      chineseResources: resources,
    })).toBe(false)
    expect(shouldAutoConfigureCodexDesktopChineseLocale({
      installed: true,
      configuredLocale: null,
      error: null,
      chineseResources: { ...resources, available: false },
    })).toBe(false)
  })

  it('defaults the runtime patch on only for a Chinese or unset locale on a healthy install with Chinese resources', () => {
    const resources = { available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: 'C:\\Codex' }
    const healthy = { installed: true, configuredLocale: null, error: null, chineseResources: resources }
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch(healthy)).toBe(true)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, configuredLocale: 'zh-CN' })).toBe(true)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, configuredLocale: 'system' })).toBe(false)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, configuredLocale: 'en-US' })).toBe(false)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, installed: false })).toBe(false)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, error: '配置不可读' })).toBe(false)
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch({ ...healthy, chineseResources: { ...resources, available: false } })).toBe(false)
  })

  it('treats selecting the active locale as an idempotent no-op', () => {
    expect(codexDesktopLocaleNeedsChange('zh-CN', 'zh-CN')).toBe(false)
    expect(codexDesktopLocaleNeedsChange('system', 'system')).toBe(false)
    expect(codexDesktopLocaleNeedsChange(null, 'system')).toBe(true)
    expect(codexDesktopLocaleNeedsChange(null, 'zh-CN')).toBe(true)
    expect(codexDesktopLocaleNeedsChange('zh-CN', 'system')).toBe(true)
  })

  it('changes only the desktop locale override and persists an explicit system preference', () => {
    const original = '# keep\nmodel = "gpt-5"\n\n[desktop]\n# note\ntelemetry = false\n\n[other]\nvalue = 1\n'
    const chinese = updateCodexDesktopLocaleContent(original, 'zh-CN')
    expect(chinese).toContain('localeOverride = "zh-CN"')
    expect(chinese).toContain('# note')
    expect(chinese).toContain('[other]')
    expect(readCodexDesktopLocale(chinese)).toBe('zh-CN')

    const system = updateCodexDesktopLocaleContent(chinese, 'system')
    expect(system).toContain('localeOverride = "system"')
    expect(system).toContain('telemetry = false')
    expect(readCodexDesktopLocale(system)).toBe('system')
  })

  it('records system language even when the desktop table does not exist', () => {
    const result = updateCodexDesktopLocaleContent('model = "gpt-5"\n', 'system')
    expect(TOML.parse(result)).toEqual({ model: 'gpt-5', desktop: { localeOverride: 'system' } })
  })

  it.each(['"', "'"])('updates quoted TOML tables and keys without changing comments (%s)', (quote) => {
    const original = `# user settings\r\nmodel = "gpt-5"\r\n[${quote}desktop${quote}] # desktop preferences\r\n  ${quote}localeOverride${quote} = "en-US#old" # language\r\ntelemetry = false\r\n`
    const result = updateCodexDesktopLocaleContent(original, 'zh-CN')
    expect(result).toBe(original.replace('en-US#old', 'zh-CN'))
    expect(readCodexDesktopLocale(result)).toBe('zh-CN')
  })

  it.each([
    'desktop = { localeOverride = "en-US", telemetry = false }\nmodel = "gpt-5"\n',
    'desktop.localeOverride = "en-US"\ndesktop.telemetry = false\nmodel = "gpt-5"\n',
    'model = "gpt-5"\n[desktop]\ntelemetry = false\nlocaleOverride = """en-US"""\n',
  ])('preserves all values while updating a nonstandard valid TOML representation', (original) => {
    const expected = TOML.parse(original)
    ;(expected.desktop as Record<string, unknown>).localeOverride = 'zh-CN'
    expect(TOML.parse(updateCodexDesktopLocaleContent(original, 'zh-CN'))).toEqual(expected)
  })

  it('does not change table-like lines inside a multiline user string', () => {
    const original = 'instructions = """\n[desktop]\nlocaleOverride = "en-US"\n"""\n\n[desktop]\ntelemetry = false\n'
    const expected = TOML.parse(original)
    ;(expected.desktop as Record<string, unknown>).localeOverride = 'zh-CN'
    expect(TOML.parse(updateCodexDesktopLocaleContent(original, 'zh-CN'))).toEqual(expected)
  })

  it('keeps a following array table separate from desktop language settings', () => {
    const original = '[desktop]\ntelemetry = false\n[[profiles]]\nlocaleOverride = "unrelated"\n'
    const result = updateCodexDesktopLocaleContent(original, 'zh-CN')
    expect(result).toContain('[[profiles]]\nlocaleOverride = "unrelated"')
    expect(TOML.parse(result)).toEqual({ desktop: { telemetry: false, localeOverride: 'zh-CN' }, profiles: [{ localeOverride: 'unrelated' }] })
  })

  it('rejects malformed TOML and scalar desktop settings before changing anything', () => {
    expect(() => updateCodexDesktopLocaleContent('[desktop\n', 'zh-CN')).toThrow('无法解析')
    expect(() => updateCodexDesktopLocaleContent('desktop = true\n', 'zh-CN')).toThrow('不是配置表')
  })

  it('detects the local official resource set without a network request', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-'))
    const install = makeInstall(root)
    const codexHome = path.join(root, '.codex')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[desktop]\nlocaleOverride = "zh-CN"\n', 'utf8')

    const status = inspectCodexDesktopLocale({
      codexHome,
      installed: true,
      version: '26.810.7004.0',
      installDirectory: install,
      running: true,
      platform: 'win32',
    })

    expect(status).toMatchObject({
      configuredLocale: 'zh-CN',
      effectiveLocale: 'zh-CN',
      needsRestart: true,
      error: null,
      chineseResources: {
        available: true,
        frontendChunk: true,
        menuLocale: true,
        pakLocale: true,
      },
    })
  })

  it('detects Chinese resources stored inside a real app.asar archive', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-asar-'))
    const install = path.join(root, 'OpenAI.Codex_26.818.3698.0_x64__test')
    const source = path.join(root, 'asar-source')
    const archive = path.join(install, 'app', 'resources', 'app.asar')
    fs.mkdirSync(path.join(source, 'webview', 'assets'), { recursive: true })
    fs.mkdirSync(path.join(source, 'native-menu-locales'), { recursive: true })
    fs.mkdirSync(path.dirname(archive), { recursive: true })
    fs.mkdirSync(path.join(install, 'app', 'locales'), { recursive: true })
    fs.writeFileSync(path.join(source, 'webview', 'assets', 'zh-CN-hash.js'), 'export default {}', 'utf8')
    fs.writeFileSync(path.join(source, 'native-menu-locales', 'zh-CN.json'), '{}', 'utf8')
    fs.writeFileSync(path.join(install, 'app', 'locales', 'zh-CN.pak'), 'pak', 'utf8')
    await asar.createPackage(source, archive)

    const codexHome = path.join(root, '.codex')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[desktop]\nlocaleOverride = "zh-CN"\n', 'utf8')
    const status = inspectCodexDesktopLocale({
      codexHome,
      installed: true,
      version: '26.818.3698.0',
      installDirectory: install,
      running: false,
      platform: 'win32',
    })

    expect(status.chineseResources).toMatchObject({
      available: true,
      frontendChunk: true,
      menuLocale: true,
      pakLocale: true,
    })
  })

  it('reports missing local chunks separately from a saved language setting', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-missing-'))
    const install = makeInstall(root, { frontend: false })
    const codexHome = path.join(root, '.codex')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[desktop]\nlocaleOverride = "zh-CN"\n', 'utf8')

    const status = inspectCodexDesktopLocale({
      codexHome,
      installed: true,
      version: '26.500.0.0',
      installDirectory: install,
      running: false,
      platform: 'win32',
    })

    expect(status.configuredLocale).toBe('zh-CN')
    expect(status.chineseResources.available).toBe(false)
    expect(status.chineseResources.frontendChunk).toBe(false)
  })

  it.each(['app-root', 'unpacked'])('detects a supported alternative application layout (%s)', (layout) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-layout-'))
    const install = makeInstall(root)
    const appDirectory = path.join(install, 'app')
    const asarDirectory = path.join(appDirectory, 'resources', 'app.asar')
    const resourceRoot = layout === 'unpacked' ? path.join(appDirectory, 'resources', 'app') : asarDirectory
    if (layout === 'unpacked') fs.renameSync(asarDirectory, resourceRoot)
    fs.renameSync(path.join(resourceRoot, 'webview', 'assets', 'zh-CN-jSttwbeY.js'), path.join(resourceRoot, 'webview', 'assets', 'zh_CN.hash.js'))
    fs.renameSync(path.join(resourceRoot, 'native-menu-locales', 'zh-CN.json'), path.join(resourceRoot, 'native-menu-locales', 'zh_CN.json'))
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.818.3698.0',
      installDirectory: appDirectory, running: false, platform: 'win32',
    })
    expect(status.chineseResources).toEqual({ available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot })
  })

  it('does not combine incomplete resources from different layouts into a complete installation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-mixed-'))
    const install = makeInstall(root, { menu: false })
    const menuDirectory = path.join(install, 'resources', 'app.asar', 'native-menu-locales')
    fs.mkdirSync(menuDirectory, { recursive: true })
    fs.writeFileSync(path.join(menuDirectory, 'zh-CN.json'), '{}', 'utf8')
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: null,
      installDirectory: install, running: false, platform: 'win32',
    })
    expect(status.chineseResources.available).toBe(false)
  })

  it('detects the locale resources in a macOS application bundle', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-macos-'))
    const install = path.join(root, 'Codex.app')
    const resourceRoot = path.join(install, 'Contents', 'Resources', 'app.asar')
    const localeDirectory = path.join(install, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources', 'zh_CN.lproj')
    fs.mkdirSync(path.join(resourceRoot, 'webview', 'assets'), { recursive: true })
    fs.mkdirSync(path.join(resourceRoot, 'native-menu-locales'), { recursive: true })
    fs.mkdirSync(localeDirectory, { recursive: true })
    fs.writeFileSync(path.join(resourceRoot, 'webview', 'assets', 'zh-CN-hash.js'), 'export default {}', 'utf8')
    fs.writeFileSync(path.join(resourceRoot, 'native-menu-locales', 'zh-CN.json'), '{}', 'utf8')
    fs.writeFileSync(path.join(localeDirectory, 'locale.pak'), 'pak', 'utf8')
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: null,
      installDirectory: install, running: false, platform: 'darwin',
    })
    expect(status.chineseResources).toEqual({ available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot })
  })

  // Shape reported from a Mac mini running ChatGPT 26.1007.71326 ("Powered by Codex & OWL"):
  // no Electron Framework.framework at all, Chinese web and menu resources inside app.asar.
  it('detects Chinese in a macOS bundle that no longer ships the Electron framework', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-macos-owl-'))
    const install = path.join(root, 'ChatGPT.app')
    const source = path.join(root, 'asar-source')
    const archive = path.join(install, 'Contents', 'Resources', 'app.asar')
    fs.mkdirSync(path.join(source, 'webview', 'assets'), { recursive: true })
    fs.mkdirSync(path.join(source, 'native-menu-locales'), { recursive: true })
    fs.mkdirSync(path.dirname(archive), { recursive: true })
    fs.writeFileSync(path.join(source, 'webview', 'assets', 'zh-CN-3727db380fd4.js'), 'export default {}', 'utf8')
    fs.writeFileSync(path.join(source, 'webview', 'assets', 'zh-Hans-e6f25777cd0b.js'), 'export default {}', 'utf8')
    fs.writeFileSync(path.join(source, 'native-menu-locales', 'zh-CN.json'), '{}', 'utf8')
    await asar.createPackage(source, archive)

    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.1007.71326',
      installDirectory: install, running: false, platform: 'darwin',
    })
    expect(status.chineseResources).toEqual({ available: true, frontendChunk: true, menuLocale: true, pakLocale: false, resourceRoot: archive })
  })

  it.each(['frontend', 'menu'] as const)('still needs the %s resource in a macOS bundle', async (missing) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-macos-partial-'))
    const install = path.join(root, 'ChatGPT.app')
    const source = path.join(root, 'asar-source')
    const archive = path.join(install, 'Contents', 'Resources', 'app.asar')
    fs.mkdirSync(path.join(source, 'webview', 'assets'), { recursive: true })
    fs.mkdirSync(path.join(source, 'native-menu-locales'), { recursive: true })
    fs.mkdirSync(path.dirname(archive), { recursive: true })
    fs.writeFileSync(path.join(source, 'webview', 'assets', missing === 'frontend' ? 'index-hash.js' : 'zh-CN-hash.js'), 'export default {}', 'utf8')
    fs.writeFileSync(path.join(source, 'native-menu-locales', missing === 'menu' ? 'en.json' : 'zh-CN.json'), '{}', 'utf8')
    await asar.createPackage(source, archive)

    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.1007.71326',
      installDirectory: install, running: false, platform: 'darwin',
    })
    expect(status.chineseResources.available).toBe(false)
    expect(status.chineseResources.frontendChunk).toBe(missing !== 'frontend')
    expect(status.chineseResources.menuLocale).toBe(missing !== 'menu')
  })

  // Shape of the official 26.1201 packages (Windows MSIX 26.1201.5006.0, Mac ChatGPT 26.1201.41126): app.asar only
  // keeps the main process and native-menu-locales; the web UI moved into a sibling webview.asar, which Codex
  // prefers whenever it exists, with the Chinese strings at webview/assets/locales/zh-CN.keys.<hash>.<hash>.json.codex-gzip.
  async function makeSplitWebviewInstall(root: string, platform: 'win32' | 'darwin', webviewFiles: string[]) {
    const install = platform === 'win32' ? path.join(root, 'OpenAI.Codex_26.1201.5006.0_x64__test') : path.join(root, 'ChatGPT.app')
    const resources = platform === 'win32' ? path.join(install, 'app', 'resources') : path.join(install, 'Contents', 'Resources')
    const appSource = path.join(root, 'app-source')
    const webviewSource = path.join(root, 'webview-source')
    fs.mkdirSync(path.join(appSource, '.vite', 'build'), { recursive: true })
    fs.mkdirSync(path.join(appSource, 'native-menu-locales'), { recursive: true })
    fs.writeFileSync(path.join(appSource, '.vite', 'build', 'early-bootstrap.js'), '', 'utf8')
    fs.writeFileSync(path.join(appSource, 'native-menu-locales', 'zh-CN.json'), '{}', 'utf8')
    for (const file of ['webview/index.html', ...webviewFiles]) {
      fs.mkdirSync(path.dirname(path.join(webviewSource, file)), { recursive: true })
      fs.writeFileSync(path.join(webviewSource, file), '', 'utf8')
    }
    fs.mkdirSync(resources, { recursive: true })
    await asar.createPackage(appSource, path.join(resources, 'app.asar'))
    await asar.createPackage(webviewSource, path.join(resources, 'webview.asar'))
    if (platform === 'win32') {
      fs.mkdirSync(path.join(install, 'app', 'locales'), { recursive: true })
      fs.writeFileSync(path.join(install, 'app', 'locales', 'zh-CN.pak'), 'pak', 'utf8')
    }
    return { install, appArchive: path.join(resources, 'app.asar') }
  }

  it.each(['win32', 'darwin'] as const)('detects Chinese in the separate webview.asar that 26.1201 ships (%s)', async (platform) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-split-webview-'))
    const { install, appArchive } = await makeSplitWebviewInstall(root, platform, [
      'webview/assets/index-0f1e2d3c.js',
      'webview/assets/locales/en-US.keys.4b3fe023b4a1cd76.0a1b2c3d4e5f6a7b.json.codex-gzip',
      'webview/assets/locales/zh-CN.keys.4b3fe023b4a1cd76.568fc325f482a18b.json.codex-gzip',
      'webview/assets/locales/zh-TW.keys.4b3fe023b4a1cd76.2bd53b881cfd7ed4.json.codex-gzip',
    ])
    const codexHome = path.join(root, '.codex')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[desktop]\nlocaleOverride = "zh-CN"\n', 'utf8')
    const status = inspectCodexDesktopLocale({
      codexHome, installed: true, version: '26.1201.5006.0',
      installDirectory: install, running: false, platform,
    })
    expect(status.chineseResources).toEqual({ available: true, frontendChunk: true, menuLocale: true, pakLocale: platform === 'win32', resourceRoot: appArchive })
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch(status)).toBe(true)
  })

  it.each([
    ['with only other languages', ['webview/assets/index-0f1e2d3c.js', 'webview/assets/locales/en-US.keys.0a1b.2c3d.json.codex-gzip', 'webview/assets/locales/zh-TW.keys.0a1b.2c3d.json.codex-gzip', 'webview/assets/locales/zh-HK.keys.0a1b.2c3d.json.codex-gzip']],
    ['with the Chinese strings outside the folder Codex reads', ['assets/locales/zh-CN.keys.0a1b.2c3d.json.codex-gzip', 'other/webview/assets/locales/zh-CN.keys.0a1b.2c3d.json.codex-gzip']],
  ])('does not detect Chinese from a separate webview.asar %s', async (_case, webviewFiles) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-split-webview-missing-'))
    const { install } = await makeSplitWebviewInstall(root, 'win32', webviewFiles)
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.1201.5006.0',
      installDirectory: install, running: false, platform: 'win32',
    })
    // The files say no Chinese; only the version rule below turns that into an assumed yes.
    expect(status.chineseResources).toMatchObject({ frontendChunk: false, menuLocale: true, pakLocale: true, inferredFromVersion: true })
  })

  // Windows MSIX 26.1212.4238.0 as unpacked on a customer machine on 2026-12-15: the app now runs on OpenAI's own
  // Chromium shell (app/ChatGPT.exe + chrome.dll, owl-electron-app.json says runtimeName "owl"), but the three
  // Chinese pieces sit exactly where 26.1201 put them.
  it('detects Chinese in the 26.1212 Windows package without falling back to the version rule', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-1212-'))
    const { install, appArchive } = await makeSplitWebviewInstall(root, 'win32', [
      'webview/assets/async/785732.dc176e03e0.js',
      'webview/assets/locales/en-US.keys.71a9de011b4456bd.0d5f4c2a9e8b7a61.json.codex-gzip',
      'webview/assets/locales/zh-CN.keys.71a9de011b4456bd.81a8056e6f7e1b99.json.codex-gzip',
      'webview/assets/locales/zh-HK.keys.71a9de011b4456bd.a8dd41877f434244.json.codex-gzip',
      'webview/assets/locales/zh-TW.keys.71a9de011b4456bd.ee072b74a5670b03.json.codex-gzip',
    ])
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.1212.4238.0',
      installDirectory: install, running: false, platform: 'win32',
    })
    expect(status.chineseResources).toEqual({ available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: appArchive })
  })

  it.each([
    ['win32', '26.1215.1000.0'],
    ['darwin', '26.1215.41000'],
    ['win32', '27.105.3000.0'],
  ] as const)('keeps Chinese on for a %s %s build whose Chinese files moved somewhere unknown', async (platform, version) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-moved-'))
    const { install } = await makeSplitWebviewInstall(root, platform, [
      'webview/assets/index-0f1e2d3c.js',
      'webview/i18n/zh-CN.0a1b2c3d.bin',
    ])
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version,
      installDirectory: install, running: false, platform,
    })
    expect(status.chineseResources).toMatchObject({ available: true, frontendChunk: false, inferredFromVersion: true })
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch(status)).toBe(true)
    expect(shouldAutoConfigureCodexDesktopChineseLocale(status)).toBe(true)
  })

  it.each([
    ['an older build', '26.1120.6357.0'],
    ['an unreadable version', 'unknown'],
    ['no version', null],
  ] as const)('still reports missing Chinese for %s', async (_case, version) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-old-missing-'))
    const { install } = await makeSplitWebviewInstall(root, 'win32', ['webview/assets/index-0f1e2d3c.js'])
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version,
      installDirectory: install, running: false, platform: 'win32',
    })
    expect(status.chineseResources.available).toBe(false)
    expect(status.chineseResources.inferredFromVersion).toBeUndefined()
    expect(shouldDefaultToCodexDesktopChineseRuntimePatch(status)).toBe(false)
  })

  it('does not assume Chinese for a Codex that is not installed', () => {
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(os.tmpdir(), 'xingmang-codex-locale-absent', '.codex'), installed: false, version: '26.1212.4238.0',
      installDirectory: null, running: false, platform: 'win32',
    })
    expect(status.chineseResources.available).toBe(false)
  })

  it('reads the Chinese-shipping cutoff from the first two parts of both version styles', () => {
    expect(codexDesktopShipsChineseByVersion('26.1201.5006.0')).toBe(true)
    expect(codexDesktopShipsChineseByVersion(' 26.1212.41427 ')).toBe(true)
    expect(codexDesktopShipsChineseByVersion('27.101')).toBe(true)
    expect(codexDesktopShipsChineseByVersion('26.1123.13983.0')).toBe(false)
    expect(codexDesktopShipsChineseByVersion('26.930.21537')).toBe(false)
    expect(codexDesktopShipsChineseByVersion('25.1231.1.0')).toBe(false)
    expect(codexDesktopShipsChineseByVersion('26.1212.4238.0.1')).toBe(false)
    expect(codexDesktopShipsChineseByVersion('')).toBe(false)
    expect(codexDesktopShipsChineseByVersion(null)).toBe(false)
    expect(codexDesktopShipsChineseByVersion(undefined)).toBe(false)
  })

  // 复查 D6：每次点「打开」都要认一遍，3.9 MB 的目录头不该每次在主进程上同步重读。
  describe('reading archive headers on the main process', () => {
    afterEach(() => { vi.restoreAllMocks() })

    function inspectSplit(
      install: string,
      root: string,
      onAsarHeaderTooLarge?: (archive: string, headerBytes: number, limit: number) => void,
      version: string | null = '26.1201.5006.0',
    ) {
      return inspectCodexDesktopLocale({
        codexHome: path.join(root, '.codex'), installed: true, version,
        installDirectory: install, running: false, platform: 'win32', onAsarHeaderTooLarge,
      })
    }

    it('reads an unchanged archive once and again only after Codex replaces it', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-cache-'))
      const { install } = await makeSplitWebviewInstall(root, 'win32', [
        'webview/assets/locales/zh-CN.keys.4b3fe023b4a1cd76.568fc325f482a18b.json.codex-gzip',
      ])
      const webview = path.join(install, 'app', 'resources', 'webview.asar')
      const opened = vi.spyOn(fs, 'openSync')
      expect(inspectSplit(install, root).chineseResources.available).toBe(true)
      const firstOpens = opened.mock.calls.filter(([file]) => file === webview).length
      expect(firstOpens).toBe(1)

      expect(inspectSplit(install, root).chineseResources.available).toBe(true)
      expect(opened.mock.calls.filter(([file]) => file === webview)).toHaveLength(firstOpens)

      // An update swaps the file: different size or time, so it is read again.
      const replacement = path.join(root, 'replacement-source')
      fs.mkdirSync(path.join(replacement, 'webview', 'assets', 'locales'), { recursive: true })
      fs.writeFileSync(path.join(replacement, 'webview', 'index.html'), '', 'utf8')
      fs.writeFileSync(path.join(replacement, 'webview', 'assets', 'locales', 'en-US.keys.0a1b.2c3d.json.codex-gzip'), '', 'utf8')
      await asar.createPackage(replacement, webview)
      const later = new Date(Date.now() + 60_000)
      fs.utimesSync(webview, later, later)
      // 重读后文件里认不出中文了（frontendChunk 变 false）；26.1201 这一版靠版本兜底仍当作有。
      expect(inspectSplit(install, root).chineseResources).toMatchObject({ available: true, frontendChunk: false, inferredFromVersion: true })
      expect(opened.mock.calls.filter(([file]) => file === webview)).toHaveLength(firstOpens + 1)
    })

    it('does not find Chinese behind an oversized header, and reports it once per file', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-oversized-'))
      const { install } = await makeSplitWebviewInstall(root, 'win32', [])
      const webview = path.join(install, 'app', 'resources', 'webview.asar')
      const prefix = Buffer.alloc(32)
      prefix.writeUInt32LE(9 * 1024 * 1024, 12)
      fs.writeFileSync(webview, prefix)
      const reported = vi.fn()

      // 文件这一层认不出；版本读不到时就是没有，26.1201 起的版本按版本兜底当作有。
      expect(inspectSplit(install, root, reported, null).chineseResources).toMatchObject({ available: false, frontendChunk: false, menuLocale: true })
      expect(reported).toHaveBeenCalledOnce()
      expect(inspectSplit(install, root, reported).chineseResources).toMatchObject({ available: true, frontendChunk: false, menuLocale: true, inferredFromVersion: true })
      expect(reported).toHaveBeenCalledOnce()
      expect(reported).toHaveBeenCalledWith(webview, 9 * 1024 * 1024, 8 * 1024 * 1024)

      inspectSplit(install, root, reported)
      expect(reported).toHaveBeenCalledOnce()

      // A logger that throws must not turn into a failed detection.
      const throwing = vi.fn(() => { throw new Error('log down') })
      const later = new Date(Date.now() + 60_000)
      fs.utimesSync(webview, later, later)
      expect(inspectSplit(install, root, throwing, null).chineseResources.available).toBe(false)
      expect(throwing).toHaveBeenCalledOnce()
    })
  })

  it('keeps requiring the Chromium locale pack on Windows', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-windows-pak-'))
    const install = makeInstall(root, { pak: false })
    const status = inspectCodexDesktopLocale({
      codexHome: path.join(root, '.codex'), installed: true, version: '26.810.7004.0',
      installDirectory: install, running: false, platform: 'win32',
    })
    expect(status.chineseResources).toMatchObject({ available: false, frontendChunk: true, menuLocale: true, pakLocale: false })
  })

  it('writes safely under the selected CODEX_HOME and validates the result', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-write-'))
    const codexHome = path.join(root, '.codex')
    const configPath = await writeCodexDesktopLocale({ codexHome }, 'zh-CN')
    expect(configPath).toBe(path.join(codexHome, 'config.toml'))
    expect(readCodexDesktopLocale(fs.readFileSync(configPath, 'utf8'))).toBe('zh-CN')
    await writeCodexDesktopLocale({ codexHome }, 'system')
    expect(readCodexDesktopLocale(fs.readFileSync(configPath, 'utf8'))).toBe('system')
    expect(shouldAutoConfigureCodexDesktopChineseLocale({
      installed: true,
      configuredLocale: readCodexDesktopLocale(fs.readFileSync(configPath, 'utf8')),
      error: null,
      chineseResources: { available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: null },
    })).toBe(false)
  })

  it('keeps comments, leaves a backup, and skips the write when the language is already set', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-backup-'))
    const configPath = path.join(root, 'config.toml')
    const original = '# 客户自己写的说明\nmodel = "gpt-5" # 常用\n'
    fs.writeFileSync(configPath, original, 'utf8')
    const backups = () => fs.readdirSync(root).filter((name) => name.startsWith('config.toml.bak.'))

    await writeCodexDesktopLocale({ codexHome: root }, 'zh-CN')
    expect(fs.readFileSync(configPath, 'utf8').startsWith(original)).toBe(true)
    expect(readCodexDesktopLocale(fs.readFileSync(configPath, 'utf8'))).toBe('zh-CN')
    expect(backups()).toHaveLength(1)
    expect(fs.readFileSync(path.join(root, backups()[0]), 'utf8')).toBe(original)

    await writeCodexDesktopLocale({ codexHome: root }, 'zh-CN')
    expect(backups()).toHaveLength(1)
  })

  it('keeps the original file untouched if an existing configuration is malformed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-locale-invalid-'))
    const configPath = path.join(root, 'config.toml')
    const original = '[desktop]\nlocaleOverride = "unfinished\n'
    fs.writeFileSync(configPath, original, 'utf8')
    await expect(writeCodexDesktopLocale({ codexHome: root }, 'zh-CN')).rejects.toThrow('未修改')
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })
})
