// Only the launcher sees the GitHub secrets. The builder gets a short-lived
// keychain and a certificate fingerprint, never the P12, password, team or API key.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const CHANNEL = 'XINGMANG_MAC_DEVELOPER_ID_RELEASE'
const PROFILE = 'xingmang-notary'
const BUILDER_STAGES = new Set([
  '应用打包', '应用签名', '复核 Developer ID 签名', '准备应用公证包', 'Apple 公证',
  '贴公证票据', '核对公证票据', 'Gatekeeper 核验',
])
const SECRET_NAMES = Object.freeze([
  'XINGMANG_MAC_DEVELOPER_ID_P12_BASE64',
  'XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD',
  'XINGMANG_MAC_DEVELOPER_ID_TEAM_ID',
  'XINGMANG_MAC_NOTARY_KEY_BASE64',
  'XINGMANG_MAC_NOTARY_KEY_ID',
  'XINGMANG_MAC_NOTARY_ISSUER_ID',
])
const CONFLICTS = [
  'XINGMANG_RELEASE', 'XINGMANG_MAC_FREE_RELEASE', 'XINGMANG_UNSIGNED_RELEASE',
  'XINGMANG_LOCAL_BUILD', 'XINGMANG_MAC_CI_EPHEMERAL_SIGNING', 'XINGMANG_MAC_RELEASE_REHEARSAL',
  'XINGMANG_TESTING_BUILD', 'XINGMANG_LINUX_PACKAGE', 'XINGMANG_UPDATE_DEV',
  'XINGMANG_ALLOW_UNSIGNED_RELEASE',
]

class BuildError extends Error {}

function assertChannel(env) {
  if (env[CHANNEL] !== '1') throw new BuildError('Developer ID 打包必须指定 XINGMANG_MAC_DEVELOPER_ID_RELEASE=1')
  if (env.XINGMANG_PACKAGE_SITE && env.XINGMANG_PACKAGE_SITE !== 'xm') {
    throw new BuildError('Developer ID 只用于星芒站，XINGMANG_PACKAGE_SITE 只允许 xm')
  }
  for (const name of CONFLICTS) {
    if (env[name] && env[name] !== '0') throw new BuildError('Developer ID 不能同时设置 ' + name)
  }
  if (env.CSC_FOR_PULL_REQUEST !== undefined || env.CSC_NAME || env.CSC_LINK || env.CSC_KEY_PASSWORD
    || env.XINGMANG_MAC_SIGNING_SHA1 || env.XINGMANG_MAC_SIGNING_SHA256
    || env.XINGMANG_MAC_SIGNING_P12_BASE64 || env.XINGMANG_MAC_SIGNING_P12_PASSWORD) {
    throw new BuildError('Developer ID 不能混用其他签名身份或 PR 签名设置')
  }
}

function assertHostedMac(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
    || env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'macOS') {
    throw new BuildError('Developer ID 只允许在手动触发的 GitHub 托管 Mac 上运行')
  }
}

function requireSecrets(env) {
  const missing = SECRET_NAMES.filter(name => !env[name]?.trim())
  if (missing.length) throw new BuildError('Developer ID 缺少 GitHub 保密项 ' + missing.join('、'))
}

function resolveDeveloperIdSigning(env) {
  const hasInputs = SECRET_NAMES.some(name => env[name] !== undefined)
  const identity = env.XINGMANG_MAC_DEVELOPER_ID_SHA1
  if (!env[CHANNEL] || env[CHANNEL] === '0') {
    if (!hasInputs && identity === undefined) return null
  }
  assertChannel(env)
  if (hasInputs || !identity) {
    requireSecrets(env)
    throw new BuildError('请用 scripts/macos-notarize-build.cjs 准备 Developer ID 签名，不能直接传入保密项')
  }
  assertHostedMac(env)
  if (!/^[A-F0-9]{40}$/.test(identity) || !path.isAbsolute(env.CSC_KEYCHAIN || '')) {
    throw new BuildError('Developer ID 缺少临时钥匙串或证书指纹')
  }
  return { identity, keychain: env.CSC_KEYCHAIN, stageFile: builderStageFile(env.CSC_KEYCHAIN) }
}

function builderStageFile(keychain) {
  return path.join(path.dirname(keychain), 'builder-stage')
}

// electron-builder can fail before afterSign runs. Mark the handoff to the
// signer in afterPack and reset after each successful architecture. Never
// store stdout, thrown messages, or even a string supplied by the packager.
function recordBuilderStage(signing, stage) {
  if (!signing.stageFile) return
  if (!BUILDER_STAGES.has(stage)) throw new BuildError('无法识别应用打包步骤')
  const temporary = signing.stageFile + '.tmp'
  fs.writeFileSync(temporary, stage, { flag: 'wx', mode: 0o600 })
  fs.renameSync(temporary, signing.stageFile)
}

function readBuilderStage(keychain) {
  const file = builderStageFile(keychain)
  try {
    const stat = fs.lstatSync(file)
    if (stat.isFile() && stat.nlink === 1 && stat.size <= 128) {
      const stage = fs.readFileSync(file, 'utf8')
      if (BUILDER_STAGES.has(stage)) return stage
    }
  } catch {
    // A crash before the first hook, or an unreadable marker, is a build
    // failure. Diagnostics from a child are never an alternate source.
  }
  return '应用打包'
}

// Child errors, tool output and builder identity logs can all contain private
// material. Only fixed stage names may be propagated across this boundary.
// `capture` is for the package inspection, which has to read what codesign and
// hdiutil print on stderr. It stays on the error object and out of its message.
function createRunner(env, spawn = spawnSync) {
  const safeEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8' }
  for (const key of ['HOME', 'TMPDIR', 'USER', 'DEVELOPER_DIR']) {
    if (env[key]) safeEnv[key] = env[key]
  }
  return function run(label, executable, args, options = {}) {
    let result
    try {
      result = spawn(executable, args, {
        cwd: path.resolve(__dirname, '..'),
        env: options.env || safeEnv,
        input: options.input,
        stdio: options.quiet ? 'ignore' : 'pipe',
        encoding: 'utf8',
        shell: false,
        timeout: options.timeout || 120_000,
        maxBuffer: options.capture ? 16 * 1024 * 1024 : 1024 * 1024,
      })
    } catch {
      throw new BuildError(label + '启动失败')
    }
    if (result.error || result.status !== 0) {
      const error = new BuildError(label + '失败')
      if (options.capture) Object.defineProperty(error, 'stderr', { value: result.stderr || '' })
      throw error
    }
    return options.capture ? { stdout: result.stdout || '', stderr: result.stderr || '' } : result.stdout || ''
  }
}

function verifySignature(file, identity, run) {
  const requirement = '=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
    + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf = H"' + identity + '"'
  run('复核 Developer ID 签名', '/usr/bin/codesign', [
    '--verify', '--strict', '--all-architectures', ...(file.endsWith('.app') ? ['--deep'] : []),
    '-R', requirement, file,
  ])
}

function verifyTicket(file, identity, run) {
  run('核对公证票据', '/usr/bin/xcrun', ['stapler', 'validate', file])
  verifySignature(file, identity, run)
  const assessment = file.endsWith('.dmg') ? ['open', '--context', 'context:primary-signature'] : ['execute']
  run('Gatekeeper 核验', '/usr/sbin/spctl', ['--assess', '--type', ...assessment, file])
}

function notarize(file, submission, signing, run) {
  const response = run('Apple 公证', '/usr/bin/xcrun', [
    'notarytool', 'submit', submission, '--keychain-profile', PROFILE, '--keychain', signing.keychain,
    '--wait', '--output-format', 'json',
  ], { timeout: 45 * 60_000 })
  let result
  try {
    result = JSON.parse(response)
  } catch {
    throw new BuildError('无法确认 Apple 公证结果')
  }
  if (result?.status !== 'Accepted') throw new BuildError('Apple 公证未获通过')
  run('贴公证票据', '/usr/bin/xcrun', ['stapler', 'staple', file])
  verifyTicket(file, signing.identity, run)
}

function createNotaryHooks(signing, execute = createRunner(process.env)) {
  const verified = new Set()
  function run(label, ...args) {
    recordBuilderStage(signing, label)
    return execute(label, ...args)
  }
  return {
    async afterSign({ appOutDir, packager, arch }) {
      const app = path.join(appOutDir, packager.appInfo.productFilename + '.app')
      verifySignature(app, signing.identity, run)
      // ZIPs cannot be stapled. Notarize a temporary archive, then staple the
      // app itself before either final archive is built from it.
      const directory = fs.mkdtempSync(path.join(path.dirname(signing.keychain), 'submit-'))
      try {
        const zip = path.join(directory, 'app.zip')
        run('准备应用公证包', '/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip])
        notarize(app, zip, signing, run)
        verified.add(arch)
        recordBuilderStage(signing, '应用打包')
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    },
    async artifactBuildStarted({ arch }) {
      if (!verified.has(arch)) throw new BuildError('该架构的应用尚未通过 Developer ID 签名和公证核验')
    },
  }
}

module.exports = {
  BuildError, CHANNEL, PROFILE, SECRET_NAMES, assertChannel, assertHostedMac, requireSecrets, resolveDeveloperIdSigning,
  createRunner, createNotaryHooks, verifySignature, verifyTicket, notarize, recordBuilderStage, readBuilderStage,
}
