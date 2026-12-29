// This must also work after the launcher was killed. Do not depend on npm
// packages, a caller-provided cleanup path, or any of the signing secrets.
const fs = require('node:fs')
const path = require('node:path')
const { BuildError, assertChannel, assertHostedMac, createRunner } = require('./macos-notarize.cjs')

const TEMP_NAME = /^xm-notary-[a-zA-Z0-9]{6}$/
const KEYCHAIN = 'developer-id.keychain-db'
const WORK_MARKER = '.xm-notary'

function assertDirectory(directory) {
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(directory) !== directory
    || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) {
    throw new BuildError('Developer ID 临时目录不可信')
  }
}

function assertRunnerTemp(env, platform) {
  const root = env.RUNNER_TEMP
  if (platform !== 'darwin' || !path.isAbsolute(root || '') || path.resolve(root) !== root
    || path.parse(root).root === root || /[\0\r\n]/.test(root)) {
    throw new BuildError('Developer ID 需要 Mac 和 RUNNER_TEMP 临时目录')
  }
  assertDirectory(root)
  return root
}

function deleteNotaryKeychain(keychain, security) {
  assertDirectory(path.dirname(keychain))
  const stat = fs.lstatSync(keychain, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new BuildError('临时钥匙串路径不可信')
  security(['delete-keychain', keychain])
}

function removeNotaryDirectory(root, directory) {
  if (path.dirname(directory) !== root || !TEMP_NAME.test(path.basename(directory))) {
    throw new BuildError('拒绝清理范围外的临时目录')
  }
  assertDirectory(directory)
  fs.rmSync(directory, { recursive: true, force: true })
}

function cleanupNotary({ env = process.env, platform = process.platform, argv = [], spawn } = {}) {
  if (argv.length) throw new BuildError('清理命令不接受参数')
  assertChannel(env)
  assertHostedMac(env)
  const root = assertRunnerTemp(env, platform)
  const run = createRunner(env, spawn)
  function security(args) {
    return run('清理临时钥匙串', '/usr/bin/security', args, { timeout: 30_000 })
  }
  let failed = false
  function attempt(action) {
    try {
      action()
    } catch {
      failed = true
    }
  }
  const keychains = new Set()
  for (const name of fs.readdirSync(root)) {
    if (!TEMP_NAME.test(name)) continue
    attempt(() => {
      const directory = path.join(root, name)
      assertDirectory(directory)
      // A prefix alone does not give us ownership of someone else's files.
      const marker = fs.lstatSync(path.join(directory, WORK_MARKER), { throwIfNoEntry: false })
      if (!marker) return
      if (!marker.isFile() || marker.nlink !== 1 || marker.size !== 0) throw new BuildError('临时目录标记无效')
      keychains.add(path.join(directory, KEYCHAIN))
    })
  }
  if (keychains.size) {
    // The launcher only prepends this keychain. Subtract those exact paths
    // from the live user list, preserving every other entry and its order.
    // Never feed a list or a deletion target from a file back to security.
    attempt(() => {
      const current = security(['list-keychains', '-d', 'user']).split('\n')
        .map(line => line.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
      const original = current.filter(entry => !keychains.has(entry))
      if (!original.length || !original.every(entry => path.isAbsolute(entry) && !/[\0\r\n]/.test(entry))) {
        throw new BuildError('无法确认原钥匙串列表')
      }
      if (current.length !== original.length) security(['list-keychains', '-d', 'user', '-s', ...original])
    })
    for (const keychain of keychains) {
      attempt(() => deleteNotaryKeychain(keychain, security))
      attempt(() => removeNotaryDirectory(root, path.dirname(keychain)))
    }
  }
  if (failed) throw new BuildError('清理 Developer ID 临时钥匙串或文件失败')
}

if (require.main === module) {
  try {
    cleanupNotary({ argv: process.argv.slice(2) })
  } catch {
    console.error('清理 Developer ID 临时钥匙串或文件失败')
    process.exitCode = 1
  }
}

module.exports = { KEYCHAIN, WORK_MARKER, assertRunnerTemp, cleanupNotary, deleteNotaryKeychain, removeNotaryDirectory }
