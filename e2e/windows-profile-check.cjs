// The coordinator runs preflight from the checkout. Only this file, the PS
// entry point and the two pinned packages are needed in the new accounts.
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const dns = require('node:dns/promises')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')

const nodeName = 'node-win-x64'
const claudeName = '@anthropic-ai/claude-code-win32-x64'
const run = promisify(execFile)

async function verifyIsolation(hosts, contents, resolve) {
  const lines = new Set(contents.split(/\r?\n/).map(line => line.trim().replace(/\s+/g, ' ')))
  if (!hosts.length || hosts.some(host => !lines.has('127.0.0.1 ' + host) || !lines.has('::1 ' + host))) {
    throw new Error('未完成正式环境隔离，请先运行 ci-block-production-hosts.cjs')
  }
  for (const host of hosts) {
    const addresses = await resolve(host, { all: true })
    if (!addresses.length || addresses.some(({ address }) => address !== '127.0.0.1' && address !== '::1')) {
      throw new Error('正式环境隔离没有生效')
    }
  }
}

// The pack manifest comes from npm on the runner, before switching users.
// Do not publish arbitrary files, or silently substitute another CLI version.
async function verifyPackages(dir, records, versions) {
  if (!Array.isArray(records) || records.length !== 2) throw new Error('需要两份安装包')
  const packages = []
  for (const name of [nodeName, claudeName]) {
    const record = records.find(item => item.name === name)
    if (!record || record.version !== versions[name] || !/^\d+\.\d+\.\d+$/.test(record.version) ||
        typeof record.filename !== 'string' || !/^[\w.-]+\.tgz$/.test(record.filename) ||
        packages.some(pkg => pkg.filename.toLowerCase() === record.filename.toLowerCase())) {
      throw new Error('安装包名称或版本不对')
    }
    const { version, filename, integrity, size } = record
    const file = path.join(dir, filename)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || !size || size !== stat.size || size > 512 * 1024 * 1024) throw new Error('安装包大小不对')
    const hash = createHash('sha512')
    await pipeline(fs.createReadStream(file), hash)
    if ('sha512-' + hash.digest('base64') !== integrity) throw new Error('安装包 SHA-512 对不上')
    packages.push({ name, version, filename, integrity, size, file })
  }
  return packages
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''))
}

async function prepare(dir, stage) {
  const { collectProductionHosts } = require('../scripts/ci-block-production-hosts.cjs')
  const { cliVerifiedVersions } = require('../dist-electron/cli-verified-versions.js')
  const hosts = path.join(process.env.SystemRoot, 'System32', 'drivers', 'etc', 'hosts')
  await verifyIsolation(collectProductionHosts(), fs.readFileSync(hosts, 'utf8'), dns.lookup)
  const versions = { [nodeName]: process.versions.node, [claudeName]: cliVerifiedVersions.claude.recommended.version }
  const packages = await verifyPackages(dir, readManifest(dir), versions)
  for (const pkg of packages) fs.copyFileSync(pkg.file, path.join(stage, pkg.filename), fs.constants.COPYFILE_EXCL)
  const records = packages.map(({ file, ...record }) => record)
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({ versions, records }), { flag: 'wx' })
}

function childEnvironment(root) {
  // No runner proxy, tokens, npm settings or existing global tools.
  const env = { PATH: path.dirname(process.execPath), NO_PROXY: '127.0.0.1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
  for (const name of ['USERPROFILE', 'USERNAME', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'PATHEXT']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  if (process.platform === 'win32') {
    const system = path.join(env.SystemRoot, 'System32')
    env.PATH += path.delimiter + system
    env.ComSpec = path.join(system, 'cmd.exe')
  }
  for (const key of ['userconfig', 'globalconfig']) {
    const file = path.join(root, key)
    fs.writeFileSync(file, '', { flag: 'wx' })
    env['npm_config_' + key] = file
  }
  return env
}

// Real npm, a fresh prefix and an empty cache for each user. The registry
// exposes no upstream, no redirects and no dependencies or lifecycle scripts.
async function installTools(npm, root, packages) {
  fs.mkdirSync(root)
  const env = childEnvironment(root)
  const fetched = new Set()
  const server = http.createServer((req, res) => {
    const match = packages.find(pkg => req.url === '/' + pkg.filename)
    if (req.method === 'GET' && match) {
      fetched.add(match.name)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': match.size })
      pipeline(fs.createReadStream(match.file), res).catch(() => res.destroy())
      return
    }
    const pkg = packages.find(item => req.url.replace(/%2f/ig, '/') === '/' + item.name)
    if (req.method !== 'GET' || !pkg) return res.writeHead(404).end()
    const { name, version, integrity, filename } = pkg
    const dist = { tarball: origin + '/' + filename, integrity }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { name, version, dist } } }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  try {
    await run(process.execPath, [
      npm, 'install', '--prefix', root, '--cache', path.join(root, 'cache'), '--registry', origin,
      '--no-audit', '--no-fund', '--no-update-notifier', '--no-save', '--package-lock=false',
      '--ignore-scripts', '--fetch-retries=0', '--fetch-timeout=90000',
      ...packages.map(pkg => pkg.name + '@' + pkg.version),
    ], { cwd: root, env, windowsHide: true, timeout: 180000 })
    if (fetched.size !== 2) throw new Error('没有从本机取齐两份安装包')
  } finally {
    server.close()
    server.closeAllConnections()
  }
  return [path.join(root, 'node_modules', nodeName, 'bin', 'node.exe'), path.join(root, 'node_modules', claudeName, 'claude.exe')]
}

function checkVersion(name, version, text) {
  return name === nodeName ? text.trim() === 'v' + version : text.trim().split(/\s+/)[0] === version
}

function checkStartup(text) {
  let ui
  let loaded = false
  for (const line of text.split(/\r?\n/)) {
    let event
    try { event = JSON.parse(line) } catch { continue } // A write can still be in progress.
    if (event?.source === 'main' && event.event === 'ui.shell.selected') {
      ui = event.detail?.activeUi
      loaded = false
    }
    if (event?.source === 'renderer' && event.event === 'page.loaded') loaded = true
  }
  return ui === '1.0' && loaded
}

async function checkUser(log) {
  const deadline = Date.now() + 120000
  for (;;) {
    try {
      if (checkStartup(await fs.promises.readFile(log, 'utf8'))) break
    } catch (error) {
      if (!['ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
    }
    if (Date.now() >= deadline) throw new Error('本次启动没有读到 1.0 界面加载记录')
    await delay(500)
  }
  await delay(5000)
  const { versions, records } = readManifest(__dirname)
  const packages = await verifyPackages(__dirname, records, versions)
  const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const root = path.join(process.env.LOCALAPPDATA, 'XingMang Profile Tools')
  const files = await installTools(npm, root, packages)
  for (const [i, file] of files.entries()) {
    const { name, version } = packages[i]
    const { stdout } = await run(file, ['--version'], {
      cwd: root, windowsHide: true, timeout: 30000,
      env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    })
    if (!checkVersion(name, version, stdout)) throw new Error(name + ' 安装后版本不对')
  }
}

async function main([action, first, second]) {
  if (action === 'prepare') return prepare(first, second)
  if (action === 'check') return checkUser(first)
  if (action === 'version') {
    const { readPackagedVersion } = require('../scripts/installed-app-support.cjs')
    if (readPackagedVersion(first) !== second) throw new Error('装好的星芒版本不对')
    return
  }
  throw new Error('不认识的检查步骤')
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { checkStartup, checkVersion, installTools, verifyIsolation, verifyPackages }
