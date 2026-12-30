const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { resolvePackageUi } = require('./package-ui-utils.cjs')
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
  version = packageJson.version,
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
    require('./package.json').version = ${JSON.stringify(version)}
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
  const config = loadConfig({ version: '0.2.28' })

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

test('uses the package version, not the selected UI, for the Mac launch requirement', () => {
  assert.equal(loadConfig({ version: '0.2.27', packageUi: '1.0' }).mac.minimumSystemVersion, '13.0')
  for (const version of ['1.0.0', '1.2.3', '2.0.0']) {
    assert.equal(loadConfig({ version }).mac.minimumSystemVersion, '13.4')
  }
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
    assert.equal('xingmangUi' in unmarked.extraMetadata, resolvePackageUi({}) === '1.0')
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
  assert.equal('xingmangUi' in unmarked.extraMetadata, resolvePackageUi({}) === '1.0')
  assert.equal(uiNext.extraMetadata.xingmangUi, '1.0')
  const withoutUi = ({ extraMetadata: { xingmangUi, ...extraMetadata }, ...config }) => ({ ...config, extraMetadata })
  assert.deepEqual(withoutUi(uiNext), withoutUi(unmarked))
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

// The real secrets are step-scoped. Never inherit a publisher's environment.
const developerIdRunner = {
  XINGMANG_MAC_DEVELOPER_ID_RELEASE: '1',
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  RUNNER_ENVIRONMENT: 'github-hosted',
  RUNNER_OS: 'macOS',
}
const developerIdInputs = {
  XINGMANG_MAC_DEVELOPER_ID_P12_BASE64: Buffer.from('fake-certificate').toString('base64'),
  XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD: 'example password "with spaces"',
  XINGMANG_MAC_DEVELOPER_ID_TEAM_ID: 'TESTTEAM01',
  XINGMANG_MAC_NOTARY_KEY_BASE64: Buffer.from('fake-notary-key').toString('base64'),
  XINGMANG_MAC_NOTARY_KEY_ID: 'TESTKEY001',
  XINGMANG_MAC_NOTARY_ISSUER_ID: '00000000-0000-0000-0000-000000000001',
}

function probeDeveloperIdConfig(env, script = '') {
  return spawnSync(process.execPath, ['-e', `const config = require('./electron-builder.config.cjs'); ${script}`], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
  })
}

for (const missing of Object.keys(developerIdInputs)) {
  test(`Developer ID rejects a missing ${missing} before packaging`, () => {
    const result = probeDeveloperIdConfig({ ...developerIdRunner, ...developerIdInputs, [missing]: '  ' })
    assert.notEqual(result.status, 0, 'must not fall back to an ad-hoc build')
    assert.match(result.stderr, new RegExp(missing))
    for (const value of Object.values(developerIdInputs)) {
      assert.ok(!(result.stdout + result.stderr).includes(value))
    }
  })
}

test('Developer ID rejects conflicting channels, misspelled selectors and unprepared secrets', () => {
  for (const override of [
    ...['true', '01', ' 1', '0', ''].map(value => ({ XINGMANG_MAC_DEVELOPER_ID_RELEASE: value })),
    { XINGMANG_MAC_FREE_RELEASE: '1', CSC_NAME: 'Free signing identity' },
    { XINGMANG_LOCAL_BUILD: '1' },
    { XINGMANG_RELEASE: '1' },
    { XINGMANG_UNSIGNED_RELEASE: '1' },
    { XINGMANG_TESTING_BUILD: '1' },
    { XINGMANG_UPDATE_DEV: '1' },
    { XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1' },
    { XINGMANG_MAC_RELEASE_REHEARSAL: '1' },
    { XINGMANG_LINUX_PACKAGE: '1' },
    { CSC_FOR_PULL_REQUEST: 'true' },
    {},
  ]) {
    const result = probeDeveloperIdConfig({ ...developerIdRunner, ...developerIdInputs, ...override })
    assert.notEqual(result.status, 0, JSON.stringify(override))
    assert.match(result.stderr, /Developer ID|XINGMANG_MAC_DEVELOPER_ID_RELEASE/)
  }
})

const developerIdFingerprint = 'AB'.repeat(20)
const preparedDeveloperId = {
  ...developerIdRunner,
  XINGMANG_MAC_DEVELOPER_ID_SHA1: developerIdFingerprint,
  CSC_KEYCHAIN: path.join(os.tmpdir(), 'simulated.keychain-db'),
}

test('Developer ID binds the identity, strict entitlements, notarization hooks and ZIP-only updates', () => {
  const probe = probeDeveloperIdConfig(preparedDeveloperId, [
    "const expect = require('node:assert/strict')",
    'expect.equal(config.forceCodeSigning, true)',
    'expect.equal(config.extraMetadata.xingmangLocalBuild, false)',
    'expect.equal(config.extraMetadata.xingmangUnsignedRelease, false)',
    'expect.equal(config.mac.identity, process.env.XINGMANG_MAC_DEVELOPER_ID_SHA1)',
    "expect.equal(config.mac.type, 'distribution')",
    "expect.equal(config.publish.url, 'https://updatesnew.shenfengwl.fun/xingmang-manager/developer-id/')",
    'expect.equal(config.mac.hardenedRuntime, true)',
    'expect.equal(config.mac.strictVerify, true)',
    'expect.equal(config.mac.preAutoEntitlements, false)',
    "expect.equal(config.mac.entitlements, 'build/entitlements.mac.plist')",
    "expect.equal(config.mac.entitlementsInherit, 'build/entitlements.mac.inherit.plist')",
    "expect.notEqual(config.mac.timestamp, 'none')",
    'expect.equal(config.mac.notarize, false)',
    'expect.equal(config.dmg.writeUpdateInfo, false)',
    "expect.equal(typeof config.afterSign, 'function')",
    "expect.equal(typeof config.artifactBuildStarted, 'function')",
    "expect.rejects(config.beforePack({ electronPlatformName: 'win32' }), /Developer ID/)",
  ].join('\n'))
  assert.equal(probe.status, 0, probe.stderr)
})

test('a prepared Developer ID build still rejects other channels, PRs and missing pins', () => {
  for (const override of [
    { XINGMANG_MAC_FREE_RELEASE: '1' }, { XINGMANG_RELEASE: '1' }, { XINGMANG_LOCAL_BUILD: '1' },
    { XINGMANG_UNSIGNED_RELEASE: '1' }, { XINGMANG_TESTING_BUILD: '1' }, { XINGMANG_UPDATE_DEV: '1' },
    { XINGMANG_MAC_DEVELOPER_ID_SHA1: '-' }, { CSC_KEYCHAIN: '' }, { CSC_NAME: 'Free' },
    { GITHUB_EVENT_NAME: 'pull_request_target' }, { RUNNER_ENVIRONMENT: 'self-hosted' },
  ]) {
    const result = probeDeveloperIdConfig({ ...preparedDeveloperId, ...override })
    assert.notEqual(result.status, 0, JSON.stringify(override))
    assert.match(result.stderr, /Developer ID/)
  }
})

function temporaryNotaryDirectory(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-notary-test-')))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function mockApplicationSigning(t, failure) {
  const { createNotaryHooks, createRunner } = require('./macos-notarize.cjs')
  const directory = temporaryNotaryDirectory(t)
  const context = { arch: 1, appOutDir: directory, packager: { appInfo: { productFilename: '应用' } } }
  const signing = { identity: developerIdFingerprint, keychain: path.join(directory, 'temp.keychain-db') }
  const steps = []
  const run = createRunner({}, (file, args) => {
    steps.push([file, ...args])
    if (steps.length === failure) return { status: 1, stderr: 'private diagnostic' }
    if (args[1] === 'submit') return { status: 0, stdout: typeof failure === 'string' ? failure : '{"status":"Accepted"}' }
    return { status: 0 }
  })
  return { hooks: createNotaryHooks(signing, run), context, steps }
}

test('the verified app, not the temporary upload ZIP, is stapled before either distributable', async t => {
  const { hooks, context, steps } = mockApplicationSigning(t)
  await assert.rejects(hooks.artifactBuildStarted(context), /尚未/)
  await hooks.afterSign(context)
  await hooks.artifactBuildStarted(context)
  await assert.rejects(hooks.artifactBuildStarted({ arch: 2 }), /尚未/)
  assert.deepEqual(steps.map(step => step.slice(0, 2).join(' ')), [
    '/usr/bin/codesign --verify', '/usr/bin/ditto -c', '/usr/bin/xcrun notarytool', '/usr/bin/xcrun stapler',
    '/usr/bin/xcrun stapler', '/usr/bin/codesign --verify', '/usr/sbin/spctl --assess',
  ])
  for (const i of [0, 5]) {
    assert.match(steps[i].join(' '), /anchor apple generic.*1\.2\.840\.113635\.100\.6\.1\.13/)
    assert.ok(steps[i].join(' ').includes(developerIdFingerprint))
    assert.ok(steps[i].includes('--deep'))
  }
  assert.equal(steps[2][3], steps[1].at(-1))
  assert.ok(steps[2].includes('--wait'))
  assert.deepEqual(steps[3].slice(2), ['staple', path.join(context.appOutDir, '应用.app')])
  assert.equal(steps[4][2], 'validate')
  assert.deepEqual(fs.readdirSync(context.appOutDir), [])
})

test('every failed signing, notarization or verification stage prevents packaging and cleans up', async t => {
  for (const failure of [1, 2, 3, 4, 5, 6, 7, 'bad json', '{}', '{"status":"Invalid"}', '{"status":"In Progress"}']) {
    const { hooks, context, steps } = mockApplicationSigning(t, failure)
    await assert.rejects(hooks.afterSign(context), error => !error.message.includes('private diagnostic'))
    await assert.rejects(hooks.artifactBuildStarted(context), /尚未/)
    assert.equal(steps.length, typeof failure === 'string' ? 3 : failure)
    assert.deepEqual(fs.readdirSync(context.appOutDir), [])
  }
})

function simulateBuilderOutput(outputDirectory) {
  const { builderArtifactNames } = require('./macos-artifact-names.cjs')
  const { version } = packageJson
  fs.mkdirSync(outputDirectory)
  const files = ['arm64', 'x64'].map(arch => {
    const names = builderArtifactNames(version, arch)
    for (const name of Object.values(names)) fs.writeFileSync(path.join(outputDirectory, name), arch)
    const sha512 = require('node:crypto').createHash('sha512').update(arch).digest('base64')
    return { url: names.zip, sha512, size: arch.length }
  })
  fs.writeFileSync(path.join(outputDirectory, 'latest-mac.yml'), require('yaml').stringify({
    version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: '2026-12-28T00:00:00.000Z',
  }))
}

// The real inspection needs a whole Electron bundle; it is exercised on one in
// verify-macos-free-artifacts.test.cjs. Here it only records what it was asked.
function recordInspections(calls) {
  return async ({ zip, dmg, arch, version, site, signing }) => {
    calls.push({ operation: 'inspect', options: { shell: false }, args: [path.basename(zip), path.basename(dmg), arch, version, site, signing.team] })
  }
}

function simulateDeveloperIdBuild(t, { fail, name, overrides, duringBuilder, wrongSite, wrongVersion, inspect } = {}) {
  const { buildDeveloperId } = require('./macos-notarize-build.cjs')
  const directory = temporaryNotaryDirectory(t)
  const original = path.join(directory, 'login.keychain-db')
  const env = { ...developerIdRunner, ...developerIdInputs, RUNNER_TEMP: directory, ...overrides }
  const fixture = temporaryNotaryDirectory(t)
  const history = env.XINGMANG_PACKAGE_SITE === 'api'
  const calls = []
  function spawn(executable, args, options) {
    const tool = path.basename(executable)
    const operation = executable === process.execPath ? 'builder'
      : tool === 'xcrun' ? args[1] : args[0] === '-i' ? options.input.split('"')[1] : args[0]
    calls.push({ operation, executable, args, options })
    if (operation === 'builder' && duringBuilder) duringBuilder(options.env)
    if (operation === fail && (fail !== 'submit' || args[2].endsWith('x64.dmg'))) {
      return { status: 1, stderr: 'fake-certificate ' + Object.values(developerIdInputs).join(' ') }
    }
    let stdout = ''
    if (operation === 'list-keychains') stdout = '"' + original + '"'
    if (operation === 'create-keychain') fs.writeFileSync(options.input.trim().split('"').at(-2).replaceAll('\\\\', '\\'), '')
    if (operation === 'find-identity') {
      stdout = '  1) ' + developerIdFingerprint + ' "' + (name || 'Developer ID Application: Example (TESTTEAM01)') + '"'
    }
    if (operation === 'builder') simulateBuilderOutput(options.env.XINGMANG_OUTPUT_DIR)
    if (operation === '-x') {
      const resources = path.join(args.at(-1), '星芒AI管理工具.app', 'Contents', 'Resources')
      fs.mkdirSync(resources, { recursive: true })
      fs.copyFileSync(path.join(fixture, 'app.asar'), path.join(resources, 'app.asar'))
      const url = history ? API_SITE_UPDATE_URL : NEW_UPDATE_URL + (wrongSite ? '' : 'developer-id/')
      fs.writeFileSync(path.join(resources, 'app-update.yml'), 'provider: generic\nurl: ' + url + '\n')
    }
    if (operation === 'convert') fs.writeFileSync(args.at(-1), 'compressed')
    if (operation === 'imageinfo') stdout = '<key>Format</key><string>ULMO</string>'
    if (operation === 'submit') stdout = '{"status":"Accepted"}'
    return { status: 0, stdout }
  }
  async function build() {
    const app = path.join(fixture, 'app')
    fs.mkdirSync(app)
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
      version: wrongVersion ? '0.0.0' : packageJson.version,
      ...(history ? { xingmangPackageSite: 'api' } : {}),
    }))
    await require('@electron/asar').createPackage(app, path.join(fixture, 'app.asar'))
    return buildDeveloperId({
      env, spawn, platform: 'darwin', ...(inspect === 'real' ? {} : { inspect: inspect || recordInspections(calls) }),
    })
  }
  return { calls, directory, original, build }
}

test('a Developer ID update ZIP must contain the requested version and the separate feed', async t => {
  for (const error of [{ wrongSite: true }, { wrongVersion: true }]) {
    const { build, directory } = simulateDeveloperIdBuild(t, error)
    await assert.rejects(build, { message: '核对更新 ZIP 站点和版本失败' })
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test('the launcher refuses missing inputs, malformed credentials and untrusted CI before any command', async t => {
  for (const overrides of [
    ...Object.keys(developerIdInputs).map(name => ({ [name]: '' })),
    { XINGMANG_MAC_DEVELOPER_ID_P12_BASE64: 'invalid!' }, { XINGMANG_MAC_NOTARY_KEY_BASE64: 'invalid!' },
    { XINGMANG_MAC_NOTARY_KEY_ID: '?' }, { XINGMANG_MAC_NOTARY_ISSUER_ID: '?' },
    { XINGMANG_MAC_DEVELOPER_ID_TEAM_ID: '?' }, { XINGMANG_MAC_DEVELOPER_ID_RELEASE: '0' },
    { XINGMANG_MAC_FREE_RELEASE: '1' }, { GITHUB_ACTIONS: '' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { RUNNER_ENVIRONMENT: 'self-hosted' }, { RUNNER_OS: 'Linux' }, { CSC_KEYCHAIN: 'inherited' },
  ]) {
    const { build, calls, directory } = simulateDeveloperIdBuild(t, { overrides })
    await assert.rejects(build)
    assert.equal(calls.length, 0)
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test('wrong teams, installer certificates and self-signed identities never reach the builder', async t => {
  for (const name of [
    'Developer ID Application: Example (WRONGTEAM0)', 'Developer ID Installer: Example (TESTTEAM01)', 'Example (TESTTEAM01)',
  ]) {
    const { build, calls, directory } = simulateDeveloperIdBuild(t, { name })
    await assert.rejects(build, /Developer ID Application/)
    assert.ok(!calls.some(call => call.operation === 'builder'))
    assert.equal(calls.at(-1).operation, 'delete-keychain')
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test('only the final compressed images get signed and stapled, without exposing private material', async t => {
  const { build, calls, directory, original } = simulateDeveloperIdBuild(t, { overrides: { XINGMANG_PACKAGE_SITE: 'api' } })
  const ready = await build()
  const operations = calls.map(call => call.operation)
  const builder = calls.find(call => call.operation === 'builder')
  assert.equal(builder.options.stdio, 'ignore')
  assert.equal(builder.options.env.XINGMANG_MAC_DEVELOPER_ID_SHA1, developerIdFingerprint)
  assert.equal(builder.options.env.XINGMANG_PACKAGE_SITE, 'api')
  assert.deepEqual(builder.args.slice(-7), ['--mac', 'dmg', 'zip', '--arm64', '--x64', '--publish', 'never'])
  assert.ok(operations.indexOf('store-credentials') < operations.indexOf('builder'))
  for (const call of calls) {
    assert.equal(call.options.shell, false)
    if (call.operation === 'inspect') continue
    const passed = JSON.stringify([call.options.env, call.args])
    for (const secret of Object.values(developerIdInputs)) {
      if (call.operation === 'store-credentials' && call.args.includes(secret)) {
        assert.ok([developerIdInputs.XINGMANG_MAC_NOTARY_KEY_ID, developerIdInputs.XINGMANG_MAC_NOTARY_ISSUER_ID].includes(secret))
      } else {
        assert.ok(!passed.includes(secret))
      }
    }
  }
  assert.deepEqual(calls.find(call => call.operation === 'import').args, ['-i'])
  assert.deepEqual(calls.at(-2).args, ['list-keychains', '-d', 'user', '-s', original])
  assert.equal(calls.at(-1).operation, 'delete-keychain')
  assert.deepEqual(operations.slice(operations.indexOf('builder') + 1, -2), [
    'convert', 'imageinfo', 'convert', 'imageinfo',
    ...['arm64', 'x64'].flatMap(() => [
      '-x', 'validate', '--verify', '--assess', '--sign', '--verify', 'submit', 'staple', 'validate', '--verify', '--assess', 'inspect',
    ]),
  ])
  const { releaseArtifactNames } = require('./macos-artifact-names.cjs')
  assert.deepEqual(calls.filter(call => call.operation === 'inspect').map(call => call.args), ['arm64', 'x64'].map(arch => {
    const names = releaseArtifactNames(packageJson.version, arch)
    return [names.zip, names.dmg, arch, packageJson.version, 'api', 'TESTTEAM01']
  }))
  for (const sign of calls.filter(call => call.operation === '--sign')) {
    assert.ok(sign.args.includes('--timestamp'))
    assert.equal(sign.args[1], developerIdFingerprint)
    assert.ok(sign.args.at(-1).endsWith('.dmg'))
  }
  assert.deepEqual(fs.readdirSync(directory).sort(), [path.basename(ready), path.basename(ready) + '.sha1'])
  assert.equal(fs.readFileSync(ready + '.sha1', 'utf8'), developerIdFingerprint)
  assert.equal(fs.readdirSync(ready).length, 7)
  const manifest = require('yaml').parse(fs.readFileSync(path.join(ready, 'latest-mac.yml'), 'utf8'))
  assert.equal(manifest.files.length, 2)
  assert.ok(manifest.files.every(file => file.url.endsWith('.zip') && fs.existsSync(path.join(ready, file.url))))
})

test('an import, builder, ZIP check, final DMG or cleanup failure leaves no releasable output', async t => {
  for (const fail of ['import', 'store-credentials', 'builder', '-x', 'convert', '--sign', 'submit', 'staple', 'delete-keychain']) {
    const { build, directory, calls } = simulateDeveloperIdBuild(t, { fail })
    await assert.rejects(build, error => {
      assert.doesNotMatch(error.message, /fake-certificate|TESTTEAM01|TESTKEY001|example password/)
      assert.match(error.message, /失败/)
      return true
    })
    assert.equal(calls.at(-1).operation, 'delete-keychain')
    if (fail === 'submit') assert.equal(calls.filter(call => call.operation === 'staple').length, 1)
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test('a package that fails its inspection on either chip releases neither, and the log keeps the certificate out', async t => {
  for (const failing of ['arm64', 'x64']) {
    const { build, directory, calls } = simulateDeveloperIdBuild(t, {
      async inspect({ arch }) {
        if (arch === failing) throw new Error('没通过核对')
      },
    })
    await assert.rejects(build)
    assert.equal(calls.at(-1).operation, 'delete-keychain')
    assert.deepEqual(fs.readdirSync(directory), [])
  }
  // The stand-in archives are not applications, so the real inspection has to
  // refuse them. Every command it runs must go through the scrubbed runner.
  const { build, directory, calls } = simulateDeveloperIdBuild(t, { inspect: 'real' })
  await assert.rejects(build, error => {
    assert.match(error.message, /^arm64 更新 ZIP 里的应用未通过核对：/)
    return true
  })
  assert.equal(calls.at(-1).operation, 'delete-keychain')
  assert.deepEqual(fs.readdirSync(directory), [])
  const inspected = calls.filter(call => call.executable === '/usr/bin/unzip')
  assert.equal(inspected.length, 1)
  for (const secret of Object.values(developerIdInputs)) {
    assert.ok(!JSON.stringify([inspected[0].options.env, inspected[0].args]).includes(secret))
  }
})

test('the reason a package was refused is readable without naming the team, the certificate or a local path', () => {
  const { inspectionReason } = require('./macos-notarize-build.cjs')
  const signing = { team: 'TESTTEAM01', identity: developerIdFingerprint }
  assert.equal(inspectionReason(new Error('主可执行文件 未启用强化运行时（hardened runtime）'), signing), '主可执行文件 未启用强化运行时（hardened runtime）')
  const reason = inspectionReason(new Error([
    'team identifier 为 TESTTEAM01 的签名', developerIdFingerprint.toLowerCase(),
    'Authority=Developer ID Application: Example Person (TESTTEAM01)', '/private/var/folders/ab/T/xm-notary-x/build/a.zip',
  ].join('\n')), signing)
  assert.doesNotMatch(reason, /TESTTEAM01|Example Person|private\/var/)
  assert.ok(!reason.toUpperCase().includes(developerIdFingerprint))
  assert.equal(inspectionReason(undefined, signing), '原因不明')
})

test('a pre-existing identity file cannot be overwritten or reused by a new build', async t => {
  const { build, directory, calls } = simulateDeveloperIdBuild(t)
  const pin = path.join(directory, 'developer-id-xm-' + packageJson.version + '.sha1')
  fs.writeFileSync(pin, 'previous')
  await assert.rejects(build, /已存在/)
  assert.equal(calls.length, 0)
  assert.equal(fs.readFileSync(pin, 'utf8'), 'previous')
})

test('the launcher reports only a known builder stage, even with hostile child diagnostics', async t => {
  for (const [stage, message] of [
    [undefined, '应用打包失败'],
    ['应用签名', '应用签名失败'],
    ['Apple 公证', 'Apple 公证失败'],
    ['核对公证票据', '核对公证票据失败'],
    ['应用签名\nprivate diagnostic', '应用打包失败'],
    ['x'.repeat(4096), '应用打包失败'],
  ]) {
    const { build, directory } = simulateDeveloperIdBuild(t, {
      fail: 'builder',
      duringBuilder(env) {
        if (stage !== undefined) fs.writeFileSync(path.join(path.dirname(env.CSC_KEYCHAIN), 'builder-stage'), stage)
      },
    })
    await assert.rejects(build, { message })
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test('a failed inner hook records only its fixed stage and success returns to packaging', async t => {
  const { createRunner, createNotaryHooks, resolveDeveloperIdSigning } = require('./macos-notarize.cjs')
  const directory = temporaryNotaryDirectory(t)
  const signing = resolveDeveloperIdSigning({ ...preparedDeveloperId, CSC_KEYCHAIN: path.join(directory, 'developer-id.keychain-db') })
  const stage = path.join(directory, 'builder-stage')
  for (const [failure, expected] of [
    [1, '复核 Developer ID 签名'], [2, '准备应用公证包'], [3, 'Apple 公证'], [4, '贴公证票据'],
    [5, '核对公证票据'], [6, '复核 Developer ID 签名'], [7, 'Gatekeeper 核验'], [0, '应用打包'],
  ]) {
    let count = 0
    const run = createRunner({}, () => ++count === failure
      ? { status: 1, stderr: 'private diagnostic' }
      : { status: 0, stdout: '{"status":"Accepted"}' })
    const hooks = createNotaryHooks(signing, run)
    const result = hooks.afterSign({ arch: 1, appOutDir: directory, packager: { appInfo: { productFilename: '应用' } } })
    if (failure) await assert.rejects(result)
    else await result
    assert.equal(fs.readFileSync(stage, 'utf8'), expected)
  }
})

test('the stage channel rejects arbitrary suffixes even on an otherwise known stage', t => {
  const fc = require('fast-check')
  const { readBuilderStage, recordBuilderStage, resolveDeveloperIdSigning } = require('./macos-notarize.cjs')
  const directory = temporaryNotaryDirectory(t)
  const keychain = path.join(directory, 'developer-id.keychain-db')
  const signing = resolveDeveloperIdSigning({ ...preparedDeveloperId, CSC_KEYCHAIN: keychain })
  recordBuilderStage(signing, '应用签名')
  assert.equal(readBuilderStage(keychain), '应用签名')
  fc.assert(fc.property(fc.string({ minLength: 1 }), suffix => {
    const message = '应用签名' + suffix
    assert.throws(() => recordBuilderStage(signing, message))
    fs.writeFileSync(path.join(directory, 'builder-stage'), message)
    assert.equal(readBuilderStage(keychain), '应用打包')
  }))
})

test('cancellation cleanup removes only matching temporary keychains and preserves the other entries in order', t => {
  const { cleanupNotary } = require('./macos-notary-cleanup.cjs')
  const directory = temporaryNotaryDirectory(t)
  const kept = ['xm-notary-unrelated', 'developer-id-xm-1.0.0', 'release-signing.keychain-db']
  for (const name of kept) fs.mkdirSync(path.join(directory, name))
  const keychains = [1, 2].map(() => {
    const work = fs.mkdtempSync(path.join(directory, 'xm-notary-'))
    fs.writeFileSync(path.join(work, '.xm-notary'), '')
    const keychain = path.join(work, 'developer-id.keychain-db')
    fs.writeFileSync(keychain, 'example')
    fs.writeFileSync(path.join(work, 'notary.p8'), 'example')
    return keychain
  })
  const original = ['login.keychain-db', 'Another keychain.keychain-db'].map(name => path.join(directory, name))
  const calls = []
  const options = {
    env: { ...developerIdRunner, RUNNER_TEMP: directory }, platform: 'darwin',
    spawn(file, args, opts) {
      assert.equal(file, '/usr/bin/security')
      assert.equal(opts.shell, false)
      calls.push(args)
      const list = [keychains[0], original[0], keychains[1], original[1]]
      return { status: 0, stdout: list.map(name => '"' + name + '"').join('\n') }
    },
  }
  cleanupNotary(options)
  assert.deepEqual(calls[1], ['list-keychains', '-d', 'user', '-s', ...original])
  assert.deepEqual(calls.slice(2).map(args => args[1]).sort(), keychains.sort())
  assert.ok(calls.slice(2).every(args => args[0] === 'delete-keychain'))
  assert.deepEqual(fs.readdirSync(directory).sort(), kept.sort())
  cleanupNotary(options)
  assert.equal(calls.length, 4)
})

test('cleanup does not recursively remove an unrelated directory with a matching name', t => {
  const { cleanupNotary } = require('./macos-notary-cleanup.cjs')
  const directory = temporaryNotaryDirectory(t)
  const other = fs.mkdtempSync(path.join(directory, 'xm-notary-'))
  const data = path.join(other, 'unrelated')
  fs.writeFileSync(data, 'keep')
  let commands = 0
  cleanupNotary({
    env: { ...developerIdRunner, RUNNER_TEMP: directory }, platform: 'darwin',
    spawn() { commands++; return { status: 1 } },
  })
  assert.equal(commands, 0)
  assert.equal(fs.readFileSync(data, 'utf8'), 'keep')
})

test('cleanup still retires private files if security refuses to restore the search list', t => {
  const { cleanupNotary } = require('./macos-notary-cleanup.cjs')
  const directory = temporaryNotaryDirectory(t)
  const work = fs.mkdtempSync(path.join(directory, 'xm-notary-'))
  const keychain = path.join(work, 'developer-id.keychain-db')
  for (const name of ['.xm-notary', 'developer-id.keychain-db', 'notary.p8', 'signing.p12']) {
    fs.writeFileSync(path.join(work, name), '')
  }
  const commands = []
  assert.throws(() => cleanupNotary({
    env: { ...developerIdRunner, RUNNER_TEMP: directory }, platform: 'darwin',
    spawn(file, args) {
      commands.push(args)
      return { status: 1, stderr: 'private diagnostic' }
    },
  }), { message: '清理 Developer ID 临时钥匙串或文件失败' })
  assert.deepEqual(commands.at(-1), ['delete-keychain', keychain])
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('cancellation cleanup rejects untrusted contexts and refuses to follow redirected directories', t => {
  const { cleanupNotary } = require('./macos-notary-cleanup.cjs')
  const directory = temporaryNotaryDirectory(t)
  const external = temporaryNotaryDirectory(t)
  const outside = path.join(external, 'developer-id.keychain-db')
  fs.writeFileSync(outside, 'keep')
  const link = path.join(directory, 'xm-notary-Ab12Cd')
  fs.symlinkSync(external, link, 'junction')
  let commands = 0
  const options = { platform: 'darwin', spawn() { commands++; return { status: 1 } } }
  const env = { ...developerIdRunner, RUNNER_TEMP: directory }
  for (const overrides of [
    {}, { RUNNER_TEMP: link }, { RUNNER_TEMP: '.' }, { RUNNER_TEMP: path.parse(directory).root },
    { RUNNER_ENVIRONMENT: 'self-hosted' }, { RUNNER_OS: 'Linux' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { XINGMANG_MAC_DEVELOPER_ID_RELEASE: '0' },
  ]) {
    assert.throws(() => cleanupNotary({ ...options, env: { ...env, ...overrides } }))
  }
  assert.throws(() => cleanupNotary({ ...options, env, platform: 'linux' }))
  assert.throws(() => cleanupNotary({ ...options, env, argv: [external] }))
  assert.equal(commands, 0)
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
})
