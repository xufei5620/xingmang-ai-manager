// Run only after compilation, with secrets scoped to this one Actions step.
// The unmodified self-signed runner has its own trust settings and identity ledger.
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { resolveMacosSecurityCommand } = require('./run-macos-free-build.cjs')
const { parseKeychainSearchList } = require('./macos-release-keychain.cjs')
const { resolvePackageSite } = require('./update-release-utils.cjs')
const { resolvePackageUi } = require('./package-ui-utils.cjs')
const { ARCHITECTURES, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { prepareDualArchitectureCandidate, assertRenamedMacosCandidate } = require('./merge-macos-free-artifacts.cjs')
const { renameMacosChipArtifacts } = require('./rename-macos-chip-artifacts.cjs')
const { compressMacosDmgArtifacts } = require('./compress-macos-dmg.cjs')
const { PRELOAD_PATH } = require('./macos-dmg-busy-retry.cjs')
const {
  BuildError, CHANNEL, PROFILE, assertChannel, assertHostedMac, requireSecrets,
  createRunner, verifySignature, verifyTicket, notarize,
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
  if (platform !== 'darwin' || !path.isAbsolute(env.RUNNER_TEMP || '')) {
    throw new BuildError('Developer ID 需要 Mac 和 RUNNER_TEMP 临时目录')
  }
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
  return { identity: identities[0][1], keychain }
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
  for (const name of ['HOME', 'PATH', 'TMPDIR', 'USER', 'DEVELOPER_DIR', 'ELECTRON_CACHE', 'ELECTRON_BUILDER_CACHE',
    'GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'RUNNER_ENVIRONMENT', 'RUNNER_OS']) {
    if (env[name]) builderEnv[name] = env[name]
  }
  // electron-builder logs the identity even with debug disabled. Never pipe
  // that stream into the workflow, including when the child exits non-zero.
  run('应用打包、签名或公证核验', process.execPath, [
    '--require', PRELOAD_PATH, path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js'),
    '--config', 'electron-builder.config.cjs', '--mac', 'dmg', 'zip', '--arm64', '--x64', '--publish', 'never',
  ], { env: builderEnv, quiet: true, timeout: 120 * 60_000 })
}

async function finishPackages(directory, candidate, signing, run) {
  const { outputDirectory, version } = candidate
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
    verifyTicket(path.join(unpacked, '星芒AI管理工具.app'), signing.identity, run)
    fs.rmSync(unpacked, { recursive: true, force: true })

    const dmg = path.join(outputDirectory, names.dmg)
    run('签署最终 DMG', '/usr/bin/codesign', ['--sign', signing.identity, '--timestamp', '--keychain', signing.keychain, dmg])
    verifySignature(dmg, signing.identity, run)
    notarize(dmg, dmg, signing, run)
    for (const name of Object.values(names)) fs.renameSync(path.join(outputDirectory, name), path.join(ready, name))
  }
  fs.renameSync(path.join(outputDirectory, 'latest-mac.yml'), path.join(ready, 'latest-mac.yml'))
  return ready
}

async function buildDeveloperId({ env = process.env, platform = process.platform, spawn } = {}) {
  const inputs = readInputs(env, platform)
  const version = require('../package.json').version
  const output = path.join(env.RUNNER_TEMP, 'developer-id-' + resolvePackageSite(env) + '-' + version)
  if (fs.existsSync(output)) throw new BuildError('Developer ID 产物目录已存在，请使用干净的构建机')
  const run = createRunner(env, spawn)
  function security(args, secrets) {
    const command = resolveMacosSecurityCommand(args, { secrets })
    return run(command.label, command.executable, command.argv, { input: command.stdin })
  }

  const original = parseKeychainSearchList(security(['list-keychains', '-d', 'user']))
  if (!original.length || !original.every(entry => path.isAbsolute(entry))) throw new BuildError('无法保存原钥匙串列表')
  const directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'xm-notary-'))
  const keychain = path.join(directory, 'developer-id.keychain-db')
  const outputDirectory = path.join(directory, 'build')
  try {
    let ready
    try {
      const signing = importIdentity(inputs, keychain, security, run)
      security(['list-keychains', '-d', 'user', '-s', keychain, ...original])
      packageApps(env, signing, outputDirectory, run)
      ready = await finishPackages(directory, { outputDirectory, version }, signing, run)
    } finally {
      try {
        security(['list-keychains', '-d', 'user', '-s', ...original])
      } finally {
        if (fs.existsSync(keychain)) security(['delete-keychain', keychain])
      }
    }
    // The only directory the workflow may collect appears atomically after
    // BOTH architectures pass and the temporary keychain has been retired.
    fs.renameSync(ready, output)
    return output
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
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

module.exports = { buildDeveloperId }
