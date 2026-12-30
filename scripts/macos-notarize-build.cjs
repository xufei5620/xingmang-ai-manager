// Run only after compilation, with secrets scoped to this one Actions step.
// The unmodified self-signed runner has its own trust settings and identity ledger.
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { resolveMacosSecurityCommand } = require('./run-macos-free-build.cjs')
const { parseKeychainSearchList } = require('./macos-release-keychain.cjs')
const { resolvePackageSite, resolveUpdateUrlForVersion } = require('./update-release-utils.cjs')
const { resolvePackageUi } = require('./package-ui-utils.cjs')
const { ARCHITECTURES, assertArtifactVersion, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { assertPackageSite, readPackagedSiteFiles } = require('./verify-package-site.cjs')
const { verifyDmgApplication, verifyZipApplication } = require('./verify-macos-free-artifacts.cjs')
const { KEYCHAIN, WORK_MARKER, assertRunnerTemp, deleteNotaryKeychain, removeNotaryDirectory } = require('./macos-notary-cleanup.cjs')
const { prepareDualArchitectureCandidate, assertRenamedMacosCandidate } = require('./merge-macos-free-artifacts.cjs')
const { renameMacosChipArtifacts } = require('./rename-macos-chip-artifacts.cjs')
const { compressMacosDmgArtifacts } = require('./compress-macos-dmg.cjs')
const { PRELOAD_PATH } = require('./macos-dmg-busy-retry.cjs')
const {
  BuildError, CHANNEL, PROFILE, assertChannel, assertHostedMac, requireSecrets,
  createRunner, readBuilderStage, verifySignature, verifyTicket, notarize,
} = require('./macos-notarize.cjs')

function decodeInput(value, name) {
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.toString('base64') !== value) throw new BuildError(name + ' 需要单行 Base64')
  return bytes
}

function readInputs(env, platform) {
  assertChannel(env)
  requireSecrets(env)
  assertHostedMac(env)
  assertRunnerTemp(env, platform)
  if (env.CSC_KEYCHAIN || env.XINGMANG_MAC_DEVELOPER_ID_SHA1) {
    throw new BuildError('Developer ID 不允许从外部指定钥匙串或签名身份')
  }
  const team = env.XINGMANG_MAC_DEVELOPER_ID_TEAM_ID
  const keyId = env.XINGMANG_MAC_NOTARY_KEY_ID
  const issuer = env.XINGMANG_MAC_NOTARY_ISSUER_ID
  if (!/^[A-Z0-9]{10}$/.test(team)) throw new BuildError('XINGMANG_MAC_DEVELOPER_ID_TEAM_ID 格式有误')
  if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new BuildError('XINGMANG_MAC_NOTARY_KEY_ID 格式有误')
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(issuer)) {
    throw new BuildError('XINGMANG_MAC_NOTARY_ISSUER_ID 格式有误')
  }
  return {
    team, keyId, issuer,
    password: env.XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD,
    certificate: decodeInput(env.XINGMANG_MAC_DEVELOPER_ID_P12_BASE64, 'XINGMANG_MAC_DEVELOPER_ID_P12_BASE64'),
    key: decodeInput(env.XINGMANG_MAC_NOTARY_KEY_BASE64, 'XINGMANG_MAC_NOTARY_KEY_BASE64'),
  }
}

function importIdentity(inputs, keychain, security, run) {
  const password = randomBytes(32).toString('hex')
  const certificate = path.join(path.dirname(keychain), 'signing.p12')
  const key = path.join(path.dirname(keychain), 'notary.p8')
  security(['create-keychain', '-p', password, keychain], [password])
  security(['set-keychain-settings', '-lut', '21600', keychain])
  security(['unlock-keychain', '-p', password, keychain], [password])
  fs.writeFileSync(certificate, inputs.certificate, { flag: 'wx', mode: 0o600 })
  security(['import', certificate, '-f', 'pkcs12', '-k', keychain, '-P', inputs.password, '-T', '/usr/bin/codesign'], [inputs.password])
  fs.unlinkSync(certificate)
  security(['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, keychain], [password])

  // Do not change trust settings. Only an already valid Apple-issued
  // application identity from this import may be selected.
  const listing = security(['find-identity', '-v', '-p', 'codesigning', keychain])
  const identities = [...listing.matchAll(/^\s*\d+\)\s+([A-F0-9]{40})\s+"([^"]+)"/gm)]
  if (identities.length !== 1 || !identities[0][2].startsWith('Developer ID Application: ')
    || !identities[0][2].endsWith(' (' + inputs.team + ')')) {
    throw new BuildError('需要本团队唯一有效的 Developer ID Application 证书和私钥')
  }

  fs.writeFileSync(key, inputs.key, { flag: 'wx', mode: 0o600 })
  run('验证公证钥匙', '/usr/bin/xcrun', [
    'notarytool', 'store-credentials', PROFILE, '--key', key, '--key-id', inputs.keyId,
    '--issuer', inputs.issuer, '--keychain', keychain,
  ])
  fs.unlinkSync(key)
  return { identity: identities[0][1], keychain, team: inputs.team }
}

function packageApps(env, signing, outputDirectory, run) {
  const builderEnv = {
    [CHANNEL]: '1',
    XINGMANG_MAC_DEVELOPER_ID_SHA1: signing.identity,
    CSC_KEYCHAIN: signing.keychain,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    XINGMANG_OUTPUT_DIR: outputDirectory,
    XINGMANG_PACKAGE_SITE: resolvePackageSite(env),
    ...(resolvePackageUi(env) === '1.0' ? { XINGMANG_UI: '1.0' } : {}),
  }
  // CI and GITHUB_WORKFLOW_REF tell the config this is the publishing workflow.
  // Without them the package ships with problem reports off and nothing warns.
  for (const name of ['HOME', 'PATH', 'TMPDIR', 'USER', 'DEVELOPER_DIR', 'ELECTRON_CACHE', 'ELECTRON_BUILDER_CACHE',
    'CI', 'GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_WORKFLOW_REF', 'RUNNER_ENVIRONMENT', 'RUNNER_OS']) {
    if (env[name]) builderEnv[name] = env[name]
  }
  // electron-builder logs the identity even with debug disabled. Never pipe
  // that stream into the workflow, including when the child exits non-zero.
  try {
    run('应用打包', process.execPath, [
      '--require', PRELOAD_PATH, path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js'),
      '--config', 'electron-builder.config.cjs', '--mac', 'dmg', 'zip', '--arm64', '--x64', '--publish', 'never',
    ], { env: builderEnv, quiet: true, timeout: 120 * 60_000 })
  } catch {
    throw new BuildError(readBuilderStage(signing.keychain) + '失败')
  }
}

// Apple's ticket says who built the package and that it carries no known
// malware. It says nothing about the entitlements, the Electron fuses, the
// chip, or files missing from the bundle, so the finished ZIP and DMG get the
// same inspection as the self-signed ones, measured against this certificate.
async function inspectPackages({ zip, dmg, arch, version, site, signing, run }) {
  const base = resolveUpdateUrlForVersion(version, site)
  const options = {
    expectedVersion: version,
    expectedUpdateUrl: site === 'xm' ? new URL('developer-id/', base).href : base,
    developerId: { identitySha1: signing.identity, teamIdentifier: signing.team },
    // Both files sit in this build's own 0700 directory.
    privateSource: true,
    commandRunner: async (executable, args) => run('核对安装包里的应用', executable, args, {
      capture: true, timeout: 20 * 60_000,
    }),
  }
  for (const [name, file, verify] of [['更新 ZIP', zip, verifyZipApplication], ['DMG', dmg, verifyDmgApplication]]) {
    try {
      await verify(file, arch, options)
    } catch (error) {
      throw new BuildError(arch + ' ' + name + ' 里的应用未通过核对：' + inspectionReason(error, signing))
    }
  }
}

// The reasons are sentences from our own verifier, which name the check that
// failed. A few of them quote a codesign line, so the team, the certificate
// and local paths are taken out before one reaches the public log.
function inspectionReason(error, signing) {
  let reason = String(error?.message || '原因不明').replace(/\s+/g, ' ')
  for (const value of [signing.team, signing.identity]) reason = reason.replace(new RegExp(value, 'gi'), '（已隐去）')
  return reason.replace(/Developer ID (?:Application|Installer): [^（(]*/g, '（已隐去）')
    .replace(/(?:\/[^\s：；，]+){2,}/g, '（路径）').slice(0, 300)
}

async function finishPackages(directory, candidate, signing, run, inspect) {
  const { outputDirectory, version, site } = candidate
  prepareDualArchitectureCandidate(candidate)
  renameMacosChipArtifacts(candidate)
  assertRenamedMacosCandidate(candidate)
  await compressMacosDmgArtifacts({
    ...candidate,
    runHdiutil: args => run('压缩 DMG', '/usr/bin/hdiutil', args, { timeout: 20 * 60_000 }),
    log: () => {},
  })
  const ready = path.join(directory, 'ready')
  fs.mkdirSync(ready)
  for (const arch of ARCHITECTURES) {
    const names = releaseArtifactNames(version, arch)
    // Check the bytes in the actual update archive, separately from the
    // builder's afterSign hook. An archive with a lost ticket is unusable.
    const unpacked = path.join(directory, arch)
    run('解包核对更新 ZIP', '/usr/bin/ditto', ['-x', '-k', path.join(outputDirectory, names.zip), unpacked])
    const app = path.join(unpacked, '星芒AI管理工具.app')
    verifyTicket(app, signing.identity, run)
    try {
      const files = readPackagedSiteFiles(path.join(app, 'Contents', 'Resources'))
      assertPackageSite({ site, version, channel: site === 'xm' ? 'developer-id' : undefined, ...files })
    } catch {
      throw new BuildError('核对更新 ZIP 站点和版本失败')
    }
    fs.rmSync(unpacked, { recursive: true, force: true })

    const dmg = path.join(outputDirectory, names.dmg)
    run('签署最终 DMG', '/usr/bin/codesign', ['--sign', signing.identity, '--timestamp', '--keychain', signing.keychain, dmg])
    verifySignature(dmg, signing.identity, run)
    notarize(dmg, dmg, signing, run)
    await inspect({ zip: path.join(outputDirectory, names.zip), dmg, arch, version, site, signing, run })
    for (const name of Object.values(names)) fs.renameSync(path.join(outputDirectory, name), path.join(ready, name))
  }
  fs.renameSync(path.join(outputDirectory, 'latest-mac.yml'), path.join(ready, 'latest-mac.yml'))
  return ready
}

async function buildDeveloperId({ env = process.env, platform = process.platform, spawn, inspect = inspectPackages } = {}) {
  const inputs = readInputs(env, platform)
  const version = assertArtifactVersion(require('../package.json').version)
  const site = resolvePackageSite(env)
  const output = path.join(env.RUNNER_TEMP, 'developer-id-' + site + '-' + version)
  const pin = output + '.sha1'
  if ([output, pin].some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) {
    throw new BuildError('Developer ID 产物或指纹已存在，请使用干净的构建机')
  }
  const run = createRunner(env, spawn)
  function security(args, secrets) {
    const command = resolveMacosSecurityCommand(args, { secrets })
    return run(command.label, command.executable, command.argv, { input: command.stdin })
  }

  const original = parseKeychainSearchList(security(['list-keychains', '-d', 'user']))
  if (!original.length || !original.every(entry => path.isAbsolute(entry))) throw new BuildError('无法保存原钥匙串列表')
  const directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'xm-notary-'))
  const keychain = path.join(directory, KEYCHAIN)
  const outputDirectory = path.join(directory, 'build')
  try {
    // Register the private directory before creating a keychain or writing
    // credentials, so the independent cleanup step can finish after a kill.
    fs.writeFileSync(path.join(directory, WORK_MARKER), '', { flag: 'wx', mode: 0o600 })
    let ready
    let signing
    try {
      signing = importIdentity(inputs, keychain, security, run)
      security(['list-keychains', '-d', 'user', '-s', keychain, ...original])
      packageApps(env, signing, outputDirectory, run)
      ready = await finishPackages(directory, { outputDirectory, version, site }, signing, run, inspect)
    } finally {
      try {
        security(['list-keychains', '-d', 'user', '-s', ...original])
      } finally {
        deleteNotaryKeychain(keychain, security)
      }
    }
    // The only directory the workflow may collect appears atomically after
    // BOTH architectures pass and the temporary keychain has been retired.
    fs.writeFileSync(pin, signing.identity, { flag: 'wx', mode: 0o600 })
    try {
      fs.renameSync(ready, output)
    } catch (error) {
      fs.unlinkSync(pin)
      throw error
    }
    return output
  } finally {
    removeNotaryDirectory(env.RUNNER_TEMP, directory)
  }
}

if (require.main === module) {
  buildDeveloperId().then(() => {
    console.log('Developer ID 双架构候选包已核验，未发布。')
  }).catch(error => {
    console.error(error instanceof BuildError ? error.message : 'Developer ID 构建失败，请核对打包输入和临时目录')
    process.exitCode = 1
  })
}

module.exports = { buildDeveloperId, inspectionReason }
