const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const {
  resolveEmptyReleaseOutputDirectory,
  resolvePackageSite,
  resolvePackageUpdateUrl,
} = require('./update-release-utils.cjs')
const { verifyFreeMacSigningIdentity } = require('./verify-macos-free-signing.cjs')
const { verifyMacosFreeArtifacts } = require('./verify-macos-free-artifacts.cjs')
const { createFreeMacSigningCertificate } = require('./create-macos-free-signing-certificate.cjs')
const { verifyEphemeralMacSigningIdentity } = require('./macos-ephemeral-signing.cjs')
const { validateManifest } = require('./stage-acceleration-bundle.cjs')
const {
  assertRenamedMacosCandidate,
  mergeMacosFreeArchitectureOutputs,
  prepareDualArchitectureCandidate,
} = require('./merge-macos-free-artifacts.cjs')
const { renameMacosChipArtifacts } = require('./rename-macos-chip-artifacts.cjs')
const { compressMacosDmgArtifacts } = require('./compress-macos-dmg.cjs')
const { PRELOAD_PATH: DMG_BUSY_RETRY_PRELOAD_PATH } = require('./macos-dmg-busy-retry.cjs')
const { CHANNEL: DEVELOPER_ID_CHANNEL, SECRET_NAMES: DEVELOPER_ID_SECRETS } = require('./macos-notarize.cjs')
const { createRehearsalSigningLedger } = require('./macos-published-signing-identity.cjs')

const SECURITY_PATH = '/usr/bin/security'
const SECURITY_COMMAND_TIMEOUT_MS = 30_000
const ACCELERATION_ARCHITECTURES = ['arm64', 'x64']
const ACCELERATION_FLAGS = { arm64: '--acceleration-arm64', x64: '--acceleration-x64' }
const MAX_ACCELERATION_MANIFEST_BYTES = 16 * 1024

// 自签的签名预检、临时证书生成和打包进程都用不到 Developer ID 或公证凭据。
const DEVELOPER_ID_ENVIRONMENT_NAMES = [
  DEVELOPER_ID_CHANNEL,
  'XINGMANG_MAC_DEVELOPER_ID_SHA1',
  ...DEVELOPER_ID_SECRETS,
]

const BUILD_MODE_ENVIRONMENT_NAMES = new Set([
  ...DEVELOPER_ID_ENVIRONMENT_NAMES,
  'XINGMANG_RELEASE',
  'XINGMANG_MAC_FREE_RELEASE',
  'XINGMANG_LOCAL_BUILD',
  'XINGMANG_OUTPUT_DIR',
  'XINGMANG_MAC_CI_EPHEMERAL_SIGNING',
  'XINGMANG_MAC_RELEASE_REHEARSAL',
  'XINGMANG_MAC_SIGNING_SHA1',
  'XINGMANG_MAC_SIGNING_P12_PASSWORD',
  'XINGMANG_UPDATE_DEV',
  'XINGMANG_UPDATE_URL',
  // XINGMANG_UNSIGNED_RELEASE 残留会被 electron-builder.config.cjs 的互斥断言
  // 拦下，但那是下游偶然存在的兜底；XINGMANG_ACCELERATION_BUNDLE_DIR 残留没有
  // 任何断言拦，会让免费分发包悄悄带上私有加速资源。
  // 这条清洗不因 --acceleration-<架构> 开关而放松：开关仍然先把继承来的同名变量
  // 删掉，再只为当前这一个架构写回命令行显式给出、且清单架构已核对过的目录。
  'XINGMANG_UNSIGNED_RELEASE',
  'XINGMANG_ACCELERATION_BUNDLE_DIR',
  'XINGMANG_SIGNING_PUBLISHER',
  // 调试用的放行开关：继承进来会让一次发布构建以为自己被允许跳过签名要求。
  'XINGMANG_ALLOW_UNSIGNED_RELEASE',
  // Linux 打包标记会把 productName 换成英文名；残留到 macOS 构建里，beforePack 会拒绝。
  'XINGMANG_LINUX_PACKAGE',
  // macOS 测试包只认一次性身份签名（electron-builder.config.cjs 的 testingBuildMode）；
  // 继承进来的这个标记会把正式发布的 Mac 包标成测试包，客户的崩溃报告就看不见了。
  'XINGMANG_TESTING_BUILD',
  // 哪个站的包：先删掉，再照这次解析出的结果写回（resolveFreeMacBuildOptions），更新地址和出包核对
  // 跟 electron-builder 看到的是同一个站。各个加载打包配置的测试也靠这张表清环境：历史站那套的
  // 发布门禁带着 XINGMANG_PACKAGE_SITE=api 跑 npm test，不清的话那些用例看到的就是历史站的配置。
  'XINGMANG_PACKAGE_SITE',
])

function normalizeFingerprint(value, byteLength = 32) {
  const input = String(value || '').trim()
  const plain = new RegExp(`^[A-Fa-f0-9]{${byteLength * 2}}$`)
  const colonSeparated = new RegExp(`^(?:[A-Fa-f0-9]{2}:){${byteLength - 1}}[A-Fa-f0-9]{2}$`)
  if (!plain.test(input) && !colonSeparated.test(input)) {
    const algorithm = byteLength === 32 ? 'SHA-256' : byteLength === 20 ? 'SHA-1' : `${byteLength * 8} 位`
    throw new Error(`签名证书必须提供有效的 ${algorithm} 指纹`)
  }
  return input.replaceAll(':', '').toUpperCase()
}

function defaultCommandRunner(spec) {
  const result = spawnSync(spec.executable, spec.argv, {
    cwd: spec.cwd,
    env: spec.env,
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw new Error(`无法启动 ${spec.label}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${spec.label} 失败`)
}

function redactSecrets(text, secrets) {
  let redacted = String(text || '')
  for (const secret of secrets) {
    if (secret) redacted = redacted.replaceAll(secret, '***')
  }
  return redacted
}

function defaultCapturedCommand(executable, args, env, label, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    env,
    input: options.stdin,
    shell: false,
    timeout: SECURITY_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  })
  const secrets = options.redactions || []
  if (result.error) throw new Error(`无法启动 ${label}：${result.error.message}`)
  if (result.status !== 0) {
    const reason = redactSecrets(result.stderr?.trim(), secrets) || '未知错误'
    throw new Error(`${label}失败：${reason}`)
  }
  return result.stdout || ''
}

/** Parses `security list-keychains` output into bare absolute paths. */
function parseKeychainSearchList(output) {
  return String(output || '')
    .split('\n')
    .map((line) => line.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0)
}

/**
 * Quotes one token for the `security -i` line parser, which understands double
 * quotes and backslash escapes. Control characters would split the line into a
 * second, unintended subcommand, so they are refused rather than escaped.
 */
function quoteSecurityArgument(value) {
  const token = String(value)
  if (/[\0\r\n]/.test(token)) throw new Error('security 子命令参数不能包含控制字符')
  return `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * Builds one `security` invocation. Passwords must never reach argv: any local
 * user can read a running process's full command line with `ps -axww`, which
 * on this path would hand them the temporary keychain password and the P12
 * password, and with them the signing private key. `options.secrets` marks the
 * argument values that carry one; such a subcommand is fed to `security -i` on
 * stdin instead, where only this process and the child can see it.
 */
function resolveMacosSecurityCommand(args, options = {}) {
  const command = args[0] || 'command'
  const secrets = (options.secrets || []).map((secret) => String(secret)).filter((secret) => secret.length > 0)
  const label = `security ${command}`
  if (secrets.length === 0) {
    return { executable: SECURITY_PATH, argv: args, label, stdin: undefined, redactions: [] }
  }
  for (const secret of secrets) {
    if (!args.some((argument) => String(argument) === secret)) {
      throw new Error('security 子命令声明的机密参数不在参数表中')
    }
  }
  return {
    executable: SECURITY_PATH,
    argv: ['-i'],
    label,
    stdin: `${args.map(quoteSecurityArgument).join(' ')}\n`,
    redactions: secrets,
  }
}

/**
 * Parses the release operator's own command line. Carrying the private
 * acceleration nodes is opt-in through these flags rather than through
 * XINGMANG_ACCELERATION_BUNDLE_DIR, because a leftover environment variable is
 * exactly what the sanitizer above exists to stop: an accidentally inherited
 * value must never decide whether a public installer ships private nodes.
 *
 * 这两个开关与 --ci-temporary-signing 并不互斥。2026-09-19 之前互斥，理由是 CI 上
 * 根本没有线路资源，写死这条限制比让构建跑到一半再失败要直白；产品所有者当天决定
 * 把共享线路随源码提交之后，package-for-testing.yml 在 runner 上就能把资源准备
 * 出来（scripts/prepare-acceleration-bundle.cjs），前提不再成立。签名身份仍然是
 * 一次性的，这一点与带不带线路无关。
 */
function parseFreeMacBuildArguments(argv = []) {
  const tokens = [...argv]
  let ciTemporarySigning = false
  let keepPackage = false
  let rehearsalIdentity
  const requested = {}
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--ci-temporary-signing') {
      ciTemporarySigning = true
      continue
    }
    if (token === '--ci-keep-package') {
      keepPackage = true
      continue
    }
    if (token === '--rehearsal-identity') {
      if (rehearsalIdentity !== undefined) throw new Error('--rehearsal-identity 只能出现一次')
      const fingerprint = tokens[index + 1]
      if (!fingerprint || fingerprint.startsWith('--')) {
        throw new Error('--rehearsal-identity 需要一个 SHA-256 指纹')
      }
      rehearsalIdentity = fingerprint
      index += 1
      continue
    }
    const architecture = ACCELERATION_ARCHITECTURES.find((value) => ACCELERATION_FLAGS[value] === token)
    if (!architecture) throw new Error(`无法识别的参数：${token}`)
    if (requested[architecture] !== undefined) throw new Error(`${token} 只能出现一次`)
    const value = tokens[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${token} 需要一个私有加速资源目录的绝对路径`)
    requested[architecture] = value
    index += 1
  }
  // 这个开关只是「别在收尾时删掉产物」，签名身份、证书校验和产物校验一步不变。
  // 没有 --ci-temporary-signing 时留着它没有意义：那条路径的产物本来就归发布者
  // 自己保管，静默忽略会让人以为发布构建也认这个开关。
  if (keepPackage && !ciTemporarySigning) {
    throw new Error('--ci-keep-package 只能与 --ci-temporary-signing 一起使用')
  }
  // 两条路径的签名方式正相反：一次性签名走自定义 sign 钩子，排练走的正是发布那条
  // 「electron-builder 自己按名字在 keychain 里找身份」。同时给就说不清在验哪一条。
  if (rehearsalIdentity !== undefined && ciTemporarySigning) {
    throw new Error('--rehearsal-identity 与 --ci-temporary-signing 不能同时使用')
  }
  const selected = ACCELERATION_ARCHITECTURES.filter((architecture) => requested[architecture] !== undefined)
  if (selected.length === 0) {
    return { ciTemporarySigning, keepPackage, rehearsalIdentity, accelerationBundles: undefined }
  }
  // 一次发布必须同时出两个架构：更新清单要精确引用两份 ZIP，只带一个架构的线路
  // 会做出一个「一半用户有加速、一半没有」的版本，而且产物校验本来就过不了。
  if (selected.length !== ACCELERATION_ARCHITECTURES.length) {
    throw new Error('携带私有加速线路必须同时提供 --acceleration-arm64 与 --acceleration-x64')
  }
  return {
    ciTemporarySigning,
    keepPackage,
    rehearsalIdentity,
    accelerationBundles: { arm64: requested.arm64, x64: requested.x64 },
  }
}

/**
 * Confirms the operator pointed each flag at a staged bundle for that same
 * architecture before a build that runs for many minutes starts. beforePack
 * checks this too, but only after the first architecture has been packed, and
 * swapping the two directories is the mistake this flag pair invites.
 */
function resolveAccelerationBundleDirectory(value, projectRoot, architecture) {
  const label = `${architecture} 私有加速资源目录`
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error(`${label}必须是绝对路径`)
  }
  const resolved = path.resolve(value)
  const relative = path.relative(path.resolve(projectRoot), resolved)
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error(`${label}必须位于项目目录之外`)
  }
  let stats
  try {
    stats = fs.lstatSync(resolved)
  } catch {
    throw new Error(`${label}不存在`)
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${label}必须是普通目录，不能是链接`)
  const manifestPath = path.join(resolved, 'manifest.json')
  let manifestStats
  try {
    manifestStats = fs.lstatSync(manifestPath)
  } catch {
    throw new Error(`${label}缺少资源清单 manifest.json`)
  }
  if (!manifestStats.isFile() || manifestStats.isSymbolicLink() || manifestStats.size > MAX_ACCELERATION_MANIFEST_BYTES) {
    throw new Error(`${label}的资源清单必须是普通文件且不超过 16 KiB`)
  }
  let manifest
  try {
    manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
  } catch {
    throw new Error(`${label}的资源清单无效`)
  }
  if (manifest.version !== 2 || manifest.platform !== 'darwin' || manifest.arch !== architecture) {
    throw new Error(`${label}的资源清单不是 ${architecture} 架构的 macOS 加速资源`)
  }
  return resolved
}

function resolveAccelerationTargets(bundles, projectRoot, outputDirectory) {
  if (!bundles) return undefined
  const targets = ACCELERATION_ARCHITECTURES.map((architecture) => ({
    architecture,
    bundleDirectory: resolveAccelerationBundleDirectory(bundles[architecture], projectRoot, architecture),
    stageDirectory: path.join(outputDirectory, `arch-${architecture}`),
  }))
  if (targets[0].bundleDirectory === targets[1].bundleDirectory) {
    throw new Error('两个架构必须使用各自的私有加速资源目录')
  }
  return targets
}

function createSanitizedEnvironment(environment, identityName, signingCertificateSha256) {
  const sanitized = { ...environment }
  for (const name of Object.keys(sanitized)) {
    if (BUILD_MODE_ENVIRONMENT_NAMES.has(name)
      || /^(?:APPLE|AZURE|CSC)_/.test(name)
      || /^WIN_CSC_/.test(name)) {
      delete sanitized[name]
    }
  }
  sanitized.CSC_NAME = identityName
  sanitized.XINGMANG_MAC_SIGNING_SHA256 = signingCertificateSha256
  return sanitized
}

function resolveFreeMacBuildOptions(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '..'))
  const packageVersion = options.packageVersion || require(path.join(projectRoot, 'package.json')).version
  const environment = options.env || process.env
  const platform = options.platform || process.platform

  if (platform !== 'darwin') throw new Error('macOS 免费分发只能在 macOS 上构建')
  if (environment.XINGMANG_RELEASE === '1') {
    throw new Error('XINGMANG_RELEASE=1 与 macOS 免费分发模式不能同时启用')
  }

  const identityName = String(environment.CSC_NAME || '').trim()
  if (!identityName) throw new Error('缺少 CSC_NAME：必须指定 macOS 免费发布签名身份')
  const signingCertificateSha256 = normalizeFingerprint(environment.XINGMANG_MAC_SIGNING_SHA256)
  let ephemeralSigning
  if (options.ephemeralSigning !== undefined) {
    if (!options.skipChecks) {
      throw new Error('CI 临时签名只能复用已完成的检查')
    }
    const identitySha1 = normalizeFingerprint(options.ephemeralSigning?.identitySha1, 20)
    const rawKeychainPath = String(options.ephemeralSigning?.keychainPath || '').trim()
    if (!rawKeychainPath || rawKeychainPath.includes('\0') || !path.isAbsolute(rawKeychainPath)) {
      throw new Error('CI 临时签名 keychain 必须是绝对路径')
    }
    ephemeralSigning = {
      identitySha1,
      keychainPath: path.resolve(rawKeychainPath),
    }
  }
  const packageSite = resolvePackageSite(environment)
  const expectedUpdateUrl = resolvePackageUpdateUrl(environment, packageVersion)
  const outputRequest = options.outputDirectory ?? environment.XINGMANG_OUTPUT_DIR ?? `release-free-${packageVersion}`
  const outputDirectory = resolveEmptyReleaseOutputDirectory(projectRoot, packageVersion, outputRequest)

  const npmCliPath = options.npmCliPath || environment.npm_execpath
  if (!npmCliPath && !options.skipChecks) {
    throw new Error('无法定位当前 npm CLI，请通过 npm run dist:mac:free 启动构建')
  }

  const electronBuilderCliPath = options.electronBuilderCliPath
    || path.join(projectRoot, 'node_modules', 'electron-builder', 'cli.js')
  if (!options.electronBuilderCliPath && !fs.existsSync(electronBuilderCliPath)) {
    throw new Error('无法定位已安装的 electron-builder CLI')
  }

  const baseEnvironment = createSanitizedEnvironment(
    environment,
    identityName,
    signingCertificateSha256,
  )
  const builderEnvironment = {
    ...baseEnvironment,
    XINGMANG_MAC_FREE_RELEASE: '1',
    XINGMANG_OUTPUT_DIR: outputDirectory,
    XINGMANG_UPDATE_URL: expectedUpdateUrl,
    // 星芒站那套不写，环境跟加这个开关以前一样。
    ...(packageSite === 'api' ? { XINGMANG_PACKAGE_SITE: packageSite } : {}),
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    // 排练跑在 pull_request 事件上，而 electron-builder 在 PR 上默认整段跳过 macOS
    // 签名，跳得还很安静：包照样出，只是没签。不打开这一条，排练就会"通过"一个
    // 根本没签名的包，正好把它要验的东西验丢。发布走 workflow_dispatch，两个变量
    // 都不设，electron-builder.config.cjs 那边也拒绝单独出现的 CSC_FOR_PULL_REQUEST。
    ...(options.releaseRehearsal ? {
      XINGMANG_MAC_RELEASE_REHEARSAL: '1',
      CSC_FOR_PULL_REQUEST: 'true',
    } : {}),
    ...(ephemeralSigning ? {
      XINGMANG_MAC_CI_EPHEMERAL_SIGNING: '1',
      XINGMANG_MAC_SIGNING_SHA1: ephemeralSigning.identitySha1,
      CSC_KEYCHAIN: ephemeralSigning.keychainPath,
      CSC_FOR_PULL_REQUEST: 'true',
    } : {}),
  }

  const accelerationTargets = resolveAccelerationTargets(
    options.accelerationBundles,
    projectRoot,
    outputDirectory,
  )

  return {
    projectRoot,
    packageVersion,
    outputDirectory,
    accelerationTargets,
    identityName,
    signingCertificateSha256,
    ephemeralSigning,
    expectedUpdateUrl,
    npmCliPath,
    electronBuilderCliPath,
    baseEnvironment,
    builderEnvironment,
    childEnvironment: builderEnvironment,
    commandRunner: options.commandRunner || defaultCommandRunner,
    verifySigning: options.verifySigning || verifyFreeMacSigningIdentity,
    verifyArtifacts: options.verifyArtifacts || verifyMacosFreeArtifacts,
    mergeArtifacts: options.mergeArtifacts || mergeMacosFreeArchitectureOutputs,
    prepareDualCandidate: options.prepareDualCandidate || prepareDualArchitectureCandidate,
    renameArtifacts: options.renameArtifacts || renameMacosChipArtifacts,
    assertRenamedCandidate: options.assertRenamedCandidate || assertRenamedMacosCandidate,
    compressDmgs: options.compressDmgs || compressMacosDmgArtifacts,
  }
}

/**
 * Takes ownership of the build output directory so a failed build can take its
 * own half-written artifacts with it. The recorded identity is re-checked
 * before anything is deleted: a build runs for minutes, and whatever sits at
 * that path when it ends may no longer be the directory this build created.
 * A caller that wants the failed output preserved creates an empty directory
 * itself and points XINGMANG_OUTPUT_DIR at it — this only ever removes a
 * directory it created.
 */
function claimReleaseOutputDirectory(outputDirectory) {
  let created = false
  try {
    fs.mkdirSync(outputDirectory)
    created = true
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const stats = fs.lstatSync(outputDirectory)
  return { created, dev: stats.dev, ino: stats.ino }
}

function discardClaimedOutputDirectory(outputDirectory, claim) {
  if (!claim.created) return false
  let stats
  try {
    stats = fs.lstatSync(outputDirectory)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    return false
  }
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.dev !== claim.dev || stats.ino !== claim.ino) {
    return false
  }
  fs.rmSync(outputDirectory, { recursive: true, force: true })
  return true
}

async function runFreeMacBuild(options = {}) {
  const build = resolveFreeMacBuildOptions(options)
  await build.verifySigning({
    identityName: build.identityName,
    expectedFingerprint: build.signingCertificateSha256,
    env: build.baseEnvironment,
    publishedIdentity: !build.ephemeralSigning,
  })

  // The runner contract is "resolve on success, throw on failure": the default
  // runner turns a nonzero exit into an Error, so there is no return value to
  // inspect here.
  const run = async (label, argv, env) => {
    await build.commandRunner({
      label,
      executable: process.execPath,
      argv,
      cwd: build.projectRoot,
      env,
      shell: false,
    })
  }

  if (!options.skipChecks) {
    await run('TypeScript 类型检查', [build.npmCliPath, 'run', 'typecheck'], build.baseEnvironment)
    await run('全部测试', [build.npmCliPath, 'test'], build.baseEnvironment)
    await run('编译应用', [build.npmCliPath, 'run', 'compile'], build.baseEnvironment)
  }
  const outputClaim = claimReleaseOutputDirectory(build.outputDirectory)
  // 两次构建都带上 --require：映像弹出时被占用的那一种失败，在 electron-builder 自己的进程里
  // 只重打那一个映像（macos-dmg-busy-retry.cjs）。在这一层重跑 electron-builder 会把两个架构
  // 都重新签一遍，所以不在这里重试。
  try {
    const candidate = { outputDirectory: build.outputDirectory, version: build.packageVersion }
    if (build.accelerationTargets) {
      // 带线路时必须一个架构一次构建：Mac 加速资源目录是按架构准备的，
      // 一次 --arm64 --x64 的构建会在不匹配的那个架构上被 beforePack 拒掉。
      for (const target of build.accelerationTargets) {
        await run(`构建 macOS 免费分发包（${target.architecture}，含私有加速线路）`, [
          '--require', DMG_BUSY_RETRY_PRELOAD_PATH,
          build.electronBuilderCliPath,
          '--config', 'electron-builder.config.cjs',
          '--mac', 'dmg', 'zip',
          `--${target.architecture}`,
          '--publish', 'never',
        ], {
          ...build.builderEnvironment,
          XINGMANG_OUTPUT_DIR: target.stageDirectory,
          XINGMANG_ACCELERATION_BUNDLE_DIR: target.bundleDirectory,
        })
      }
      await build.mergeArtifacts({
        ...candidate,
        stages: build.accelerationTargets.map((target) => ({
          architecture: target.architecture,
          directory: target.stageDirectory,
        })),
      })
    } else {
      await run('构建 macOS 免费分发包', [
        '--require', DMG_BUSY_RETRY_PRELOAD_PATH,
        build.electronBuilderCliPath,
        '--config', 'electron-builder.config.cjs',
        '--mac', 'dmg', 'zip',
        '--arm64', '--x64',
        '--publish', 'never',
      ], build.builderEnvironment)
      await build.prepareDualCandidate(candidate)
    }

    // electron-builder 只会打出带 -arm64 / -x64 的名字，客户看不懂该装哪个，所以
    // 发行名在这里统一换成带芯片名的那一套。必须在校验之前：产物校验、SHA256SUMS
    // 和更新清单核对认的都是发行名。
    await build.renameArtifacts(candidate)
    // 构建端只检查改名后的候选。两个签名都绑定最终文件名，由发布环境逐项签发、验签。
    await build.assertRenamedCandidate(candidate)

    // 两个 DMG 换成 LZMA 压缩，客户第一次下载小三成左右（原因见 compress-macos-dmg.cjs）。
    // 必须在校验之前：校验要挂载、检查的是真正发出去的那一份。
    await build.compressDmgs({
      outputDirectory: build.outputDirectory,
      version: build.packageVersion,
      env: build.baseEnvironment,
    })

    const artifacts = await build.verifyArtifacts({
      projectRoot: build.projectRoot,
      outputDirectory: build.outputDirectory,
      version: build.packageVersion,
      identityName: build.identityName,
      signingCertificateSha256: build.signingCertificateSha256,
      expectedUpdateUrl: build.expectedUpdateUrl,
      env: build.baseEnvironment,
      publishedIdentity: !build.ephemeralSigning,
    })
    return { ...artifacts, outputDirectory: build.outputDirectory }
  } catch (error) {
    // 下一次构建会被「输出目录不是空目录」直接拒掉，而在发布压力下手工
    // rm -rf 一个发布目录正是误删的高发场景，所以失败路径自己收尾。
    if (discardClaimedOutputDirectory(build.outputDirectory, outputClaim)) {
      throw new Error(
        `${error.message}；失败的构建输出已删除：${build.outputDirectory}`,
        { cause: error },
      )
    }
    throw new Error(
      `${error.message}；请确认其中没有需要保留的产物后删除该目录再重试：${build.outputDirectory}`,
      { cause: error },
    )
  }
}

async function runCiFreeMacBuild(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '..'))
  if ((options.platform || process.platform) !== 'darwin') {
    throw new Error('CI 临时 macOS 免费签名只能在 macOS 上运行')
  }
  const environment = { ...(options.env || process.env) }
  for (const name of DEVELOPER_ID_ENVIRONMENT_NAMES) delete environment[name]
  // The signing identity's private key sits in a keychain on the runner's
  // disk for the length of this build. That is only acceptable on a
  // single-tenant runner that is destroyed afterwards; a self-hosted or shared
  // runner lets a later job read it.
  const runnerEnvironment = String(environment.RUNNER_ENVIRONMENT || '').trim()
  if (runnerEnvironment && runnerEnvironment !== 'github-hosted') {
    throw new Error('CI 临时 macOS 免费签名只能在一次性托管 runner 上运行')
  }
  const nextEntropy = options.randomBytes || randomBytes
  const identityName = 'XingMang CI Free Update Identity'
  // Separate draws: deriving both passwords from one value collapses the
  // keychain password and the P12 password into a single secret, and the
  // output directory name is visible to anyone who can list the project root.
  const keychainPassword = `CiKeychain!${nextEntropy(16).toString('hex')}Aa1`
  const p12Password = `CiP12!${nextEntropy(16).toString('hex')}Aa1`
  const outputEntropy = nextEntropy(16).toString('hex')
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-macos-free-ci-')))
  const certificateDirectory = path.join(temporaryRoot, 'certificate')
  const keychainPath = path.join(temporaryRoot, 'ci-signing.keychain-db')
  // 默认这是一次演练：产物只用来证明打包链路还成立，留在盘上只会让下一次构建
  // 撞上「输出目录不是空目录」。--ci-keep-package 是唯一的例外，它服务于
  // package-for-testing.yml：那条链路要把产物交给 upload-artifact，所以目录名
  // 必须是工作流能预先写死的一个常量，而不是带进程号和随机数的演练目录。
  const keepPackage = options.keepPackage === true
  const packageVersion = keepPackage
    ? options.packageVersion || require(path.join(projectRoot, 'package.json')).version
    : undefined
  const outputRequest = keepPackage
    ? `release-free-ci-${packageVersion}`
    : `release-free-ci-${process.pid}-${outputEntropy.slice(0, 12)}`
  const outputPath = path.join(projectRoot, outputRequest)
  const runSecurity = options.runSecurity || ((args, commandOptions = {}) => {
    const command = resolveMacosSecurityCommand(args, commandOptions)
    process.stdout.write(`[macOS CI signing] ${command.label}\n`)
    return defaultCapturedCommand(
      command.executable,
      command.argv,
      environment,
      command.label,
      { stdin: command.stdin, redactions: command.redactions },
    )
  })
  const createCertificate = options.createCertificate || createFreeMacSigningCertificate
  const certificateFingerprint = options.certificateFingerprint || ((certificatePath) => {
    const output = defaultCapturedCommand('/usr/bin/openssl', [
      'x509', '-in', certificatePath, '-noout', '-fingerprint', '-sha256',
    ], environment, 'OpenSSL 证书指纹读取')
    return normalizeFingerprint(output.split('=', 2)[1] || '')
  })
  const certificateSha1 = options.certificateSha1 || ((certificatePath) => {
    const output = defaultCapturedCommand('/usr/bin/openssl', [
      'x509', '-in', certificatePath, '-noout', '-fingerprint', '-sha1',
    ], environment, 'OpenSSL 证书 SHA-1 指纹读取')
    return normalizeFingerprint(output.split('=', 2)[1] || '', 20)
  })
  const verifyEphemeralSigning = options.verifyEphemeralSigning || verifyEphemeralMacSigningIdentity
  // P-20: this rehearsal used to hand the build a preflight that returned a
  // constant, which left the certificate policy checks — self-signature,
  // validity window, exclusive critical codeSigning EKU, private-key identity
  // agreeing with the certificate — as the one part of a release that CI never
  // executed. They run here against a real certificate and real security and
  // openssl output; only the trust filter is relaxed, for the reason given in
  // buildCodeSigningIdentityQuery.
  const verifySigningIdentity = options.verifySigning || verifyFreeMacSigningIdentity
  const runBuild = options.runBuild || runFreeMacBuild
  const removeDirectory = options.removeDirectory || ((directory) => fs.rmSync(directory, {
    recursive: true,
    force: true,
  }))
  let keychainCreated = false
  let originalSearchList = null
  let result
  let failure
  let released = false
  const cleanupErrors = []
  const attemptCleanup = (cleanup) => {
    try {
      cleanup()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  const releaseResources = () => {
    if (released) return
    released = true
    if (originalSearchList && originalSearchList.length > 0) {
      attemptCleanup(() => runSecurity(['list-keychains', '-d', 'user', '-s', ...originalSearchList]))
    }
    if (keychainCreated) attemptCleanup(() => runSecurity(['delete-keychain', keychainPath]))
    // 失败路径不靠这一行：runFreeMacBuild 自己会删掉它没能构建完的输出目录，
    // 所以留下来的一定是一份通过了全部产物校验的包。
    if (!keepPackage) attemptCleanup(() => removeDirectory(outputPath))
    attemptCleanup(() => removeDirectory(temporaryRoot))
  }
  // Without this, a cancelled CI job or a local Ctrl-C skips the `finally`
  // below and leaves the user-domain search list pointing at a keychain under
  // /var/folders that the system will reap. Every later `codesign` and
  // `security find-identity` on that machine then resolves against a keychain
  // that no longer exists.
  const signalHandle = options.signalHandle || process
  const terminationSignals = ['SIGINT', 'SIGTERM']
  const handleTerminationSignal = (signal) => {
    releaseResources()
    for (const name of terminationSignals) signalHandle.removeListener(name, handleTerminationSignal)
    signalHandle.kill(signalHandle.pid, signal)
  }
  for (const name of terminationSignals) signalHandle.on(name, handleTerminationSignal)

  try {
    const certificate = createCertificate({
      outputDirectory: certificateDirectory,
      commonName: identityName,
      password: p12Password,
      env: environment,
    })
    const certificatePath = certificate.certificatePath
    const fingerprint = normalizeFingerprint(certificateFingerprint(certificatePath))
    const identitySha1 = normalizeFingerprint(certificateSha1(certificatePath), 20)
    runSecurity(['create-keychain', '-p', keychainPassword, keychainPath], { secrets: [keychainPassword] })
    keychainCreated = true
    // The stdin-fed form reports failure through the same exit status, but this
    // is the one step whose silent failure would surface only much later, as a
    // confusing signing error. Confirm the keychain reached disk.
    if (!fs.existsSync(keychainPath)) throw new Error('创建临时签名 keychain 失败')
    runSecurity(['set-keychain-settings', '-lut', '21600', keychainPath])
    runSecurity(['unlock-keychain', '-p', keychainPassword, keychainPath], { secrets: [keychainPassword] })
    runSecurity([
      'import', certificate.p12Path,
      '-k', keychainPath,
      '-f', 'pkcs12',
      '-P', p12Password,
      '-T', '/usr/bin/codesign',
    ], { secrets: [p12Password] })
    runSecurity([
      'set-key-partition-list',
      '-S', 'apple-tool:,apple:,codesign:',
      '-s', '-k', keychainPassword,
      keychainPath,
    ], { secrets: [keychainPassword] })
    // codesign resolves a signing identity through the user keychain search
    // list; passing --keychain does not by itself make an isolated keychain
    // visible to it. The original list is captured first and restored during
    // cleanup, so the change never outlives this build. Nothing is written to
    // the admin domain, the system keychain, or Trust Settings.
    const currentSearchList = parseKeychainSearchList(runSecurity(['list-keychains', '-d', 'user']))
    // An unparseable or empty answer would turn the restore below into a bare
    // `list-keychains -d user -s`, which empties the search list and drops the
    // login keychain out of it for good. Refuse to touch what cannot be put back.
    if (currentSearchList.length === 0 || !currentSearchList.every((entry) => path.isAbsolute(entry))) {
      throw new Error('无法解析当前用户 keychain 搜索列表，已放弃修改以免留下无法恢复的状态')
    }
    originalSearchList = currentSearchList
    runSecurity(['list-keychains', '-d', 'user', '-s', keychainPath, ...originalSearchList])
    await verifyEphemeralSigning({
      platform: 'darwin',
      identitySha1,
      keychainPath,
      probePath: path.join(temporaryRoot, 'private-key-probe'),
      env: environment,
    })

    result = await runBuild({
      projectRoot,
      platform: 'darwin',
      env: {
        ...environment,
        CSC_NAME: identityName,
        XINGMANG_MAC_SIGNING_SHA256: fingerprint,
      },
      outputDirectory: outputRequest,
      accelerationBundles: options.accelerationBundles,
      skipChecks: true,
      ephemeralSigning: { identitySha1, keychainPath },
      verifySigning: (verifyOptions) => verifySigningIdentity({
        ...verifyOptions,
        trustedIdentitiesOnly: false,
      }),
    })
  } catch (error) {
    failure = error
  } finally {
    for (const name of terminationSignals) signalHandle.removeListener(name, handleTerminationSignal)
    releaseResources()
  }
  if (failure || cleanupErrors.length > 0) {
    const errors = [...(failure ? [failure] : []), ...cleanupErrors]
    if (errors.length === 1) throw errors[0]
    throw new AggregateError(errors, errors.map((error) => error.message).join('; '))
  }
  return { ...result, cleaned: true, keptOutputDirectory: keepPackage ? outputPath : undefined }
}

async function main() {
  try {
    const args = parseFreeMacBuildArguments(process.argv.slice(2))
    if (args.ciTemporarySigning) {
      const ciResult = await runCiFreeMacBuild({
        keepPackage: args.keepPackage,
        accelerationBundles: args.accelerationBundles,
      })
      if (ciResult.keptOutputDirectory) {
        process.stdout.write(
          `macOS 免费分发包已通过全部产物校验${args.accelerationBundles ? '（已携带私有加速线路）' : ''}，`
          + `签名材料已清理：${ciResult.keptOutputDirectory}\n`
          + '注意：这份包由 CI 现场生成的一次性身份签名，只能用来安装试用，'
          + '不能发给客户，也无法与发布身份签名的版本互相自动更新\n',
        )
      } else {
        process.stdout.write('macOS 免费分发真实构建已通过临时签名验证，临时产物和签名材料已清理\n')
      }
    } else if (args.rehearsalIdentity) {
      // 排练：与正式发布同一条代码路径（electron-builder 按 CSC_NAME 在 keychain
      // 里找身份、publishedIdentity 口径的签名预检与产物校验、按架构分两次构建再
      // 合并），只把台账对账的对象换成现场生成的一次性证书。
      const ledger = createRehearsalSigningLedger(args.rehearsalIdentity)
      const result = await runFreeMacBuild({
        accelerationBundles: args.accelerationBundles,
        // typecheck、npm test 与 compile 由调用方在它前面跑过了；再跑一遍只是把
        // 作业拖长半小时，不会多验出任何东西。
        skipChecks: true,
        releaseRehearsal: true,
        verifySigning: (verifyOptions) => verifyFreeMacSigningIdentity({ ...verifyOptions, ...ledger }),
        verifyArtifacts: (verifyOptions) => verifyMacosFreeArtifacts({
          ...verifyOptions,
          assertPublishedIdentity: ledger.assertPublishedIdentity,
        }),
      })
      process.stdout.write(
        `macOS 发布路径排练通过：${result.outputDirectory}\n`
        + '注意：这份包由排练用的一次性证书签名，不能发给任何人\n',
      )
    } else {
      const result = await runFreeMacBuild({ accelerationBundles: args.accelerationBundles })
      const carried = args.accelerationBundles ? '（已携带私有加速线路）' : ''
      process.stdout.write(`macOS 免费分发产物已通过本地验证${carried}：${result.outputDirectory}\n`)
    }
  } catch (error) {
    process.stderr.write(`macOS 免费分发构建失败：${error.message}\n`)
    process.exitCode = 1
  }
}

if (require.main === module) main()

module.exports = {
  BUILD_MODE_ENVIRONMENT_NAMES,
  parseFreeMacBuildArguments,
  resolveMacosSecurityCommand,
  resolveFreeMacBuildOptions,
  runCiFreeMacBuild,
  runFreeMacBuild,
}
