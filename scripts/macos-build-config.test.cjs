const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { API_SITE_UPDATE_URL, NEW_UPDATE_URL } = require('./update-release-utils.cjs')
const { BUILD_MODE_ENVIRONMENT_NAMES } = require('./run-macos-free-build.cjs')
const { MICROPHONE_USAGE_DESCRIPTION, UNUSED_ELECTRON_USAGE_DESCRIPTION_KEYS } = require('./verify-macos-free-artifacts.cjs')

const root = path.resolve(__dirname, '..')
const configPath = path.join(root, 'electron-builder.config.cjs')
const packageJson = require(path.join(root, 'package.json'))

const STRICT_ENTITLEMENT_KEYS = ['com.apple.security.cs.allow-jit', 'com.apple.security.device.audio-input']
const LIBRARY_VALIDATION_ESCAPE = 'com.apple.security.cs.disable-library-validation'

// 这些用例靠 spawn 一个子进程加载 electron-builder.config.cjs 来观察它的判断，
// 所以子进程看到的构建模式变量必须由用例自己说了算。直接摊开 process.env 会让
// 结果取决于谁在跑：`release:build:unsigned` 的发布门禁自己就带着
// XINGMANG_UNSIGNED_RELEASE=1 跑 npm test，配置于是在用例的断言之前先抛「两种
// 发布模式不能同时启用」，五条用例一起红，而在开发机上它们全绿。
function cleanBuildEnvironment() {
  const environment = { ...process.env }
  for (const name of BUILD_MODE_ENVIRONMENT_NAMES) delete environment[name]
  return environment
}

function entitlementKeys(relativePath) {
  const contents = fs.readFileSync(path.join(root, relativePath), 'utf8')
  const dictionary = contents.slice(contents.indexOf('<dict>'), contents.indexOf('</dict>'))
  return [...dictionary.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1])
}

function loadConfig({
  releaseMode = false,
  freeReleaseMode = false,
  localBuildMode = false,
  signingIdentity,
  ephemeralSigning = false,
  signingSha1,
  keychainPath,
  updateDev = false,
  unsignedRelease = false,
  testingBuild = false,
  packageUi,
  ciBuild,
  deliveryBuild = false,
  updateUrl,
} = {}) {
  const result = spawnSync(process.execPath, ['-e', `
    const config = require(${JSON.stringify(configPath)})
    process.stdout.write(JSON.stringify({
      forceCodeSigning: config.forceCodeSigning,
      mac: config.mac,
      dmg: config.dmg,
      win: config.win,
      extraMetadata: config.extraMetadata,
      publish: config.publish,
    }))
  `], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: releaseMode ? '1' : '0',
      XINGMANG_MAC_FREE_RELEASE: freeReleaseMode ? '1' : '0',
      XINGMANG_LOCAL_BUILD: localBuildMode ? '1' : '0',
      CSC_NAME: signingIdentity || '',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      CSC_KEYCHAIN: keychainPath || '',
      ...(ephemeralSigning ? { CSC_FOR_PULL_REQUEST: 'true' } : { CSC_FOR_PULL_REQUEST: undefined }),
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: ephemeralSigning ? '1' : '0',
      XINGMANG_MAC_SIGNING_SHA1: signingSha1 || '',
      XINGMANG_UPDATE_DEV: updateDev ? '1' : '0',
      XINGMANG_UNSIGNED_RELEASE: unsignedRelease ? '1' : '0',
      XINGMANG_TESTING_BUILD: testingBuild ? '1' : '0',
      XINGMANG_DELIVERY_BUILD: deliveryBuild ? '1' : '0',
      ...(packageUi === undefined ? {} : { XINGMANG_UI: packageUi }),
      ...(ciBuild === undefined ? {} : { CI: String(ciBuild), GITHUB_WORKFLOW_REF: '' }),
      XINGMANG_UPDATE_URL: updateUrl || '',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('marks only 1.0 distribution builds for problem reports', () => {
  const delivery = { packageUi: '1.0', unsignedRelease: true, ciBuild: false, deliveryBuild: true }
  assert.equal(loadConfig(delivery).extraMetadata.xingmangProblemReports, true)
  const published = loadSiteConfig({
    XINGMANG_UI: '1.0', XINGMANG_UNSIGNED_RELEASE: '1', CI: 'true',
    GITHUB_WORKFLOW_REF: 'xufei5620/xingmang-ai-manager/.github/workflows/publish-release.yml@refs/heads/main',
  })
  assert.equal(published.status, 0, published.stderr)
  assert.equal(JSON.parse(published.stdout).extraMetadata.xingmangProblemReports, true)
  assert.equal(loadConfig({ ...delivery, unsignedRelease: false, freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' }).extraMetadata.xingmangProblemReports, true)
  for (const options of [
    { ...delivery, testingBuild: true }, { ...delivery, updateDev: true },
    { ...delivery, ciBuild: true }, { ...delivery, deliveryBuild: false }, { ...delivery, localBuildMode: true }, { ...delivery, packageUi: '' }, {},
  ]) assert.equal(Object.hasOwn(loadConfig(options).extraMetadata, 'xingmangProblemReports'), false)
})

function runBeforePack({ electronPlatformName, releaseMode = false, freeReleaseMode = false, signingIdentity }) {
  return spawnSync(process.execPath, ['-e', `
    const config = require(${JSON.stringify(configPath)})
    config.beforePack({ electronPlatformName: ${JSON.stringify(electronPlatformName)}, arch: 1 })
      .then(() => process.stdout.write('ok'))
      .catch((error) => { process.stderr.write(String(error && error.message)); process.exit(3) })
  `], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: releaseMode ? '1' : '0',
      XINGMANG_MAC_FREE_RELEASE: freeReleaseMode ? '1' : '0',
      XINGMANG_LOCAL_BUILD: '0',
      CSC_NAME: signingIdentity || '',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      CSC_FOR_PULL_REQUEST: undefined,
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '0',
      XINGMANG_UPDATE_DEV: '0',
      XINGMANG_UNSIGNED_RELEASE: '0',
      XINGMANG_UPDATE_URL: '',
      XINGMANG_ACCELERATION_BUNDLE_DIR: '',
    },
  })
}

test('macOS targets produce per-architecture DMG and ZIP candidates', () => {
  const config = loadConfig()

  assert.deepEqual(config.mac.target, [
    { target: 'dmg', arch: ['arm64', 'x64'] },
    { target: 'zip', arch: ['arm64', 'x64'] },
  ])
  assert.equal(config.mac.artifactName, 'XingMang-AI-Manager-${version}-${arch}.${ext}')
  assert.equal(config.mac.icon, 'assets/brand/v3/app-icon.icns')
  assert.equal(config.mac.category, 'public.app-category.developer-tools')
  assert.equal(config.mac.minimumSystemVersion, '13.0')
  assert.equal(config.mac.hardenedRuntime, true)
  assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }])
})

const everyMacBuildMode = [
  {},
  { localBuildMode: true },
  { releaseMode: true },
  { unsignedRelease: true },
  { freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' },
]

test('every macOS build explains each privacy prompt in plain Chinese', () => {
  // 已知34：系统弹「想要访问“文稿”文件夹中的文件」时，标题下面那行说明取自这几项；
  // 免费自签、本机、发布哪种包都得带上。
  const expected = {
    NSDocumentsFolderUsageDescription: '星芒把 AI 画的图、做的视频存进“文稿”里的 XingmangAI 文件夹；你放在“文稿”里的项目，也要读得到才能帮你打开。',
    NSDesktopFolderUsageDescription: '你放在桌面上的项目，星芒要读得到才能帮你用 AI 工具打开。',
    NSDownloadsFolderUsageDescription: '你放在“下载”里的项目，星芒要读得到才能帮你用 AI 工具打开。',
    NSRemovableVolumesUsageDescription: '你放在 U 盘、移动硬盘上的项目，星芒要读得到才能帮你用 AI 工具打开。',
    NSNetworkVolumesUsageDescription: '你放在共享盘上的项目，星芒要读得到才能帮你用 AI 工具打开。',
    NSMicrophoneUsageDescription: MICROPHONE_USAGE_DESCRIPTION,
  }
  assert.equal(MICROPHONE_USAGE_DESCRIPTION, '语音输入要用麦克风。你说的话只在这台 Mac 上识别，不会传出去。')
  for (const mode of everyMacBuildMode) {
    const described = Object.entries(loadConfig(mode).mac.extendInfo).filter(([, value]) => value !== null)
    assert.deepEqual(Object.fromEntries(described), expected)
  }
})

test('every macOS build deletes the English camera and audio capture descriptions Electron ships (SP-2)', () => {
  // electron-builder deletes a key whose extendInfo value is null; these two
  // are the ones the packaged-bundle verifier then requires to be gone.
  const expected = Object.fromEntries(UNUSED_ELECTRON_USAGE_DESCRIPTION_KEYS.map((key) => [key, null]))
  for (const mode of everyMacBuildMode) {
    const deleted = Object.entries(loadConfig(mode).mac.extendInfo).filter(([, value]) => value === null)
    assert.deepEqual(Object.fromEntries(deleted), expected)
  }
})

test('electron-builder turns the configured Info.plist into one without the unused English descriptions (SP-2)', () => {
  // Runs the installed electron-builder's own Info.plist step over the usage
  // descriptions Electron 45.1.0 ships (shell/browser/resources/mac/Info.plist),
  // so the null-deletes-the-key behaviour this config relies on is exercised
  // rather than read off its source. Bluetooth stays: see the config's comment.
  const electronDefaults = {
    NSMicrophoneUsageDescription: 'This app needs access to the microphone',
    NSCameraUsageDescription: 'This app needs access to the camera',
    NSAudioCaptureUsageDescription: 'This app needs access to audio capture',
    NSBluetoothAlwaysUsageDescription: 'This app needs access to Bluetooth',
    NSBluetoothPeripheralUsageDescription: 'This app needs access to Bluetooth',
  }
  const result = spawnSync(process.execPath, ['-e', `
    // The package index first: requiring macPackager on its own trips a
    // circular import inside app-builder-lib.
    require('app-builder-lib')
    const { MacPackager } = require('app-builder-lib/out/macPackager')
    const config = require(${JSON.stringify(configPath)})
    const plist = ${JSON.stringify(electronDefaults)}
    const packager = {
      appInfo: { productFilename: 'XingMang', productName: 'XingMang', version: '1.2.3', buildVersion: '1.2.3', copyright: '' },
      platformSpecificBuildOptions: config.mac,
      config,
      getIconPath: async () => null,
    }
    MacPackager.prototype.applyCommonInfo.call(packager, plist, '/nonexistent/Contents')
      .then(() => process.stdout.write(JSON.stringify(plist)))
      .catch((error) => { process.stderr.write(String(error && error.stack)); process.exit(3) })
  `], {
    cwd: root,
    encoding: 'utf8',
    env: { ...cleanBuildEnvironment(), XINGMANG_LOCAL_BUILD: '1', CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
  })
  assert.equal(result.status, 0, result.stderr)
  const plist = JSON.parse(result.stdout)
  for (const key of UNUSED_ELECTRON_USAGE_DESCRIPTION_KEYS) assert.equal(Object.hasOwn(plist, key), false, key)
  assert.equal(plist.NSBluetoothAlwaysUsageDescription, electronDefaults.NSBluetoothAlwaysUsageDescription)
  assert.equal(plist.NSBluetoothPeripheralUsageDescription, electronDefaults.NSBluetoothPeripheralUsageDescription)
  assert.match(plist.NSDocumentsFolderUsageDescription, /星芒/)
  // Dictation asks for the microphone, so Electron's sentence is replaced rather than deleted.
  assert.equal(plist.NSMicrophoneUsageDescription, MICROPHONE_USAGE_DESCRIPTION)
})

test('macOS opens canvas project files in the app, named the way the import dialog names them', () => {
  // D92：双击 .xingcanvas 直接在画布里打开。name 是访达「种类」一栏的字；星芒自己定义的类型，所以是 Owner。
  for (const mode of [{}, { freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' }]) {
    assert.deepEqual(loadConfig(mode).mac.fileAssociations, [{ ext: 'xingcanvas', name: '星芒画布项目', role: 'Editor', rank: 'Owner' }])
  }
})

test('current package builds embed the new R2 update feed by default', () => {
  assert.equal(loadConfig().publish.url, NEW_UPDATE_URL)
})

test('explicit unsigned release mode keeps the updater enabled without forcing signing', () => {
  const config = loadConfig({ unsignedRelease: true })
  assert.equal(config.extraMetadata.xingmangLocalBuild, false)
  assert.equal(config.forceCodeSigning, false)
  assert.equal(config.publish.publisherName, undefined)
})

test('unsigned releases tell the main process that no installer signature is checked', () => {
  // The flag is what switches the updater to user-confirmed download/install
  // plus its own manifest digest check (M-02), so it has to track publisherName.
  const unsigned = loadConfig({ unsignedRelease: true })
  assert.equal(unsigned.extraMetadata.xingmangUnsignedRelease, true)
  assert.equal(unsigned.publish.publisherName, undefined)

  const signed = loadConfig({ releaseMode: true })
  assert.equal(signed.extraMetadata.xingmangUnsignedRelease, false)
  assert.deepEqual(signed.publish.publisherName, ['绍兴星芒文化传媒有限责任公司'])

  assert.equal(loadConfig().extraMetadata.xingmangUnsignedRelease, false)
  assert.equal(
    loadConfig({ unsignedRelease: true, localBuildMode: true }).extraMetadata.xingmangUnsignedRelease,
    false,
  )
})

test('macOS local builds use only an ad-hoc identity while release mode discovers one', () => {
  const localConfig = loadConfig()
  const releaseConfig = loadConfig({ releaseMode: true })

  assert.equal(localConfig.mac.identity, '-')
  assert.equal(localConfig.forceCodeSigning, false)
  assert.equal(localConfig.extraMetadata.xingmangLocalBuild, true)
  assert.equal(releaseConfig.mac.identity, undefined)
  assert.equal(releaseConfig.forceCodeSigning, true)
  assert.equal(releaseConfig.extraMetadata.xingmangLocalBuild, false)
})

test('notarization stays explicitly disabled in every build mode (P-23)', () => {
  // `false` is load-bearing, not a default: electron-builder only skips
  // notarization when the option is exactly false. Left undefined it derives
  // credentials from whatever APPLE_* variables happen to be exported and
  // uploads the app to Apple - on the very Mac that signs the free builds.
  for (const mode of [
    {},
    { localBuildMode: true },
    { releaseMode: true },
    { unsignedRelease: true },
    { freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' },
  ]) {
    // assert.equal also rejects undefined, which is the failure being guarded.
    assert.equal(loadConfig(mode).mac.notarize, false)
  }
})

test('packaging a macOS artifact under the Windows release channel fails closed (P-23)', () => {
  // A Developer ID signature without notarization packages cleanly and is then
  // refused by Gatekeeper on every customer machine, so the build must stop.
  const rejected = runBeforePack({ electronPlatformName: 'darwin', releaseMode: true })
  assert.equal(rejected.status, 3, rejected.stdout)
  assert.match(rejected.stderr, /XINGMANG_RELEASE=1|XINGMANG_MAC_FREE_RELEASE/)

  for (const allowed of [
    { electronPlatformName: 'win32', releaseMode: true },
    { electronPlatformName: 'darwin' },
    {
      electronPlatformName: 'darwin',
      freeReleaseMode: true,
      signingIdentity: 'XingMang Free Update Identity',
    },
  ]) {
    const result = runBeforePack(allowed)
    assert.equal(result.status, 0, result.stderr)
  }
})

test('explicit local build mode cannot inherit a public release mode', () => {
  for (const inheritedMode of [
    { releaseMode: true },
    { freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' },
  ]) {
    const config = loadConfig({ ...inheritedMode, localBuildMode: true })
    assert.equal(config.mac.notarize, false)
    assert.equal(config.mac.identity, '-')
    assert.equal(config.forceCodeSigning, false)
    assert.equal(config.extraMetadata.xingmangLocalBuild, true)
    assert.equal(config.publish.publisherName, undefined)
  }
})

test('ordinary build commands explicitly select local mode before electron-builder', () => {
  for (const name of ['build', 'build:mac', 'build:mac:dir']) {
    const command = packageJson.scripts[name]
    const builderIndex = command.indexOf('electron-builder')
    assert.notEqual(builderIndex, -1, `${name} must invoke electron-builder`)
    const environmentPrefix = command.slice(0, builderIndex)
    assert.match(environmentPrefix, /XINGMANG_LOCAL_BUILD=1/)
  }
})

test('free macOS releases use the selected persistent identity without notarization', () => {
  const freeConfig = loadConfig({
    freeReleaseMode: true,
    signingIdentity: 'XingMang Free Update Identity',
    updateUrl: 'https://updates.example.test/free',
  })

  assert.equal(freeConfig.mac.identity, 'XingMang Free Update Identity')
  assert.equal(freeConfig.mac.notarize, false)
  assert.equal(freeConfig.mac.timestamp, 'none')
  assert.equal(freeConfig.mac.sign, undefined)
  assert.equal(freeConfig.dmg.writeUpdateInfo, false)
  assert.equal(freeConfig.forceCodeSigning, true)
  assert.equal(freeConfig.extraMetadata.xingmangLocalBuild, false)
  assert.equal(freeConfig.publish.url, 'https://updates.example.test/free/')
})

test('CI free signing bypasses trusted-identity discovery only through the pinned custom signer', () => {
  const config = loadConfig({
    freeReleaseMode: true,
    signingIdentity: 'XingMang CI Free Update Identity',
    ephemeralSigning: true,
    signingSha1: 'CD'.repeat(20),
    keychainPath: '/private/tmp/xingmang-ci-signing.keychain-db',
    updateUrl: 'https://updates.example.test/free',
  })

  assert.equal(config.mac.identity, '-')
  assert.equal(config.mac.sign, './scripts/macos-ephemeral-signing.cjs')
  assert.equal(config.mac.notarize, false)
  assert.equal(config.mac.timestamp, 'none')
  assert.equal(config.forceCodeSigning, true)
  assert.equal(config.extraMetadata.xingmangLocalBuild, false)
})

// 两套包（yoyo 2026-12-03 选「两包」）：应用身份、名字、安装文件名、签名都一样，客户电脑上只有一个星芒；
// 历史站那套只多一项包里的标记、换一个更新目录。不加开关的包一项都不多。
function loadSiteConfig(overrides) {
  return spawnSync(process.execPath, ['-e', `
    const config = require(${JSON.stringify(configPath)})
    process.stdout.write(JSON.stringify({
      appId: config.appId,
      productName: config.productName,
      protocols: config.protocols,
      forceCodeSigning: config.forceCodeSigning,
      mac: config.mac,
      dmg: config.dmg,
      win: config.win,
      nsis: config.nsis,
      extraMetadata: config.extraMetadata,
      publish: config.publish,
    }))
  `], {
    cwd: root,
    encoding: 'utf8',
    env: { ...cleanBuildEnvironment(), XINGMANG_DELIVERY_BUILD: '0', GITHUB_WORKFLOW_REF: '', CSC_IDENTITY_AUTO_DISCOVERY: 'false', ...overrides },
  })
}

test('the history-site package differs from the main one only in its update directory and package marker', () => {
  for (const mode of [
    { XINGMANG_UNSIGNED_RELEASE: '1' },
    { XINGMANG_MAC_FREE_RELEASE: '1', CSC_NAME: 'XingMang Free Update Identity' },
  ]) {
    const loaded = [mode, { ...mode, XINGMANG_PACKAGE_SITE: 'xm' }, { ...mode, XINGMANG_PACKAGE_SITE: 'api' }].map((overrides) => {
      const result = loadSiteConfig(overrides)
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    })
    const [unmarked, mainSite, historySite] = loaded
    assert.deepEqual(mainSite, unmarked)
    assert.equal('xingmangPackageSite' in unmarked.extraMetadata, false)
    assert.equal('xingmangUi' in unmarked.extraMetadata, false)
    assert.equal(unmarked.publish.url, NEW_UPDATE_URL)
    assert.equal(historySite.extraMetadata.xingmangPackageSite, 'api')
    assert.equal(historySite.publish.url, API_SITE_UPDATE_URL)
    const { xingmangPackageSite, ...historyMetadata } = historySite.extraMetadata
    assert.deepEqual(
      { ...historySite, extraMetadata: historyMetadata, publish: { ...historySite.publish, url: null } },
      { ...unmarked, publish: { ...unmarked.publish, url: null } },
    )
  }
})

test('XINGMANG_UI=1.0 only adds xingmangUi metadata without changing product identity or update feed', () => {
  const unmarked = JSON.parse(loadSiteConfig({ XINGMANG_UNSIGNED_RELEASE: '1' }).stdout)
  const uiNext = JSON.parse(loadSiteConfig({ XINGMANG_UNSIGNED_RELEASE: '1', XINGMANG_UI: '1.0' }).stdout)
  assert.equal('xingmangUi' in unmarked.extraMetadata, false)
  assert.equal(uiNext.extraMetadata.xingmangUi, '1.0')
  const { xingmangUi, ...nextMetadata } = uiNext.extraMetadata
  assert.deepEqual(
    { ...uiNext, extraMetadata: nextMetadata },
    unmarked,
  )
})

test('a garbled package site or the other site\'s update directory stops the build before anything is produced', () => {
  for (const value of ['sub2api', 'API', '1']) {
    const garbled = loadSiteConfig({ XINGMANG_PACKAGE_SITE: value })
    assert.notEqual(garbled.status, 0, value)
    assert.match(garbled.stderr, /XINGMANG_PACKAGE_SITE 只接受精确的 xm 或 api/)
  }
  const mixed = loadSiteConfig({ XINGMANG_PACKAGE_SITE: 'api', XINGMANG_UPDATE_URL: NEW_UPDATE_URL })
  assert.notEqual(mixed.status, 0)
  assert.match(mixed.stderr, /历史站的包不能用星芒站的更新目录/)
  const reversed = loadSiteConfig({ XINGMANG_UPDATE_URL: API_SITE_UPDATE_URL })
  assert.notEqual(reversed.status, 0)
  assert.match(reversed.stderr, /星芒站的包不能用历史站的更新目录/)
})

test('only test packages tell the main process to file crash reports as testing (R4)', () => {
  const ephemeral = {
    freeReleaseMode: true,
    signingIdentity: 'XingMang CI Free Update Identity',
    ephemeralSigning: true,
    signingSha1: 'CD'.repeat(20),
    keychainPath: '/private/tmp/xingmang-ci-signing.keychain-db',
  }
  // package-for-testing 的两份：Windows 走正式那条 release:build:unsigned 再加标记；
  // macOS 是一次性身份签的，不用标记也认得出。
  assert.equal(loadConfig({ unsignedRelease: true, testingBuild: true }).extraMetadata.xingmangTestingBuild, true)
  assert.equal(loadConfig(ephemeral).extraMetadata.xingmangTestingBuild, true)
  assert.equal(loadConfig({ ...ephemeral, testingBuild: true }).extraMetadata.xingmangTestingBuild, true)

  // 正式发布的包一律不是测试包。
  assert.equal(loadConfig({ unsignedRelease: true }).extraMetadata.xingmangTestingBuild, false)
  assert.equal(loadConfig({ releaseMode: true }).extraMetadata.xingmangTestingBuild, false)
  assert.equal(
    loadConfig({ freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' }).extraMetadata.xingmangTestingBuild,
    false,
  )
  // 本机快包根本不报崩溃，标记对它没有意义，写成 false 才是实话。
  assert.equal(loadConfig().extraMetadata.xingmangTestingBuild, false)
  assert.equal(loadConfig({ localBuildMode: true, testingBuild: true }).extraMetadata.xingmangTestingBuild, false)
})

test('the testing marker fails closed on anything but exact 0 or 1, and never rides a real Mac release', () => {
  const build = (overrides) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '0',
      XINGMANG_MAC_FREE_RELEASE: '0',
      XINGMANG_LOCAL_BUILD: '0',
      XINGMANG_UNSIGNED_RELEASE: '1',
      ...overrides,
    },
  })

  assert.equal(build({ XINGMANG_TESTING_BUILD: '1' }).status, 0)
  for (const marker of ['true', '01', ' 1']) {
    const result = build({ XINGMANG_TESTING_BUILD: marker })
    assert.notEqual(result.status, 0, `marker ${JSON.stringify(marker)} must fail closed`)
    assert.match(result.stderr, /XINGMANG_TESTING_BUILD/)
  }
  // 正式的 Mac 包被标成测试包，客户的崩溃报告就全落进 testing。
  const realMacRelease = build({
    XINGMANG_UNSIGNED_RELEASE: '0',
    XINGMANG_MAC_FREE_RELEASE: '1',
    CSC_NAME: 'XingMang Free Update Identity',
    XINGMANG_TESTING_BUILD: '1',
  })
  assert.notEqual(realMacRelease.status, 0)
  assert.match(realMacRelease.stderr, /XINGMANG_TESTING_BUILD/)
})

test('ephemeral signing rejects missing pins and every non-CI build mode', () => {
  for (const environment of [
    {
      XINGMANG_MAC_FREE_RELEASE: '0',
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
      XINGMANG_MAC_SIGNING_SHA1: 'CD'.repeat(20),
      CSC_KEYCHAIN: '/private/tmp/xingmang-ci-signing.keychain-db',
      CSC_FOR_PULL_REQUEST: 'true',
    },
    {
      XINGMANG_MAC_FREE_RELEASE: '1',
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
      XINGMANG_MAC_SIGNING_SHA1: '',
      CSC_KEYCHAIN: '/private/tmp/xingmang-ci-signing.keychain-db',
      CSC_FOR_PULL_REQUEST: 'true',
    },
    {
      XINGMANG_MAC_FREE_RELEASE: '1',
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
      XINGMANG_MAC_SIGNING_SHA1: 'CD'.repeat(20),
      CSC_KEYCHAIN: '',
      CSC_FOR_PULL_REQUEST: 'true',
    },
    {
      XINGMANG_MAC_FREE_RELEASE: '1',
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
      XINGMANG_MAC_SIGNING_SHA1: 'CD'.repeat(20),
      CSC_KEYCHAIN: '/private/tmp/xingmang-ci-signing.keychain-db',
      CSC_FOR_PULL_REQUEST: '',
    },
  ]) {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...cleanBuildEnvironment(),
        XINGMANG_RELEASE: '0',
        XINGMANG_LOCAL_BUILD: '0',
        CSC_NAME: 'XingMang CI Free Update Identity',
        XINGMANG_UPDATE_URL: 'https://updates.example.test/free',
        ...environment,
      },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ephemeral|SHA-1|keychain|CI/i)
  }
})

test('ephemeral signing mode rejects every non-empty marker other than exact 0 or 1', () => {
  for (const marker of ['true', '01', ' 1']) {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...cleanBuildEnvironment(),
        XINGMANG_RELEASE: '0',
        XINGMANG_MAC_FREE_RELEASE: '1',
        XINGMANG_LOCAL_BUILD: '0',
        XINGMANG_MAC_CI_EPHEMERAL_SIGNING: marker,
        XINGMANG_MAC_SIGNING_SHA1: 'CD'.repeat(20),
        CSC_NAME: 'XingMang CI Free Update Identity',
        CSC_KEYCHAIN: '/private/tmp/xingmang-ci-signing.keychain-db',
        CSC_FOR_PULL_REQUEST: 'true',
      },
    })
    assert.notEqual(result.status, 0, `marker ${JSON.stringify(marker)} must fail closed`)
    assert.match(result.stderr, /XINGMANG_MAC_CI_EPHEMERAL_SIGNING|0|1/)
  }
})

test('persistent signing rejects every electron-builder-truthy PR override', () => {
  for (const pullRequestValue of ['true', '1', '']) {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...cleanBuildEnvironment(),
        XINGMANG_RELEASE: '1',
        XINGMANG_MAC_FREE_RELEASE: '0',
        XINGMANG_LOCAL_BUILD: '0',
        XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '0',
        CSC_FOR_PULL_REQUEST: pullRequestValue,
      },
    })
    assert.notEqual(result.status, 0, `CSC_FOR_PULL_REQUEST=${JSON.stringify(pullRequestValue)} must fail closed`)
    assert.match(result.stderr, /CSC_FOR_PULL_REQUEST|PR|ephemeral|排练/i)
  }
})

test('the release-path rehearsal is its own permission and stays inside the free release mode', () => {
  const rehearse = (overrides) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '0',
      XINGMANG_MAC_FREE_RELEASE: '1',
      XINGMANG_LOCAL_BUILD: '0',
      XINGMANG_MAC_RELEASE_REHEARSAL: '1',
      CSC_NAME: 'XingMang Release Rehearsal Identity',
      CSC_FOR_PULL_REQUEST: 'true',
      ...overrides,
    },
  })

  assert.equal(rehearse({}).status, 0)

  // 排练与一次性签名是两条不同的签名路径，同时打开就说不清在验哪一条。
  assert.notEqual(rehearse({
    XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
    XINGMANG_MAC_SIGNING_SHA1: 'CD'.repeat(20),
    CSC_KEYCHAIN: '/private/tmp/xingmang-ci-signing.keychain-db',
  }).status, 0)
  // 排练只存在于免费分发这条路上，别处出现就是标记漏出来了。
  assert.notEqual(rehearse({ XINGMANG_MAC_FREE_RELEASE: '0', XINGMANG_RELEASE: '1' }).status, 0)
  // 打开了排练却没打开 PR 签名，出来的会是一个没签名的包——比红更坏。
  assert.notEqual(rehearse({ CSC_FOR_PULL_REQUEST: undefined }).status, 0)
  for (const marker of ['true', '01', ' 1']) {
    const result = rehearse({ XINGMANG_MAC_RELEASE_REHEARSAL: marker })
    assert.notEqual(result.status, 0, `marker ${JSON.stringify(marker)} must fail closed`)
    assert.match(result.stderr, /XINGMANG_MAC_RELEASE_REHEARSAL/)
  }
})

test('free macOS releases reject development updater mode before emitting a public artifact config', () => {
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '0',
      XINGMANG_MAC_FREE_RELEASE: '1',
      CSC_NAME: 'XingMang Free Update Identity',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      XINGMANG_UPDATE_DEV: '1',
      XINGMANG_UPDATE_URL: 'http://127.0.0.1:8123',
    },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /XINGMANG_UPDATE_DEV|免费发布|开发更新/)
})

test('Developer ID releases reject development updater mode before emitting a public artifact config', () => {
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '1',
      XINGMANG_MAC_FREE_RELEASE: '0',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      XINGMANG_UPDATE_DEV: '1',
      XINGMANG_UPDATE_URL: 'http://127.0.0.1:8123',
    },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /XINGMANG_UPDATE_DEV|公开发布|开发更新/)
})

test('unpackaged development builds retain their explicit loopback update feed', () => {
  const config = loadConfig({
    updateDev: true,
    updateUrl: 'http://127.0.0.1:8123',
  })
  assert.equal(config.publish.url, 'http://127.0.0.1:8123/')
  assert.equal(config.extraMetadata.xingmangLocalBuild, true)
})

test('free macOS releases require a selected identity and cannot overlap Developer ID mode', () => {
  for (const environment of [
    { freeReleaseMode: true },
    { releaseMode: true, freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' },
  ]) {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...cleanBuildEnvironment(),
        XINGMANG_RELEASE: environment.releaseMode ? '1' : '0',
        XINGMANG_MAC_FREE_RELEASE: environment.freeReleaseMode ? '1' : '0',
        CSC_NAME: environment.signingIdentity || '',
        CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      },
    })
    assert.notEqual(result.status, 0)
  }
})

test('free macOS certificate creation is exposed through a focused command', () => {
  assert.equal(
    packageJson.scripts['mac:free:create-certificate'],
    'node scripts/create-macos-free-signing-certificate.cjs',
  )
})

test('the strict entitlements stay on disk for the day an Apple issued signature exists', () => {
  // These files are what every macOS build used until 2026-09-19, and what it
  // goes back to once a Developer ID signature is available. Without them on
  // disk electron-builder silently falls back to its own template, which
  // grants the escape hatch plus two more keys to every build.
  for (const file of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
    assert.deepEqual(entitlementKeys(file), STRICT_ENTITLEMENT_KEYS, file)
  }
})

test('every macOS build this repository can sign grants the library validation exception', () => {
  // Library validation compares team identifiers, and only Apple issues one.
  // An ad-hoc signature has none and neither does any self-signed certificate
  // this repository can mint, so a build that withholds the exception is
  // killed by dyld while loading its own Electron framework -- which is what
  // the 2026-09-19 test package did on both architectures. Every mode below
  // is signed that way, so every mode gets the exception.
  for (const mode of [
    {},
    { localBuildMode: true },
    { releaseMode: true, localBuildMode: true },
    { freeReleaseMode: true, signingIdentity: 'XingMang Free Update Identity' },
    {
      freeReleaseMode: true,
      signingIdentity: 'XingMang CI Free Update Identity',
      ephemeralSigning: true,
      signingSha1: 'CD'.repeat(20),
      keychainPath: '/private/tmp/xingmang-ci-signing.keychain-db',
    },
  ]) {
    const config = loadConfig(mode)
    assert.equal(config.mac.entitlements, 'build/entitlements.mac.adhoc.plist')
    assert.equal(config.mac.entitlementsInherit, 'build/entitlements.mac.adhoc.inherit.plist')
  }

  for (const file of ['build/entitlements.mac.adhoc.plist', 'build/entitlements.mac.adhoc.inherit.plist']) {
    const keys = entitlementKeys(file)
    assert.deepEqual([...keys].sort(), [...STRICT_ENTITLEMENT_KEYS, LIBRARY_VALIDATION_ESCAPE].sort(), file)
  }
})

const entitlementFiles = [
  'build/entitlements.mac.plist',
  'build/entitlements.mac.inherit.plist',
  'build/entitlements.mac.adhoc.plist',
  'build/entitlements.mac.adhoc.inherit.plist',
]

test('the Mac packaging tools can exchange XML property lists through their own CommonJS imports', async (t) => {
  // Resolve from each consumer: a hoisted copy alone says nothing about a
  // nested dependency, or the default import used for provisioning profiles.
  const fromBuilder = createRequire(require.resolve('app-builder-lib'))
  const signer = createRequire(require.resolve('@electron/osx-sign'))('plist')
  const profiles = signer.__esModule ? signer.default : signer
  const universal = createRequire(fromBuilder.resolve('@electron/universal'))('plist')
  const { parsePlistFile, savePlistFile } = require('app-builder-lib/out/util/plist')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mac-plist-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const output = path.join(temp, 'Info.plist')
  const metadata = { CFBundleDisplayName: '星芒 & AI', CFBundleURLTypes: [{ CFBundleURLSchemes: ['xingmang'] }] }
  await savePlistFile(output, metadata)
  const xml = fs.readFileSync(output, 'utf8')
  assert.deepEqual(profiles.parse(xml), metadata)
  assert.deepEqual(universal.parse(signer.build(metadata)), metadata)
  for (const file of entitlementFiles) {
    const expected = Object.fromEntries(entitlementKeys(file).map((key) => [key, true]))
    assert.deepEqual(await parsePlistFile(path.join(root, file)), expected, file)
    assert.deepEqual(signer.parse(universal.build(expected)), expected, file)
  }
})

test('every entitlements plist stays a well-formed dictionary of granted keys', () => {
  for (const file of entitlementFiles) {
    const contents = fs.readFileSync(path.join(root, file), 'utf8')
    // A double hyphen inside a comment makes the document invalid XML, and
    // codesign then fails the whole build with an unhelpful parse error.
    for (const [, comment] of contents.matchAll(/<!--([\s\S]*?)-->/g)) {
      assert.ok(!comment.includes('--'), `${file} has a comment XML cannot represent`)
    }
    const dictionary = contents.slice(contents.indexOf('<dict>'), contents.indexOf('</dict>'))
    const entries = [...dictionary.matchAll(/<key>([^<]+)<\/key>\s*<(\w+)\/>/g)]
    assert.equal(entries.length, entitlementKeys(file).length, `${file} must grant every key it lists`)
    for (const [, key, value] of entries) {
      assert.equal(value, 'true', `${file} must grant ${key} as a boolean`)
    }
  }
})

test('a build mode inherited from the surrounding process cannot decide what these tests see', () => {
  // 这条钉的是 2026-09-19 那次 CI 出包失败：发布门禁（release:build:unsigned）自己
  // 带着 XINGMANG_UNSIGNED_RELEASE=1 跑 npm test，本文件里几处 spawn 摊开 process.env
  // 就把它带给了子进程，electron-builder.config.cjs 于是在用例的断言之前先抛「两种
  // 发布模式不能同时启用」。表现是「开发机上全绿、发布门禁里红五条」，而报错内容
  // 看起来像配置坏了，很难往环境继承上想。
  const previous = process.env.XINGMANG_UNSIGNED_RELEASE
  process.env.XINGMANG_UNSIGNED_RELEASE = '1'
  try {
    for (const name of BUILD_MODE_ENVIRONMENT_NAMES) {
      assert.equal(name in cleanBuildEnvironment(), false, `${name} 不能从外层环境继承进来`)
    }
    // 真的加载一次配置：loadConfig 自己会断言子进程退出码为 0。
    assert.equal(typeof loadConfig().forceCodeSigning, 'boolean')
  } finally {
    if (previous === undefined) delete process.env.XINGMANG_UNSIGNED_RELEASE
    else process.env.XINGMANG_UNSIGNED_RELEASE = previous
  }
})
