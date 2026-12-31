const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const http = require('node:http')
const zlib = require('node:zlib')
const { createHash, generateKeyPairSync } = require('node:crypto')
const YAML = require('yaml')
const { spawnSync } = require('node:child_process')
const { RollbackInputError, checkMacArchive, inspectBackup, macMode, manifestVersion, planPlatform, requirePlainVersion, verifyBackup } = require('./rollback-release.cjs')
const { SITE_SIGNATURE_FIELD, signManifestText, verifyManifestText } = require('./update-manifest-signature.cjs')
const { developerIdArtifactNames, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { SIGNATURE_FIELD } = require('./service-status-signature.cjs')
const { macosMinimumVersions } = require('./update-release-utils.cjs')

const root = path.resolve(__dirname, '..')

function writeManifest(version, name = 'latest.yml') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-'))
  const sha512 = createHash('sha512').update(version).digest('base64')
  const file = `XingMang-AI-Manager-${version}-Setup.exe`
  const text = YAML.stringify({ version, files: [{ url: file, sha512, size: 10 }], path: file, sha512, releaseDate: '2026-09-23T00:00:00.000Z' })
  const target = path.join(directory, name)
  fs.writeFileSync(target, text)
  return { target, file, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

test('reads the version of a manifest so it can be backed up under it', () => {
  const manifest = writeManifest('0.2.9')
  try {
    assert.equal(manifestVersion(manifest.target, 'latest.yml'), '0.2.9')
    // Linux 两个架构的清单也要能备份；不认识的名字照样拒绝。
    assert.equal(manifestVersion(manifest.target, 'latest-linux.yml'), '0.2.9')
    assert.equal(manifestVersion(manifest.target, 'latest-linux-arm64.yml'), '0.2.9')
    assert.throws(() => manifestVersion(manifest.target, 'latest-linux-ia32.yml'), RollbackInputError)
  } finally { manifest.cleanup() }
})

test('only accepts a backup of the requested, older version and lists the installers it needs', () => {
  const manifest = writeManifest('0.2.9')
  try {
    assert.deepEqual(inspectBackup(manifest.target, 'latest.yml', 'v0.2.9', '0.2.10'), [manifest.file])
    assert.throws(() => inspectBackup(manifest.target, 'latest.yml', '0.2.8', '0.2.10'), /不是要退回的 0\.2\.8/)
    assert.throws(() => inspectBackup(manifest.target, 'latest.yml', '0.2.9', '0.2.9'), /这不是回退/)
    assert.throws(() => inspectBackup(manifest.target, 'latest.yml', '0.2.9', '0.2.8'), /这不是回退/)
  } finally { manifest.cleanup() }
})

test('refuses version strings that could not safely become part of an object path', () => {
  for (const value of ['../0.2.9', '0.2.9/..', '0.2', '0.2.9-beta', '', 'latest']) {
    assert.throws(() => requirePlainVersion(value, '版本'), RollbackInputError)
  }
})

test('publishing backs up the live manifests before any of them is overwritten', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-release.yml'), 'utf8'))
  const step = workflow.jobs.publish.steps.find((entry) => /Publish the update manifests/.test(String(entry.name)))
  const script = String(step.run)
  const backup = script.indexOf('manifests/$live/$manifest')
  const ownCopy = script.indexOf('manifests/$PACKAGE_VERSION/$manifest')
  // 0.2.27 起两个站各传各的目录（$prefix），两个站的备份都做完才开始覆盖。
  const overwrite = script.indexOf('"s3://$R2_BUCKET/$prefix/$manifest"')
  assert.ok(backup > 0 && ownCopy > backup && overwrite > ownCopy, '备份必须排在覆盖根目录清单之前')
  assert.match(script, /\*\) echo "::error::读取\$\{label\}线上 \$manifest 失败/)
})

test('the rollback workflow checks everything first, withdraws the bad version, then restores', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const job = workflow.jobs.rollback
  assert.equal(job.environment, 'release')
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  const names = job.steps.map((step) => String(step.name ?? step.uses ?? step.run))
  const plan = names.findIndex((name) => /Check the backups/.test(name))
  const withdraw = names.findIndex((name) => /Withdraw the live version/.test(name))
  const restore = names.findIndex((name) => /Put the backup manifests back/.test(name))
  const verify = names.findIndex((name) => /Re-verify/.test(name))
  assert.ok(plan >= 0 && withdraw > plan && restore > withdraw && verify > restore)
  for (const step of job.steps) {
    assert.doesNotMatch(String(step.run ?? ''), /\$\{\{\s*(inputs|github\.event)\./, `${step.name} must read inputs through env`)
    if (step.name && !/Withdraw|Put the backup/.test(step.name)) assert.doesNotMatch(String(step.run ?? ''), /aws s3 cp/)
  }
})

test('the release environment supplies the expected Mac archive digests to the read-only plan per site', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const plan = workflow.jobs.rollback.steps.find((step) => step.id === 'plan')
  for (const input of ['xm_mac_sha256', 'api_mac_sha256', 'xm_developer_id_sha256', 'xm_live_developer_id_sha256']) {
    assert.equal(workflow.on.workflow_dispatch.inputs[input]?.type, 'string')
    assert.equal(workflow.on.workflow_dispatch.inputs[input].required, false)
    assert.equal(plan.env[input.toUpperCase()], '${{ inputs.' + input + ' }}')
  }
  assert.match(plan.run, /node scripts\/update-manifest-signature\.cjs verify --manifest "\$restore\/\$manifest" --site "\$site"/)
  assert.doesNotMatch(plan.run, /update-manifest-signature\.cjs sign\b/)
})

// #494：一个假的更新目录，只在本机回环地址上，不碰线上。
async function withFeed(files, run) {
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname.replace(/^\/xingmang-manager\//, ''))
    const body = files[name]
    if (body === undefined) {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${server.address().port}/xingmang-manager/`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function backupFixture() {
  const installer = Buffer.from('the 0.2.9 installer bytes')
  const name = 'XingMang-AI-Manager-0.2.9-Setup.exe'
  const sha512 = createHash('sha512').update(installer).digest('base64')
  const blockmap = zlib.gzipSync(JSON.stringify({
    version: '2',
    files: [{ name: 'file', offset: 0, sizes: [installer.length], checksums: ['AAAA'] }],
  }))
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-verify-'))
  const manifest = path.join(directory, 'latest.yml')
  fs.writeFileSync(manifest, YAML.stringify({
    version: '0.2.9',
    files: [{ url: name, sha512, size: installer.length }],
    path: name,
    sha512,
    releaseDate: '2026-09-23T00:00:00.000Z',
  }))
  return { installer, name, blockmap, manifest, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

test('a backup passes only when every installer it names downloads byte for byte', async () => {
  const fixture = backupFixture()
  try {
    const options = { file: fixture.manifest, name: 'latest.yml', expected: '0.2.9', live: '0.2.10', allowLocalHttp: true }
    await withFeed({ [fixture.name]: fixture.installer, [`${fixture.name}.blockmap`]: fixture.blockmap }, async (baseUrl) => {
      await verifyBackup({ ...options, baseUrl })
    })
    // 200 但内容被同名覆盖：长度一样，字节不一样。
    const tampered = Buffer.from(fixture.installer)
    tampered[0] ^= 0xff
    await withFeed({ [fixture.name]: tampered, [`${fixture.name}.blockmap`]: fixture.blockmap }, async (baseUrl) => {
      await assert.rejects(verifyBackup({ ...options, baseUrl }), /SHA-512 不匹配/)
    })
    await withFeed({ [fixture.name]: fixture.installer.subarray(1), [`${fixture.name}.blockmap`]: fixture.blockmap }, async (baseUrl) => {
      await assert.rejects(verifyBackup({ ...options, baseUrl }), (error) => error.code === 'REMOTE_ARTIFACT_SIZE_MISMATCH')
    })
    await withFeed({ [fixture.name]: fixture.installer }, async (baseUrl) => {
      await assert.rejects(verifyBackup({ ...options, baseUrl }), /blockmap/)
    })
    await withFeed({ [fixture.name]: fixture.installer, [`${fixture.name}.blockmap`]: fixture.blockmap }, async (baseUrl) => {
      await assert.rejects(verifyBackup({ ...options, expected: '0.2.8', baseUrl }), RollbackInputError)
    })
  } finally { fixture.cleanup() }
})

test('the rollback workflow fully verifies every backup before it writes anything', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const steps = workflow.jobs.rollback.steps
  const plan = steps.findIndex((step) => /Check the backups/.test(String(step.name)))
  const firstWrite = steps.findIndex((step) => /aws s3 cp/.test(String(step.run ?? '')))
  assert.ok(plan >= 0 && firstWrite > plan)
  const script = String(steps[plan].run)
  // 0.2.27 起两个站各取各的备份：恢复目录按站分开，核对的是这个站自己的更新目录。
  assert.match(script, /^\s*restore="\$RUNNER_TEMP\/restore\/\$site"$/m)
  assert.match(script, /node scripts\/rollback-release\.cjs verify --manifest "\$restore\/\$manifest"/)
  assert.match(script, /--base "\$base"/)
  assert.match(script, /^\s*xm\) base=\$PUBLIC_BASE; label=''; key='' ;;$/m)
  assert.match(script, /^\s*api\) base=\$API_PUBLIC_BASE; label='历史站'; key='api_' ;;$/m)
  // 只 HEAD 一下确认「在」正是 #494 那个缺口，别让它以别的写法回来。
  assert.doesNotMatch(script, /--head/)
  // 认签名的新客户端只装带签名的 Windows 包：恢复的 latest.yml 必须在写回之前验签，
  // 或对过 GitHub Release 后补签。
  const verifyAt = script.indexOf('rollback-release.cjs verify')
  const signAt = script.indexOf('update-manifest-signature.cjs rollback --manifest "$restore/$manifest"')
  assert.ok(verifyAt >= 0 && signAt > verifyAt)
  assert.match(script, /gh release download "v\$target"/)
  // 分站签名（0.2.27 起的客户端只认它）按这一站签、按这一站验：两次调用都带着当前这一站。
  assert.match(script, /--release-dir "\$RUNNER_TEMP\/release-assets" --site "\$site"$/m)
  assert.match(script, /update-manifest-signature\.cjs verify --manifest "\$restore\/\$manifest" --site "\$site" ;;$/m)
})

// #547：两个平台分开判断。
test('a platform already on the target version is skipped instead of blocking the other one', () => {
  // Windows 升到了坏的 0.2.11，Mac 还在 0.2.10，退回 0.2.10。
  assert.equal(planPlatform('0.2.11', '0.2.10'), 'rollback')
  assert.equal(planPlatform('0.2.10', 'v0.2.10'), 'skip')
  // 线上比目标还旧：不是回退，照样停下。
  assert.throws(() => planPlatform('0.2.9', '0.2.10'), /这不是回退/)
  assert.throws(() => planPlatform('0.2.10', '../0.2.9'), RollbackInputError)
})

// 星芒站那套在 xingmang-manager/，历史站那套在 xingmang-manager-api/（0.2.27 起，yoyo 2026-12-03 选「两包」）。
// 缺省只退星芒站，跟加站以前的用例一样；history* 是历史站那边的线上清单和备份，它的备份缺省带签名。
// Windows/Linux 的 signedBackups 为 true 时带两签，'legacy' 时只有老格式签名。Mac 只允许预签原件。
// Windows 也能用本机的 Git Bash 跑真实预检和撤回步骤，其他依赖 /bin/bash 的用例照旧只在 POSIX 跑。
const planBash = process.platform === 'win32' ? process.env.XINGMANG_TEST_GIT_BASH : '/bin/bash'
const planOnly = { skip: planBash ? false : '预检需 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH' }

function runPlanStep({
  live = {}, backups = {}, releaseAssets, signedBackups = false, sites = 'xm',
  historyLive = {}, historyBackups = {}, historySignedBackups = true, target = '0.2.10',
  macSha256 = {}, editMacBackup = (text) => text, developerId, freeBackupIdentity, scope = '', badVersion = '',
  liveMacIsBackup = false, editLiveMac = (text) => text,
}) {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const step = workflow.jobs.rollback.steps.find((entry) => /Check the backups/.test(String(entry.name)))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-plan-'))
  const bin = path.join(workspace, 'bin')
  const scripts = path.join(workspace, 'scripts')
  const served = path.join(workspace, 'served')
  const feed = path.join(served, 'xingmang-manager')
  const historyFeed = path.join(served, 'xingmang-manager-api')
  const electron = path.join(workspace, 'electron')
  const assets = path.join(workspace, 'assets')
  for (const directory of [bin, scripts, feed, historyFeed, electron, assets]) fs.mkdirSync(directory, { recursive: true })
  // 真脚本照原样用，只把公钥来源换成本次的临时公钥，私钥经 secret 同名的环境变量交给它。
  for (const name of ['rollback-release.cjs', 'update-manifest-signature.cjs', 'update-release-utils.cjs', 'macos-artifact-names.cjs', 'linux-artifact-names.cjs', 'merge-macos-free-artifacts.cjs']) {
    fs.copyFileSync(path.join(root, 'scripts', name), path.join(scripts, name))
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pinned = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  fs.writeFileSync(path.join(electron, 'update-package-signature.ts'), `// update-signing-keys:begin\nexport const keys = [\n  '${pinned}',\n]\n// update-signing-keys:end\n`)
  // GitHub Release 上的安装包：缺省就是每个 Windows / Linux 备份引用的那个安装包本身。
  const published = releaseAssets ?? Object.fromEntries(Object.entries(backups)
    .filter(([name]) => name !== 'latest-mac.yml')
    .map(([name, version]) => [FIXTURE_INSTALLERS[name](version), version]))
  for (const [name, content] of Object.entries(published)) fs.writeFileSync(path.join(assets, name), content)
  const gh = path.join(bin, 'gh')
  const ghLog = path.join(workspace, 'gh.log')
  fs.writeFileSync(gh, `#!/bin/bash
printf '%s\\n' "$*" >> gh.log
dir=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--dir' ]; then dir=$2; shift; fi
  shift
done
mkdir -p "$dir"
cp assets/* "$dir"/ 2> /dev/null || exit 1
`)
  fs.chmodSync(gh, 0o755)
  // 只替换下载，不替换 verify。两站各自的 ZIP 字节及每一份 blockmap 都要经过发布脚本的原校验。
  fs.writeFileSync(path.join(workspace, 'fake-fetch.cjs'), `const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'verify' && args.includes('--name')) console.log('VERIFY ' + args[args.indexOf('--name') + 1] + ' ' + args[args.indexOf('--base') + 1])
global.fetch = async (url) => {
  const request = new URL(url)
  if (request.origin !== 'https://updates.example.test') throw new Error('unexpected host')
  const file = 'served' + request.pathname
  const response = fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response(null, { status: 404 })
  return Object.defineProperty(response, 'url', { value: request.href })
}
`)
  const macArchives = {}
  for (const [directory, liveSet, backupSet, signed, site] of [[feed, live, backups, signedBackups, 'xm'], [historyFeed, historyLive, historyBackups, historySignedBackups, 'api']]) {
    for (const [name, version] of Object.entries(liveSet)) {
      const text = manifestFixture(version, name, site)
      // 保留旧版线上清单尚未签名的场景，只给新增的双线路预检提供已签名的当前版。
      const paired = site === 'xm' && name === 'latest-mac.yml' && (liveMacIsBackup || !version.startsWith('0.'))
      const stored = paired ? editLiveMac(signManifestText(text, privateKey, [pinned], { name, site })) : text
      fs.writeFileSync(path.join(directory, name), stored)
    }
    for (const [name, version] of Object.entries(backupSet)) {
      fs.mkdirSync(path.join(directory, 'manifests', version), { recursive: true })
      const text = manifestFixture(version, name, site, directory, name === 'latest-mac.yml' && site === 'xm' ? freeBackupIdentity : undefined)
      let stored = signed || name === 'latest-mac.yml' ? signManifestText(text, privateKey, [pinned], { name, site }) : text
      if (name === 'latest-mac.yml') {
        // 先冻结可信记录，再模拟下载时的字节变化。
        macArchives[site] = stored
        stored = editMacBackup(stored, site, directory)
      } else if (signed === 'legacy') stored = withoutSiteSignature(stored)
      fs.writeFileSync(path.join(directory, 'manifests', version, name), stored)
    }
  }
  if (developerId) {
    const name = 'latest-mac.yml'
    const directory = path.join(feed, 'developer-id')
    fs.mkdirSync(directory)
    for (const [key, version, identity, edit] of [
      ['liveDeveloper', developerId.live, developerId.liveIdentity, developerId.editLive],
      ['developer', developerId.backup, developerId.identity, developerId.editBackup],
    ]) {
      if (!version) continue
      const text = manifestFixture(version, name, 'xm', directory, identity === undefined ? 'A'.repeat(40) : identity)
      const stored = signManifestText(text, privateKey, [pinned], { name, site: 'xm' })
      macArchives[key] = stored
      const archive = key === 'developer' ? path.join(directory, 'manifests', version) : directory
      fs.mkdirSync(archive, { recursive: true })
      fs.writeFileSync(path.join(archive, name), edit ? edit(stored, directory) : stored)
    }
  }
  const digest = (site) => macSha256[site] ?? (macArchives[site] ? createHash('sha256').update(macArchives[site]).digest('hex') : '')
  // 最后一个参数是地址，去掉主机后在 served 里按目录找，没有就是 404；每个地址记一笔。
  const curl = path.join(bin, 'curl')
  const curlLog = path.join(workspace, 'curl.log')
  fs.writeFileSync(curl, `#!/bin/bash
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
printf '%s\\n' "$1" >> curl.log
file=served/\${1#https://updates.example.test/}
if [ -f "$file" ]; then cp "$file" "$output"; printf 200; else printf 404; fi
`)
  fs.chmodSync(curl, 0o755)
  // Git Bash 启动时可能把自己的 curl 放到 PATH 最前面。显式绑定本地替身，不向外发请求。
  const offlinePlan = `curl() { /bin/bash ./bin/curl "$@"; }
gh() { /bin/bash ./bin/gh "$@"; }
node() { "$TEST_NODE" "$@"; }
${step.run}`
  const result = spawnSync(planBash, ['-c', offlinePlan], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: process.platform === 'win32' ? path.resolve(path.dirname(planBash), '../usr/bin') : '/usr/bin:/bin',
      TEST_NODE: process.execPath.replaceAll('\\', '/'),
      NODE_PATH: path.join(root, 'node_modules'),
      NODE_OPTIONS: '--require=./fake-fetch.cjs',
      HOME: workspace,
      RUNNER_TEMP: '.',
      GITHUB_OUTPUT: 'output',
      SITES: sites,
      PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
      API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
      TO_VERSION: target,
      ROLLBACK_SCOPE: scope || resolveScope(sites, sites === 'api' ? 'windows,mac' : 'windows,mac,linux').join(' '),
      BAD_VERSION: badVersion || (target === '0.2.28' ? '1.0.0' : '0.2.11'),
      XM_MAC_SHA256: digest('xm'),
      API_MAC_SHA256: digest('api'),
      XM_DEVELOPER_ID_SHA256: digest('developer'),
      XM_LIVE_DEVELOPER_ID_SHA256: digest('liveDeveloper'),
      GITHUB_REPOSITORY: 'xufei5620/xingmang-ai-manager',
      XINGMANG_UPDATE_SIGNING_KEY: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
  })
  const outputs = fs.existsSync(path.join(workspace, 'output')) ? fs.readFileSync(path.join(workspace, 'output'), 'utf8') : ''
  const restoredFiles = {}
  const historyRestoredFiles = {}
  for (const name of [...Object.keys(FIXTURE_INSTALLERS), 'developer-id/latest-mac.yml']) {
    for (const [site, files] of [['xm', restoredFiles], ['api', historyRestoredFiles]]) {
      const restoredPath = path.join(workspace, 'restore', site, name)
      if (fs.existsSync(restoredPath)) files[name] = fs.readFileSync(restoredPath, 'utf8')
    }
  }
  const requests = fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8') : ''
  const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, log: result.stdout + result.stderr, outputs, restored: restoredFiles['latest.yml'] ?? null, restoredFiles, historyRestoredFiles, requests, ghCalls, pinned, macArchives }
}

// 0.2.18～0.2.26 发布时签出来的样子：只有老格式签名。
function withoutSiteSignature(text) {
  const document = YAML.parseDocument(text)
  for (const item of document.get('files').items) item.delete(SITE_SIGNATURE_FIELD)
  return document.toString()
}

const FIXTURE_INSTALLERS = {
  'latest.yml': (version) => `XingMang-AI-Manager-${version}-Setup.exe`,
  'latest-mac.yml': (version) => releaseArtifactNames(version, 'arm64').zip,
  'latest-linux.yml': (version) => `xingmang-ai-manager_${version}_amd64.deb`,
  'latest-linux-arm64.yml': (version) => `xingmang-ai-manager_${version}_arm64.deb`,
}

function manifestFixture(version, name, site, directory, identity) {
  const mac = name === 'latest-mac.yml'
  const macNames = identity ? developerIdArtifactNames : releaseArtifactNames
  const urls = mac ? ['arm64', 'x64'].map((arch) => macNames(version, arch).zip) : [FIXTURE_INSTALLERS[name](version)]
  const files = urls.map((url) => {
    const bytes = Buffer.from(mac ? `${site} ${url}` : version)
    if (directory) {
      fs.writeFileSync(path.join(directory, url), bytes)
      if (!url.endsWith('.deb')) fs.writeFileSync(path.join(directory, url + '.blockmap'), zlib.gzipSync(JSON.stringify({
        version: '2', files: [{ name: 'file', offset: 0, sizes: [bytes.length], checksums: ['AAAA'] }],
      })))
    }
    return { url, sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length }
  })
  return YAML.stringify({
    version, ...(mac ? { minimumSystemVersion: macosMinimumVersions(version).darwin } : {}),
    ...(identity ? { xingmangDeveloperIdSha1: identity } : {}), files,
    path: files[0].url, sha512: files[0].sha512, releaseDate: '2026-09-23T00:00:00.000Z',
  })
}

const posixOnly = { skip: process.platform === 'win32' ? '工作流步骤是 bash，只在 POSIX 上跑' : false }

const classicMacPlan = {
  target: '0.2.28',
  sites: 'xm api',
  live: { 'latest-mac.yml': '1.0.0' },
  backups: { 'latest-mac.yml': '0.2.28' },
  historyLive: { 'latest-mac.yml': '1.0.0' },
  historyBackups: { 'latest-mac.yml': '0.2.28' },
  developerId: { live: '1.0.0', backup: '0.2.28' },
}

test('limits a selected rollback to the matching platform before reading any other manifest', planOnly, () => {
  const run = runPlanStep({
    scope: 'xm/windows', badVersion: '0.2.27', target: '0.2.26',
    live: { 'latest.yml': '0.2.27', 'latest-mac.yml': '0.2.27', 'latest-linux.yml': '0.2.25' },
    backups: { 'latest.yml': '0.2.26', 'latest-mac.yml': '0.2.26' }, signedBackups: true,
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.outputs, /^withdrawn=0\.2\.27@windows $/m)
  assert.doesNotMatch(run.requests, /latest-(mac|linux)/)
})

test('pairs xm Mac feeds from 1.0 only and compares the two independently recorded Developer ID identities', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-mac-identity-'))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const write = (name, version, identity) => {
    const file = path.join(workspace, name)
    const text = manifestFixture(version, 'latest-mac.yml', 'xm', undefined, identity)
    fs.writeFileSync(file, text)
    return [file, createHash('sha256').update(text).digest('hex').toUpperCase()]
  }
  const identity = '1234567890ABCDEF1234567890ABCDEF12345678'
  const [old] = write('old', '0.2.28')
  const [free] = write('free', '1.0.0')
  const live = write('current', '1.0.0', identity)
  const target = write('target', '0.2.28', identity)
  assert.equal(macMode(old, ''), 'single')
  assert.equal(macMode(free, live[0]), 'paired')
  assert.equal(macMode(free, live[0], '0.2.28'), 'paired')
  // 上一次只退成了一条。
  assert.equal(macMode(old, live[0], '0.2.28'), 'finish-developer-id')
  assert.equal(macMode(free, target[0], '0.2.28'), 'finish-free')
  for (const [left, right] of [[old, live[0]], [free, target[0]]]) assert.throws(() => macMode(left, right, '0.2.27'), RollbackInputError)
  assert.throws(() => macMode(write('newer', '1.0.1')[0], live[0], '0.2.28'), RollbackInputError)
  const [candidate] = write('candidate', '1.0.0-rc.1')
  assert.throws(() => macMode(candidate, '', '0.2.28'), RollbackInputError, 'a prerelease is on both feeds too')
  assert.throws(() => macMode(free, ''), RollbackInputError)
  assert.throws(() => macMode('', live[0]), RollbackInputError)
  assert.throws(() => macMode(old, live[0]), RollbackInputError)
  assert.throws(() => macMode(live[0], free), RollbackInputError)
  checkMacArchive(...target, ...live)
  assert.throws(() => checkMacArchive(...target), /自签/)
  assert.throws(() => checkMacArchive(...target, ...write('renewed', '1.0.0', 'B'.repeat(40))), /证书/)
  const malformed = write('malformed', '0.2.28', identity.toLowerCase())
  assert.throws(() => checkMacArchive(...malformed, ...malformed), /指纹/)
  fs.appendFileSync(live[0], '\n')
  assert.throws(() => checkMacArchive(...target, ...live), /SHA-256/)
})

test('only verifies pre-signed Windows 0.2.28 archives at both sites alongside their Mac archives', planOnly, () => {
  const live = { 'latest.yml': '1.0.0', ...classicMacPlan.live }
  const backups = { 'latest.yml': '0.2.28', ...classicMacPlan.backups }
  const run = runPlanStep({
    ...classicMacPlan, live, backups, signedBackups: true, historyLive: live, historyBackups: backups,
  })
  assert.equal(run.status, 0, run.log)
  assert.deepEqual(run.ghCalls, [])
  assert.match(run.outputs, /^platforms= latest\.yml latest-mac\.yml developer-id\/latest-mac\.yml$/m)
  assert.match(run.outputs, /^api_platforms= latest\.yml latest-mac\.yml$/m)
  for (const [site, restored] of [['xm', run.restoredFiles], ['api', run.historyRestoredFiles]]) {
    assert.ok(run.log.includes(`restore/${site}/latest.yml：1 个文件签名校验通过`), run.log)
    assert.equal(verifyManifestText(restored['latest.yml'], [run.pinned], { site }), 1)
    assert.equal(restored['latest-mac.yml'], run.macArchives[site])
  }
})

test('stops before any write when a Windows 0.2.28 backup or either signature is missing, even with matching GitHub assets', planOnly, () => {
  const live = { 'latest.yml': '1.0.0' }
  const backups = { 'latest.yml': '0.2.28' }
  for (const [options, reason] of [
    [{ signedBackups: false }, /没有发布者签名/],
    [{ signedBackups: 'legacy' }, /没有分站签名/],
    [{ historySignedBackups: false }, /没有发布者签名/],
    [{ backups: {} }, /::error::没有 0\.2\.28 的 latest\.yml 备份/],
    [{ historyBackups: {} }, /::error::历史站没有 0\.2\.28 的 latest\.yml 备份/],
  ]) {
    const run = runPlanStep({
      target: '0.2.28', sites: 'xm api', live, backups, signedBackups: true,
      historyLive: live, historyBackups: backups, ...options,
    })
    assert.notEqual(run.status, 0)
    assert.match(run.log, reason)
    assert.deepEqual(run.ghCalls, [])
    assert.equal(run.outputs, '')
  }
})

test('restores both classic Mac archives byte for byte after verifying both ZIPs and both signatures per site', planOnly, () => {
  const run = runPlanStep(classicMacPlan)
  assert.equal(run.status, 0, run.log)
  assert.deepEqual(run.ghCalls, [])
  assert.match(run.outputs, /^platforms= latest-mac\.yml developer-id\/latest-mac\.yml$/m)
  assert.match(run.outputs, /^api_platforms= latest-mac\.yml$/m)
  assert.match(run.outputs, /^withdrawn=1\.0\.0@mac $/m)
  assert.equal(run.restoredFiles['developer-id/latest-mac.yml'], run.macArchives.developer)
  assert.equal(verifyManifestText(run.macArchives.developer, [run.pinned], { name: 'latest-mac.yml', site: 'xm' }), 2)
  assert.match(run.requests, /xingmang-manager\/developer-id\/manifests\/0\.2\.28\/latest-mac\.yml/)
  assert.doesNotMatch(run.requests, /xingmang-manager-api\/developer-id/)
  assert.match(run.log, /VERIFY latest-mac\.yml https:\/\/updates\.example\.test\/xingmang-manager\/developer-id/)
  assert.match(run.log, /restore\/xm\/developer-id\/latest-mac\.yml：2 个文件签名校验通过/)
  assert.notEqual(run.macArchives.xm, run.macArchives.api)
  for (const [site, restored] of [['xm', run.restoredFiles], ['api', run.historyRestoredFiles]]) {
    const name = 'latest-mac.yml'
    assert.equal(restored[name], run.macArchives[site])
    assert.equal(verifyManifestText(restored[name], [run.pinned], { name, site }), 2)
    assert.ok(run.log.includes(`restore/${site}/${name}：2 个文件签名校验通过`), run.log)
  }
})

test('blocks the entire rollback if xm 1.0 has no live Developer ID feed', planOnly, () => {
  const run = runPlanStep({ ...classicMacPlan, developerId: null })
  assert.notEqual(run.status, 0, run.log)
  assert.match(run.log, /::error::.*Developer ID/)
  assert.equal(run.outputs, '')
})

test('rejects incomplete or divergent xm Mac pairs before withdrawal, including a missing target outside 0.2.28', planOnly, () => {
  const current = '1.0.2'
  const target = '1.0.1'
  const pair = {
    target, badVersion: current, live: { 'latest-mac.yml': current }, backups: { 'latest-mac.yml': target },
    developerId: { live: current, backup: target },
  }
  const ready = runPlanStep(pair)
  assert.equal(ready.status, 0, ready.log)
  assert.match(ready.outputs, /^platforms= latest-mac\.yml developer-id\/latest-mac\.yml$/m)
  assert.match(ready.outputs, /^withdrawn=1\.0\.2@mac $/m)
  for (const [options, reason] of [
    [{ live: {} }, /::error::.*Developer ID/],
    [{ backups: {} }, /::error::.*latest-mac\.yml 备份/],
    [{ developerId: { live: current } }, /::error::.*Developer ID.*备份/],
    [{ developerId: { live: '1.0.0', backup: target } }, /::error::.*Developer ID.*版本/],
    [{ developerId: { ...pair.developerId, identity: 'B'.repeat(40) } }, /::error::.*Developer ID.*证书/],
    [{ developerId: { ...pair.developerId, identity: null } }, /::error::.*Developer ID/],
    [{ developerId: { ...pair.developerId, liveIdentity: null } }, /::error::.*Developer ID/],
    [{ freeBackupIdentity: 'A'.repeat(40) }, /::error::.*自签.*Developer ID/],
  ]) {
    const run = runPlanStep({ ...pair, ...options })
    assert.notEqual(run.status, 0, run.log)
    assert.match(run.log, reason)
    assert.equal(run.outputs, '')
    assert.deepEqual(run.ghCalls, [])
  }
})

test('finishes an xm Mac rollback that stopped after one line, once the finished line is proven to be the target original', planOnly, () => {
  for (const [current, target] of [['1.0.1', '1.0.0'], ['1.0.0', '0.2.28']]) {
    const base = { target, badVersion: current, backups: { 'latest-mac.yml': target } }
    const states = [
      ['自签那条已退成', { live: { 'latest-mac.yml': target }, developerId: { live: current, backup: target } }],
      ['正式那条已退成', { live: { 'latest-mac.yml': current }, developerId: { live: target, backup: target } }],
    ]
    for (const [label, state] of states) {
      const run = runPlanStep({ ...base, ...state, liveMacIsBackup: true })
      assert.equal(run.status, 0, `${label} ${run.log}`)
      assert.match(run.log, /上一次只退成了一条/)
      assert.match(run.outputs, /^platforms= latest-mac\.yml developer-id\/latest-mac\.yml$/m)
      assert.ok(run.outputs.includes(`withdrawn=${current}@mac \n`), run.outputs)
      assert.equal(run.restoredFiles['latest-mac.yml'], run.macArchives.xm)
      assert.equal(run.restoredFiles['developer-id/latest-mac.yml'], run.macArchives.developer)
    }
    // 版本号对得上、内容不是目标版原件的，照旧什么也不改。
    const altered = (text) => text.replace('2026-09-23T00:00:00.000Z', '2026-09-24T00:00:00.000Z')
    for (const [options, reason] of [
      [{ ...states[0][1], liveMacIsBackup: true, editLiveMac: altered }, /::error::.*自签线路上的.*来源不明/],
      [{ ...states[1][1], liveMacIsBackup: true, developerId: { live: target, backup: target, editLive: altered } }, /SHA-256/],
      [{ ...states[0][1], liveMacIsBackup: true, developerId: { live: current, backup: target, identity: 'B'.repeat(40) } }, /::error::.*Developer ID.*证书/],
      [{ ...states[0][1], liveMacIsBackup: true, macSha256: { liveDeveloper: '' } }, /SHA-256/],
    ]) {
      const run = runPlanStep({ ...base, ...options })
      assert.notEqual(run.status, 0, run.log)
      assert.match(run.log, reason)
      assert.equal(run.outputs, '')
    }
  }
})

test('checks both published Developer ID digests, both signatures and both ZIPs without repairing the archive', planOnly, () => {
  const current = classicMacPlan.developerId
  for (const [options, reason] of [
    [{ macSha256: { developer: '' } }, /SHA-256/],
    [{ macSha256: { liveDeveloper: '' } }, /SHA-256/],
    [{ developerId: { ...current, editBackup: (text) => text + '\n' } }, /SHA-256/],
    [{ developerId: { ...current, liveIdentity: 'B'.repeat(40), editLive: (text) => text.replace('B'.repeat(40), 'A'.repeat(40)) } }, /SHA-256/],
    [{ developerId: { ...current, editBackup: withoutSiteSignature } }, /没有分站签名/],
    [{ developerId: { ...current, editLive: withoutSiteSignature } }, /没有分站签名/],
    [{ developerId: { ...current, editBackup(text, directory) {
      const zip = path.join(directory, YAML.parse(text).files[1].url)
      const contents = fs.readFileSync(zip)
      contents[0] ^= 0xff
      fs.writeFileSync(zip, contents)
      return text
    } } }, /Developer-ID-Intel-x64\.zip 远端 SHA-512 不匹配/],
    [{ developerId: { ...current, editBackup(text, directory) {
      fs.unlinkSync(path.join(directory, YAML.parse(text).files[0].url + '.blockmap'))
      return text
    } } }, /Developer-ID-Apple-Silicon-arm64\.zip\.blockmap 返回 HTTP 404/],
  ]) {
    const run = runPlanStep({ ...classicMacPlan, ...options })
    assert.notEqual(run.status, 0, run.log)
    assert.match(run.log, reason)
    assert.equal(run.outputs, '')
    assert.deepEqual(run.ghCalls, [])
  }
})

test('requires the trusted digest only for a Mac that needs restoring and never accepts changed YAML bytes', planOnly, () => {
  const skipped = runPlanStep({
    ...classicMacPlan, historyLive: { 'latest-mac.yml': '0.2.28' }, historyBackups: {}, macSha256: { api: '' },
  })
  assert.equal(skipped.status, 0, skipped.log)
  assert.match(skipped.outputs, /^api_platforms=$/m)
  assert.doesNotMatch(skipped.requests, /xingmang-manager-api\/manifests/)

  for (const options of [
    { macSha256: { xm: '' } },
    { macSha256: { api: '0'.repeat(64) } },
    { editMacBackup: (text, site) => site === 'api' ? text + '\n' : text },
  ]) {
    const run = runPlanStep({ ...classicMacPlan, ...options })
    assert.notEqual(run.status, 0)
    assert.match(run.log, /::error::.*SHA-256/)
    assert.equal(run.outputs, '')
    assert.deepEqual(run.ghCalls, [])
  }
})

test('stops the entire classic rollback when the second site has no Mac backup', planOnly, () => {
  const run = runPlanStep({ ...classicMacPlan, historyBackups: {} })
  assert.notEqual(run.status, 0)
  assert.match(run.log, /::error::历史站没有 0\.2\.28 的 latest-mac\.yml 备份/)
  assert.equal(run.outputs, '')
})

test('never repairs a missing or wrong-site signature or accepts a different classic Darwin floor', planOnly, () => {
  let xmArchive
  for (const [editMacBackup, reason] of [
    [(text) => {
      const document = YAML.parse(text)
      delete document.files[1].xingmangSignature
      return YAML.stringify(document)
    }, /没有发布者签名/],
    [(text) => withoutSiteSignature(text), /没有分站签名/],
    [(text) => text.replace('minimumSystemVersion: 22.0.0', 'minimumSystemVersion: 22.5.0'), /minimumSystemVersion/],
    [(text, site) => {
      if (site === 'xm') xmArchive = text
      return xmArchive
    }, /签的是星芒站那套包/],
  ]) {
    const run = runPlanStep({ ...classicMacPlan, editMacBackup })
    assert.notEqual(run.status, 0)
    assert.match(run.log, reason)
    assert.deepEqual(run.ghCalls, [])
    assert.equal(run.outputs, '')
  }
})

test('rejects a changed Intel ZIP or a missing Intel blockmap even if both site signatures and digests match', planOnly, () => {
  const intel = releaseArtifactNames('0.2.28', 'x64')
  for (const [damage, reason] of [
    [(directory) => {
      const file = path.join(directory, intel.zip)
      const bytes = fs.readFileSync(file)
      bytes[0] ^= 0xff
      fs.writeFileSync(file, bytes)
    }, /Intel-x64\.zip 远端 SHA-512 不匹配/],
    [(directory) => fs.unlinkSync(path.join(directory, intel.blockmap)), /Intel-x64\.zip\.blockmap 返回 HTTP 404/],
  ]) {
    const run = runPlanStep({
      ...classicMacPlan,
      editMacBackup(text, site, directory) {
        if (site === 'api') damage(directory)
        return text
      },
    })
    assert.notEqual(run.status, 0)
    assert.match(run.log, reason)
    assert.equal(run.outputs, '')
  }
})

test('the rollback plan skips a platform already on the target and still rolls back the other', planOnly, () => {
  const run = runPlanStep({
    live: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.log, /latest\.yml：线上已经是 0\.2\.10，这个平台不用退回/)
  assert.match(run.log, /VERIFY latest-mac\.yml/)
  assert.match(run.log, /latest-mac\.yml：2 个文件签名校验通过/)
  assert.doesNotMatch(run.log, /VERIFY latest\.yml/)
  assert.match(run.outputs, /^platforms= latest-mac\.yml$/m)
  // 只撤回真正退回的那一边的线上版本。
  assert.match(run.outputs, /^withdrawn=0\.2\.11@mac $/m)
})

test('the rollback plan stops when no platform needs rolling back or one is older than the target', planOnly, () => {
  const nothing = runPlanStep({
    live: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.notEqual(nothing.status, 0)
  assert.match(nothing.log, /::error::没有哪个平台需要退回到 0\.2\.10/)
  const older = runPlanStep({
    live: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.9' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.notEqual(older.status, 0)
  assert.match(older.log, /这不是回退/)
  assert.equal(older.outputs, '')
})

test('the rollback plan rolls Linux back with the others and leaves it alone when it never shipped', planOnly, () => {
  const all = runPlanStep({
    live: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.11', 'latest-linux.yml': '0.2.11', 'latest-linux-arm64.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10', 'latest-linux.yml': '0.2.10', 'latest-linux-arm64.yml': '0.2.10' },
  })
  assert.equal(all.status, 0, all.log)
  assert.match(all.log, /VERIFY latest-linux\.yml/)
  assert.match(all.log, /VERIFY latest-linux-arm64\.yml/)
  assert.match(all.outputs, /^platforms= latest\.yml latest-mac\.yml latest-linux\.yml latest-linux-arm64\.yml$/m)
  assert.match(all.outputs, /^withdrawn=0\.2\.11@linux-arm64 0\.2\.11@linux-x64 0\.2\.11@mac 0\.2\.11@windows $/m)

  // Linux 开关没打开过：线上没有 Linux 清单，跳过它，不挡 Windows / macOS 的回退。
  const never = runPlanStep({
    live: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.equal(never.status, 0, never.log)
  assert.match(never.log, /线上没有 latest-linux\.yml，跳过这个平台/)
  assert.match(never.outputs, /^platforms= latest\.yml latest-mac\.yml$/m)

  // Linux 第一次发的就是坏版本，没有更早的 Linux 备份可退：Linux 保持不动并报警告，
  // 别的平台照样退回。
  const firstLinux = runPlanStep({
    live: { 'latest.yml': '0.2.11', 'latest-linux.yml': '0.2.11', 'latest-linux-arm64.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
  })
  assert.equal(firstLinux.status, 0, firstLinux.log)
  assert.match(firstLinux.log, /::warning::没有 0\.2\.10 的 latest-linux\.yml 备份/)
  assert.match(firstLinux.outputs, /^platforms= latest\.yml$/m)
})

function runReverifyStep(platforms, { sites = 'xm', historyPlatforms = '', changeDeveloperReadback = false } = {}) {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const job = workflow.jobs.rollback
  const put = job.steps.find((entry) => /Put the backup manifests/.test(String(entry.name)))
  const step = job.steps.find((entry) => /Re-verify/.test(String(entry.name)))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-reverify-'))
  const log = path.join(workspace, 'npm.log')
  for (const [site, names] of [['xm', platforms], ['api', historyPlatforms]]) {
    for (const name of names.split(' ').filter(Boolean)) {
      const file = path.join(workspace, 'restore', site, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, site + '/' + name)
    }
  }
  // Run the actual upload and readback scripts against a private local directory.
  const offline = `aws() {
  local file="bucket/\${4#s3://bucket/}"
  mkdir -p "$(dirname "$file")"
  cp "$3" "$file"
}
npm() { printf '%s\\n' "$*" >> npm.log; }
curl() {
  local output=''
  while [ "$#" -gt 1 ]; do
    if [ "$1" = '--output' ]; then output=$2; shift; fi
    shift
  done
  cp "bucket/\${1#https://updates.example.test/}" "$output" || return 1
  if [[ "$CHANGE" = yes && "$1" = *developer-id/* ]]; then printf '\\n' >> "$output"; fi
  printf 200
}
${put.run}
${step.run}`
  const result = spawnSync(planBash, ['-c', offline], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: process.platform === 'win32' ? path.resolve(path.dirname(planBash), '../usr/bin') : '/usr/bin:/bin',
      HOME: workspace, RUNNER_TEMP: '.', SITES: sites, PLATFORMS: platforms, API_PLATFORMS: historyPlatforms,
      ...job.env, R2_ACCOUNT_ID: 'account', R2_BUCKET: 'bucket', CHANGE: changeDeveloperReadback ? 'yes' : 'no',
      PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
      API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
    },
  })
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  fs.rmSync(workspace, { recursive: true, force: true })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return calls
}

test('after a rollback each restored platform is re-verified, and Linux is never mistaken for Windows', planOnly, () => {
  const verify = (platform, site = 'xm') => `run update:verify-feed -- --platform=${platform} --site=${site}`
  assert.deepEqual(runReverifyStep(' latest.yml latest-mac.yml latest-linux.yml latest-linux-arm64.yml'), [verify('windows'), verify('macos'), verify('linux')])
  // 「latest-linux.yml」里没有「latest.yml」这个子串，只退回 Linux 时不该去复核 Windows。
  assert.deepEqual(runReverifyStep(' latest-linux.yml latest-linux-arm64.yml'), [verify('linux')])
  assert.deepEqual(runReverifyStep(' latest-linux.yml'), [verify('linux-x64')])
  assert.deepEqual(runReverifyStep(' latest-linux-arm64.yml'), [verify('linux-arm64')])
  assert.deepEqual(runReverifyStep(' latest-mac.yml'), [verify('macos')])
  // 两个站各复核各的：历史站只退了 Windows，就只复核历史站的 Windows。
  assert.deepEqual(runReverifyStep(' latest.yml latest-mac.yml', { sites: 'xm api', historyPlatforms: ' latest.yml' }), [verify('windows'), verify('macos'), verify('windows', 'api')])
  assert.deepEqual(runReverifyStep('', { sites: 'xm api', historyPlatforms: ' latest-mac.yml' }), [verify('macos', 'api')])
  const paired = ' latest-mac.yml developer-id/latest-mac.yml'
  assert.deepEqual(runReverifyStep(paired, { sites: 'xm api', historyPlatforms: ' latest-mac.yml' }),
    [verify('macos'), verify('macos') + ' --developer-id', verify('macos', 'api')])
  assert.throws(() => runReverifyStep(paired, { changeDeveloperReadback: true }), /developer-id\/latest-mac\.yml 读回结果与回退原件不一致/)
})

test('a Windows rollback to a pre-signature version is re-signed once GitHub Release has the same installer', planOnly, () => {
  const run = runPlanStep({
    live: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.10' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.log, /老版本备份已核对 GitHub Release 并补签/)
  assert.match(run.outputs, /^platforms= latest\.yml$/m)
  // 写回去的正是补过签名、客户端内置公钥认得的那一份。
  assert.equal(verifyManifestText(run.restored, [run.pinned], { site: 'xm' }), 1)
})

test('a Windows rollback to an old-format signed version gets the site signature once GitHub Release has the same installer', planOnly, () => {
  // 0.2.18～0.2.26 的备份只带老格式签名：0.2.27 起的客户端不认它，退回去之前要补上星芒站的分站签名。
  const run = runPlanStep({
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    signedBackups: 'legacy',
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.log, /老版本备份的老格式签名校验通过，已核对 GitHub Release 并补上分站签名/)
  assert.equal(run.ghCalls.length, 1)
  assert.equal(verifyManifestText(run.restored, [run.pinned], { site: 'xm' }), 1)
  // GitHub Release 上没有这个包：原样退回，提醒 0.2.27 起的客户端会停在被撤回的版本上。
  const absent = runPlanStep({
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    signedBackups: 'legacy',
    releaseAssets: {},
  })
  assert.equal(absent.status, 0, absent.log)
  assert.match(absent.log, /::warning::GitHub Release 上找不到 XingMang-AI-Manager-0\.2\.10-Setup\.exe，这份只带老格式签名的备份没法补上分站签名/)
  assert.match(absent.outputs, /^platforms= latest\.yml$/m)
  // GitHub Release 上是另一个包（比如桶里这份其实是历史站那套）：停下，什么也不改。
  const swapped = runPlanStep({
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    signedBackups: 'legacy',
    releaseAssets: { 'XingMang-AI-Manager-0.2.10-Setup.exe': 'the genuine installer' },
  })
  assert.notEqual(swapped.status, 0)
  assert.match(swapped.log, /SHA-512 不一致/)
  assert.equal(swapped.outputs, '')
})

test('a Linux rollback only verifies backups that already carry the publisher signature', planOnly, () => {
  const run = runPlanStep({
    live: { 'latest-linux.yml': '0.2.11', 'latest-linux-arm64.yml': '0.2.11' },
    backups: { 'latest-linux.yml': '0.2.10', 'latest-linux-arm64.yml': '0.2.10' },
    releaseAssets: {},
    signedBackups: true,
  })
  assert.equal(run.status, 0, run.log)
  assert.equal(run.log.match(/备份本来就带签名，校验通过/g).length, 2)
  assert.match(run.outputs, /^platforms= latest-linux\.yml latest-linux-arm64\.yml$/m)
  for (const name of ['latest-linux.yml', 'latest-linux-arm64.yml']) {
    assert.equal(verifyManifestText(run.restoredFiles[name], [run.pinned], { name, site: 'xm' }), 1)
  }
})

test('a Linux rollback re-signs an unsigned backup only against the same deb on GitHub Release', planOnly, () => {
  const run = runPlanStep({
    live: { 'latest-linux.yml': '0.2.11', 'latest-linux-arm64.yml': '0.2.11' },
    backups: { 'latest-linux.yml': '0.2.10', 'latest-linux-arm64.yml': '0.2.10' },
  })
  assert.equal(run.status, 0, run.log)
  assert.equal(run.log.match(/老版本备份已核对 GitHub Release 并补签/g).length, 2)
  // 认签名的 Linux 客户端拿到的必须是补过签名的那一份。
  for (const name of ['latest-linux.yml', 'latest-linux-arm64.yml']) {
    assert.equal(verifyManifestText(run.restoredFiles[name], [run.pinned], { name, site: 'xm' }), 1)
  }
  const swapped = runPlanStep({
    live: { 'latest-linux.yml': '0.2.11', 'latest-linux-arm64.yml': '0.2.11' },
    backups: { 'latest-linux.yml': '0.2.10', 'latest-linux-arm64.yml': '0.2.10' },
    releaseAssets: { 'xingmang-ai-manager_0.2.10_amd64.deb': 'the genuine deb', 'xingmang-ai-manager_0.2.10_arm64.deb': '0.2.10' },
  })
  assert.notEqual(swapped.status, 0)
  assert.match(swapped.log, /xingmang-ai-manager_0\.2\.10_amd64\.deb 和 GitHub Release 上同名文件的 SHA-512 不一致/)
  assert.equal(swapped.outputs, '')
})

test('a Windows rollback stops when GitHub Release holds a different installer, and goes ahead unsigned when it holds none', planOnly, () => {
  const swapped = runPlanStep({
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    releaseAssets: { 'XingMang-AI-Manager-0.2.10-Setup.exe': 'the genuine installer' },
  })
  assert.notEqual(swapped.status, 0)
  assert.match(swapped.log, /SHA-512 不一致/)
  assert.equal(swapped.outputs, '')
  const absent = runPlanStep({
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    releaseAssets: {},
  })
  assert.equal(absent.status, 0, absent.log)
  assert.match(absent.log, /::warning::GitHub Release 上找不到 XingMang-AI-Manager-0\.2\.10-Setup\.exe/)
  assert.match(absent.outputs, /^platforms= latest\.yml$/m)
})

// 0.2.27 起每版两套包（yoyo 2026-12-03 选「两包」）：两个站各退各的，结论分开写。
test('each site is rolled back from its own backups and reported separately', planOnly, () => {
  const run = runPlanStep({
    sites: 'xm api',
    live: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
    signedBackups: true,
    historyLive: { 'latest.yml': '0.2.11', 'latest-mac.yml': '0.2.10' },
    historyBackups: { 'latest.yml': '0.2.10', 'latest-mac.yml': '0.2.10' },
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.log, /^== 星芒站那套包$/m)
  assert.match(run.log, /^== 历史站那套包$/m)
  // 每个站的备份都在它自己的目录里核。
  assert.match(run.log, /^VERIFY latest\.yml https:\/\/updates\.example\.test\/xingmang-manager$/m)
  assert.match(run.log, /^VERIFY latest\.yml https:\/\/updates\.example\.test\/xingmang-manager-api$/m)
  assert.match(run.log, /^历史站latest-mac\.yml：线上已经是 0\.2\.10，这个平台不用退回$/m)
  assert.match(run.log, /^历史站latest\.yml：线上 0\.2\.11 → 退回 0\.2\.10$/m)
  assert.match(run.outputs, /^platforms= latest\.yml latest-mac\.yml$/m)
  assert.match(run.outputs, /^withdrawn=0\.2\.11@mac 0\.2\.11@windows $/m)
  assert.match(run.outputs, /^api_platforms= latest\.yml$/m)
  assert.match(run.outputs, /^api_withdrawn=0\.2\.11@windows $/m)
  assert.match(run.requests, /^https:\/\/updates\.example\.test\/xingmang-manager-api\/manifests\/0\.2\.10\/latest\.yml$/m)
  // 写回历史站的是它自己那份签过名的备份，不是星芒站的。
  assert.equal(verifyManifestText(run.historyRestoredFiles['latest.yml'], [run.pinned], { site: 'api' }), 1)
  assert.throws(() => verifyManifestText(run.historyRestoredFiles['latest.yml'], [run.pinned], { site: 'xm' }), /签的是历史站那套包/)
  assert.equal(run.historyRestoredFiles['latest-mac.yml'], undefined)
})

test('the history site only takes backups signed at publish time and never asks GitHub Release', planOnly, () => {
  // 历史站那套的安装包不在 GitHub Release 上：没签名的备份补不了签，整次停下，两个站都不写结论。
  const unsigned = runPlanStep({
    sites: 'xm api',
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    historyLive: { 'latest.yml': '0.2.11' },
    historyBackups: { 'latest.yml': '0.2.10' },
    historySignedBackups: false,
  })
  assert.notEqual(unsigned.status, 0)
  assert.match(unsigned.log, /::error::latest\.yml 的 XingMang-AI-Manager-0\.2\.10-Setup\.exe 没有发布者签名/)
  assert.equal(unsigned.outputs, '')
  // 星芒站那边照旧对 GitHub Release 补签，历史站那边一次也不去问。
  assert.equal(unsigned.ghCalls.length, 1)
  assert.match(unsigned.log, /老版本备份已核对 GitHub Release 并补签/)

  const signed = runPlanStep({
    sites: 'api',
    historyLive: { 'latest.yml': '0.2.11' },
    historyBackups: { 'latest.yml': '0.2.10' },
  })
  assert.equal(signed.status, 0, signed.log)
  assert.deepEqual(signed.ghCalls, [])
  assert.match(signed.outputs, /^api_platforms= latest\.yml$/m)
  // 只退一个站：另一个站连读都不读，也不写它的结论。
  assert.doesNotMatch(signed.requests, /\/xingmang-manager\//)
  assert.doesNotMatch(signed.outputs, /^platforms=/m)
})

test('a history-site rollback to a version older than its own directory leaves that site alone', planOnly, () => {
  // 历史站的备份从 0.2.27 起才有：退到更早的版本时那边报「没有备份」、保持不动，星芒站照退。
  const before = runPlanStep({
    sites: 'xm api',
    live: { 'latest.yml': '0.2.11' },
    backups: { 'latest.yml': '0.2.10' },
    historyLive: { 'latest.yml': '0.2.11' },
  })
  assert.equal(before.status, 0, before.log)
  assert.match(before.log, /::warning::历史站没有 0\.2\.10 的 latest\.yml 备份，这个平台保持线上的 0\.2\.11 不动/)
  assert.match(before.outputs, /^platforms= latest\.yml$/m)
  assert.match(before.outputs, /^api_platforms=$/m)

  // 历史站还没发过（目录里什么都没有）：每个平台都跳过。
  const never = runPlanStep({ sites: 'xm api', live: { 'latest.yml': '0.2.11' }, backups: { 'latest.yml': '0.2.10' } })
  assert.equal(never.status, 0, never.log)
  assert.match(never.log, /^历史站线上没有 latest\.yml，跳过这个平台$/m)

  // 只退历史站、它又什么都退不了：照样停下，说清楚什么也没改。
  const nothing = runPlanStep({ sites: 'api', historyLive: { 'latest.yml': '0.2.11' } })
  assert.notEqual(nothing.status, 0)
  assert.match(nothing.log, /::error::没有哪个平台需要退回到 0\.2\.10/)
})

const { resolveScope, rollbackBatch } = require('./rollback-release.cjs')
const first = ['xm/windows', 'xm/mac', 'api/windows', 'api/mac']
const linux = ['xm/linux-x64', 'xm/linux-arm64']
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const freeMac = 'xm/latest-mac.yml'
const officialMac = 'xm/developer-id/latest-mac.yml'
const officialBackup = 'xm/developer-id/manifests/0.2.28/latest-mac.yml'
const macIdentity = 'A'.repeat(40)

// 0.2.28 的常规作业只给桌面归档写入编号。Linux 备份有自己的一份对象信息。
const linuxCopies = ['latest-linux.yml', 'latest-linux-arm64.yml']

function linuxInspectionFixture() {
  const objects = new Map()
  const lastModified = '2026-12-21T00:00:00.000Z'
  function put(key, body, extra) {
    objects.set(key, { body, etag: '"' + digest(key) + '"', lastModified, ...extra })
  }
  for (const site of ['xm', 'api']) {
    put(site + '/service-status.json', Buffer.from(JSON.stringify({ updatedAt: lastModified, badVersions: [] })))
    const names = ['latest.yml', 'latest-mac.yml', ...(site === 'xm' ? linuxCopies : [])]
    for (const name of names) {
      const body = Buffer.from(manifestFixture('0.2.28', name, site))
      put(site + '/' + name, body)
      put(site + '/manifests/0.2.28/' + name, body, linuxCopies.includes(name)
        ? { versionId: 'copy-' + name } : { id: 'archive-' + objects.size })
    }
  }
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const feeds = []
  const inspect = () => inspectLegacy({
    read: key => objects.get(key) ?? null,
    verifyManifest() {},
    verifyStatus() {},
    verifyFeed(key, body) {
      assert.deepEqual(body, objects.get(key).body)
      feeds.push(key)
    },
  })
  return { objects, feeds, inspect }
}

test('hands off both regular Linux 0.2.28 copies with their own evidence, separate from recovery archives', async () => {
  const { objects, feeds, inspect } = linuxInspectionFixture()
  const summary = await inspect()
  const approvals = JSON.parse(summary.match(/^```json\n(.+)\n```$/m)[1])
  for (const name of linuxCopies) {
    const key = 'xm/manifests/0.2.28/' + name
    const { body, etag, lastModified, versionId } = objects.get(key)
    assert.deepEqual(approvals['xingmang-manager/manifests/0.2.28/' + name], { etag, lastModified, versionId, sha256: digest(body) })
    assert.equal(approvals['xingmang-manager/' + name].etag, objects.get('xm/' + name).etag)
    assert.ok(feeds.includes(key))
  }
  assert.equal(approvals['xingmang-manager/manifests/0.2.28/latest.yml'], undefined)
  assert.match(summary, /Linux .*常规备份.*ROLLBACK_ARCHIVES/)
})

test('rejects the entire Linux 0.2.28 handoff if either regular copy lacks independent proof', async () => {
  for (const name of linuxCopies) {
    const key = 'xm/manifests/0.2.28/' + name
    for (const change of [{ etag: '' }, { lastModified: '' }, { versionId: '' }, { id: '' }, { body: Buffer.from('different') }]) {
      const { objects, inspect } = linuxInspectionFixture()
      Object.assign(objects.get(key), change)
      await assert.rejects(inspect, error => error.message.includes(key))
    }
    const { objects, inspect } = linuxInspectionFixture()
    objects.delete(key)
    await assert.rejects(inspect, error => error.message.includes(key))
  }
})

test('keeps identified Linux 0.2.28 archives paired and never substitutes desktop evidence', async () => {
  const { objects, inspect } = linuxInspectionFixture()
  const [x64, arm64] = linuxCopies.map(name => objects.get('xm/manifests/0.2.28/' + name))
  x64.id = 'archive-x64'
  await assert.rejects(inspect, /latest-linux/)
  arm64.id = 'archive-arm64'
  assert.doesNotMatch(await inspect(), /manifests\/0\.2\.28\/latest-linux/)
  delete objects.get('xm/manifests/0.2.28/latest.yml').id
  await assert.rejects(inspect, /latest\.yml.*存档对象编号/)
})

function officialManifest(version, identity = macIdentity) {
  return manifestFixture(version, 'latest-mac.yml', 'xm', undefined, identity)
}

function expectedRoots(slots, manifests) {
  return slots.flatMap((slot) => slot === 'xm/mac' ? [freeMac, officialMac] : [manifests[slot]])
}

function batchFixture(switched = 4, initial = 0, batch = first) {
  const record = { releaseBatchId: 'batch-123', badVersion: '1.0.0', target: '0.2.28', roots: {}, statuses: {} }
  const objects = new Map()
  const writes = []
  const checks = []
  const manifests = {}
  const bodyOf = (key) => JSON.parse(objects.get(key).body)
  function put(key, id, body) {
    const bytes = Buffer.from(body)
    objects.set(key, { id, body: bytes, etag: digest(bytes) })
    return { id, sha256: digest(bytes) }
  }
  for (const [index, slot] of [...first, ...linux].entries()) {
    const [site, platform] = slot.split('/')
    const name = { windows: 'latest.yml', mac: 'latest-mac.yml', 'linux-x64': 'latest-linux.yml', 'linux-arm64': 'latest-linux-arm64.yml' }[platform]
    const key = site + '/' + name
    manifests[slot] = key
    const version = (initial & (1 << index)) ? '0.2.28' : '0.2.27'
    const before = { ...put(key, 'before-' + index, manifestFixture(version, name, site)), version }
    if (!batch.includes(slot)) {
      record.roots[slot] = { before }
      continue
    }
    const archive = put(site + '/manifests/0.2.28/' + name, 'archive-' + index, manifestFixture('0.2.28', name, site))
    const old = objects.get(key)
    const published = put(key, 'published-' + index, manifestFixture('1.0.0', name, site) + 'releaseBatchId: batch-123\n')
    record.roots[slot] = { before, archive, published }
    if (batch.indexOf(slot) >= switched) objects.set(key, old)
  }
  const before = { ...put(officialMac, 'dev-before', officialManifest('0.2.28')), version: '0.2.28' }
  const developerId = { before }
  record.roots['xm/mac'].developerId = developerId
  if (batch.includes('xm/mac')) {
    const old = objects.get(officialMac)
    developerId.archive = put(officialBackup, 'dev-archive', officialManifest('0.2.28'))
    developerId.published = put(officialMac, 'dev-published', officialManifest('1.0.0') + 'releaseBatchId: batch-123\n')
    if (batch.indexOf('xm/mac') >= switched) objects.set(officialMac, old)
  }
  for (const site of ['xm', 'api']) {
    record.statuses[site] = put(site + '/service-status.json', 'status-' + site, JSON.stringify({
      releaseBatchId: 'batch-123', badVersions: ['0.2.21'], badVersionPlatforms: { '0.2.21': ['linux'] },
      minimumVersion: '0.2.24', rollout: { version: '1.0.0', percent: 35, platforms: ['windows', 'mac'] },
      featuresOff: [{ feature: 'other', versions: ['0.2.26'], platforms: ['mac'] }], site,
    }))
  }
  const io = {
    read: (key) => objects.get(key),
    verifyStatus: (status) => assert.equal(status.releaseBatchId, 'batch-123'),
    sign: (status) => ({ ...status, signed: true }),
    verifyLiveMac: (site, name) => checks.push('live:' + site + '/' + name),
    verifyArchive: (site, name) => checks.push('archive:' + site + '/' + name),
    verifyFeed: (key) => checks.push('feed:' + key),
    write(key, bytes, id, previous) {
      assert.deepEqual(previous, objects.get(key))
      if (!key.endsWith('.json')) {
        const [site, name] = key.split('/')
        const status = bodyOf(site + '/service-status.json')
        const platform = key === officialMac ? 'mac' : Object.keys(manifests).find((slot) => manifests[slot] === key).split('/')[1]
        assert.ok(status.signed && status.badVersionPlatforms['1.0.0'].includes(platform))
        assert.deepEqual(bytes, objects.get(key === officialMac ? officialBackup : site + '/manifests/0.2.28/' + name).body)
      }
      writes.push(key)
      put(key, id, bytes)
    },
  }
  const approvals = {}
  const run = (scope = batch) => rollbackBatch({ record, scope, io, approvals })
  return { record, objects, put, bodyOf, manifests, writes, checks, io, approvals, run }
}

test('restores both xm Mac feeds under one authorization and verifies each at its own path', async () => {
  const f = batchFixture()
  await f.run(['xm/mac'])
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac, officialMac])
  assert.deepEqual(f.bodyOf('xm/service-status.json').badVersionPlatforms['1.0.0'], ['mac'])
  for (const key of [freeMac, officialMac]) {
    for (const action of ['live', 'archive', 'feed']) assert.ok(f.checks.includes(action + ':' + key), action + ':' + key)
  }
  assert.throws(() => resolveScope('xm', 'xm/mac/developer-id'), RollbackInputError)
})

test('stops the batch before signing when either xm Mac record or the official archive is missing', async () => {
  for (const omit of ['developerId', 'published', 'archive', 'before', 'version', 'backup', 'live']) {
    const f = batchFixture()
    const mac = f.record.roots['xm/mac']
    if (omit === 'developerId') delete mac.developerId
    else if (omit === 'version') delete mac.developerId.before.version
    else if (omit === 'backup') f.objects.delete(officialBackup)
    else if (omit === 'live') f.objects.delete(officialMac)
    else delete mac.developerId[omit]
    let signs = 0
    f.io.sign = (status) => { signs++; return { ...status, signed: true } }
    await assert.rejects(f.run(['api/windows']), RollbackInputError, omit)
    assert.equal(signs, 0)
    assert.deepEqual(f.writes, [])
  }
})

test('resumes just the unfinished xm Mac feed and checks both even after the final write', async () => {
  const f = batchFixture()
  const write = f.io.write
  f.io.write = (key, ...args) => {
    if (key === officialMac) throw new Error('interrupted')
    write(key, ...args)
  }
  await assert.rejects(f.run(['xm/mac']), /interrupted/)
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac])
  f.io.sign = () => assert.fail('already protected')
  f.io.write = write
  await assert.rejects(f.run(['api/mac']), /xm\/mac/)
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac])
  await f.run(['xm/mac'])
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac, officialMac])
  f.io.write = () => assert.fail('both already restored')
  const readback = []
  f.io.verifyFeed = (key, body) => {
    readback.push(key)
    assert.deepEqual(body, f.objects.get(key).body)
    if (key === officialMac) throw new Error('still stale')
  }
  await assert.rejects(f.run(['xm/mac']), /still stale/)
  assert.deepEqual(readback, ['xm/service-status.json', freeMac, officialMac])
})

test('reads the complete nested xm Mac feed path without falling back to the self-signed feed', async () => {
  const { verifyFeedBytes } = require('./rollback-release.cjs')
  const bytes = Buffer.from('official')
  await withFeed({ 'latest-mac.yml': Buffer.from('self'), 'developer-id/latest-mac.yml': bytes }, async (base) => {
    await verifyFeedBytes(officialMac, bytes, base)
    await assert.rejects(verifyFeedBytes(officialMac, Buffer.from('self'), base), RollbackInputError)
  })
})

test('rejects mismatched xm Mac feeds, certificates and archives before signing even outside the selection', async () => {
  for (const fault of ['identity', 'free', 'official', 'old', 'other-batch', 'swapped', 'bad-signature', 'package']) {
    const f = batchFixture()
    const mac = f.record.roots['xm/mac']
    const dev = mac.developerId
    if (fault === 'identity') dev.archive = f.put(officialBackup, 'archive', officialManifest('0.2.28', 'B'.repeat(40)))
    if (fault === 'free') mac.published = f.put(freeMac, 'free', f.objects.get(officialMac).body)
    if (fault === 'official') dev.published = f.put(officialMac, 'dev', f.objects.get(freeMac).body)
    if (fault === 'old') dev.archive = f.put(officialBackup, 'archive', officialManifest('1.0.0'))
    if (fault === 'other-batch') dev.published = f.put(officialMac, 'dev', officialManifest('1.0.0') + 'releaseBatchId: other\n')
    if (fault === 'swapped') f.put(officialBackup, 'unknown', f.objects.get(officialBackup).body)
    if (fault === 'bad-signature') f.io.verifyLiveMac = (site, name) => {
      if (site + '/' + name === officialMac) throw new Error('invalid signature')
    }
    if (fault === 'package') f.io.verifyArchive = (site, name) => {
      if (site + '/' + name === officialMac) throw new Error('invalid ZIP')
    }
    f.io.sign = () => assert.fail('must preflight both feeds')
    await assert.rejects(f.run(['api/windows']), fault === 'bad-signature' ? /invalid signature/ : fault === 'package' ? /invalid ZIP/ : RollbackInputError, fault)
    assert.deepEqual(f.writes, [])
  }
})

test('checks the frozen xm Mac feed bytes even if just whitespace changes with random inputs', async () => {
  const fc = require('fast-check')
  await fc.assert(fc.asyncProperty(fc.constantFrom(officialMac, officialBackup), fc.integer({ min: 1, max: 64 }), async (key, count) => {
    const f = batchFixture()
    const { id, body } = f.objects.get(key)
    f.put(key, id, body + '\n'.repeat(count))
    await assert.rejects(f.run(), RollbackInputError)
    assert.deepEqual(f.writes, [])
  }))
})

test('checks the second xm Mac feed again before writing, and only compares it for Linux', async () => {
  const f = batchFixture()
  const write = f.io.write
  f.io.write = (...args) => {
    write(...args)
    if (args[0] === freeMac) f.put(officialMac, 'changed', f.objects.get(officialMac).body)
  }
  await assert.rejects(f.run(['xm/mac']), /回退期间改变/)
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac])
  const outside = batchFixture(2, 0, linux)
  outside.put(officialMac, 'changed', outside.objects.get(officialMac).body)
  await assert.rejects(outside.run(), /批外对照/)
  assert.deepEqual(outside.writes, [])
})

test('leaves an unswitched xm Mac feed alone and still verifies the complete served pair', async () => {
  for (const unswitched of [freeMac, officialMac]) {
    const f = batchFixture(4, 15)
    const before = batchFixture(0, 15).objects.get(unswitched)
    f.objects.set(unswitched, before)
    await f.run(['xm/mac'])
    assert.deepEqual(f.writes, ['xm/service-status.json', unswitched === freeMac ? officialMac : freeMac])
    assert.deepEqual(f.objects.get(unswitched), before)
    for (const key of [freeMac, officialMac]) assert.ok(f.checks.includes('feed:' + key))
  }
})

test('accepts only explicitly selected sites and platforms and keeps Linux architectures separate', () => {
  assert.deepEqual(resolveScope('xm api', 'windows,mac'), first)
  assert.deepEqual(resolveScope('xm api', 'xm/mac,api/windows'), ['xm/mac', 'api/windows'])
  assert.deepEqual(resolveScope('xm', 'linux'), linux)
  assert.deepEqual(resolveScope('xm', 'windows,linux-arm64'), ['xm/windows', 'xm/linux-arm64'])
  for (const bad of ['', '*', 'api/linux', 'macos', 'xm/windows,', 'Linux/x64', 'api/windows']) {
    assert.throws(() => resolveScope('xm', bad), RollbackInputError)
  }
})

test('binds both optional Developer ID digests to the approved record without substituting for it', () => {
  const { dispatch, approvedRecord } = require('./rollback-release.cjs')
  const job = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/rollback-release.yml'), 'utf8')).jobs.rollback
  const step = job.steps.find((s) => s.run === 'node scripts/rollback-release.cjs batch')
  const { record } = batchFixture()
  const mac = record.roots['xm/mac']
  const env = {
    SITES: 'xm', PLATFORMS: 'mac', BAD_VERSION: record.badVersion, TO_VERSION: record.target, BATCH_ID: record.releaseBatchId,
    XM_DEVELOPER_ID_SHA256: ' ' + mac.developerId.archive.sha256.toUpperCase() + ' ',
    XM_LIVE_DEVELOPER_ID_SHA256: mac.developerId.published.sha256,
  }
  const approve = (values) => {
    const text = JSON.stringify(record)
    return approvedRecord({ ...values, ROLLBACK_RECORD: text, RECORD_SHA256: digest(text) }, dispatch(values))
  }
  assert.deepEqual(approve(env), record)
  for (const input of ['xm_developer_id_sha256', 'xm_live_developer_id_sha256']) {
    assert.equal(step.env[input.toUpperCase()], '${{ inputs.' + input + ' }}')
    assert.throws(() => approve({ ...env, [input.toUpperCase()]: '0'.repeat(64) }), /摘要/)
  }
  assert.throws(() => approve({ ...env, PLATFORMS: 'linux' }), /Linux.*Mac/)
  delete mac.developerId
  assert.throws(() => approve({ ...env, XM_DEVELOPER_ID_SHA256: '', XM_LIVE_DEVELOPER_ID_SHA256: '' }), /Developer ID/)
})

test('accepts a first published Developer ID root with explicit prior absence but never guesses a missing live root', async () => {
  const f = batchFixture()
  f.record.roots['xm/mac'].developerId.before = null
  const current = f.objects.get(officialMac)
  f.objects.set(officialMac, null)
  await assert.rejects(f.run(['xm/mac']), RollbackInputError)
  assert.deepEqual(f.writes, [])
  f.objects.set(officialMac, current)
  await f.run(['xm/mac'])
  await f.run(['xm/mac'])
  assert.deepEqual(f.writes, ['xm/service-status.json', freeMac, officialMac])
})

test('keeps a pre-1.0 batch on the original four manifests', async () => {
  const f = batchFixture(0)
  f.record.badVersion = '0.2.29'
  delete f.record.roots['xm/mac'].developerId
  f.objects.delete(officialMac)
  f.objects.delete(officialBackup)
  await f.run()
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.checks, first.map((slot) => 'archive:' + f.manifests[slot]))
})

test('checks just the Linux batch site and restores only the selected architecture', async () => {
  const f = batchFixture(2, 0, linux)
  delete f.record.statuses.api
  const read = f.io.read
  f.io.read = (key) => {
    assert.ok(key.startsWith('xm/'), 'unexpected read of ' + key)
    return read(key)
  }
  await f.run(['xm/linux-arm64'])
  assert.deepEqual(f.writes, ['xm/service-status.json', 'xm/latest-linux-arm64.yml'])
  assert.deepEqual(f.bodyOf(f.writes[0]).badVersionPlatforms['1.0.0'], ['linux-arm64'])
  assert.ok(f.checks.includes('archive:xm/latest-linux.yml'))
  assert.ok(f.checks.includes('feed:xm/latest-linux-arm64.yml'))
  assert.ok(!f.checks.includes('feed:xm/latest-linux.yml'))
  await f.run(['xm/linux-arm64'])
  assert.equal(f.writes.length, 2)
  f.put('xm/latest.yml', 'changed', f.objects.get('xm/latest.yml').body)
  await assert.rejects(f.run(linux), /批外对照/)
  assert.equal(f.writes.length, 2)
})

// Approval comes from the publishing job, independently of the later origin read.
function approveUpdate(f, site, destination = site) {
  const { id, sha256 } = f.record.statuses[site]
  const body = f.objects.get(site + '/service-status.json').body
  f.approvals[site] = digest(JSON.stringify(['rollback-status/v1', destination, f.record.releaseBatchId, id, sha256, digest(body)]))
}

// service-status 保留批号、推进签名里的 updatedAt，普通上传不会带发布时的对象元数据。
function afterStatusUpdate(site = 'xm', f = batchFixture()) {
  const { applyStatusChanges } = require('./service-status.cjs')
  const key = site + '/service-status.json'
  const updatedAt = '2026-01-01T00:00:00.000Z'
  const published = { ...f.bodyOf(key), updatedAt }
  f.record.statuses[site] = { ...f.put(key, 'status-' + site, JSON.stringify(published)), updatedAt }
  const original = f.objects.get(key)
  const current = applyStatusChanges(published, {
    maintenance: 'on', message: '维护中', rollout: '1.0.0 15@windows|mac',
  }, new Date('2026-01-02T00:00:00.000Z'))
  const writeStatus = (patch, id) => f.put(key, id, JSON.stringify({ ...current, signed: true, ...patch }))
  writeStatus({})
  approveUpdate(f, site)
  const verify = f.io.verifyStatus
  f.io.verifyStatus = (status) => {
    verify(status)
    if (status.site === site && !status.signed) throw new Error('unverified status')
  }
  return { ...f, key, current, writeStatus, original }
}

test('requires the latest independent approval for either site before signing or writing the batch', async () => {
  for (const site of ['xm', 'api']) {
    for (const reason of ['missing', 'site', 'batch', 'published', 'earlier', 'bytes', 'original']) {
      const f = afterStatusUpdate(site)
      if (reason === 'missing') delete f.approvals[site]
      if (reason === 'site') approveUpdate(f, site, site === 'xm' ? 'api' : 'xm')
      if (reason === 'batch') {
        f.record.releaseBatchId = 'another-release'
        approveUpdate(f, site)
        f.record.releaseBatchId = 'batch-123'
      }
      if (reason === 'published') f.record.statuses[site].id += '-other'
      if (reason === 'earlier') {
        const earlier = f.objects.get(f.key)
        f.writeStatus({ updatedAt: '2026-01-03T00:00:00.000Z' })
        approveUpdate(f, site)
        f.objects.set(f.key, earlier)
      }
      if (reason === 'bytes') f.put(f.key, undefined, f.objects.get(f.key).body + '\n')
      if (reason === 'original') f.objects.set(f.key, f.original)
      let signed = 0
      f.io.sign = (status) => { signed++; return { ...status, signed: true } }
      await assert.rejects(f.run(), RollbackInputError, site + '/' + reason)
      assert.equal(signed, 0)
      assert.deepEqual(f.writes, [])
    }
  }
})

test('binds updated status to the complete approved announcement with random inputs', async () => {
  const fc = require('fast-check')
  await fc.assert(fc.asyncProperty(fc.constantFrom('xm', 'api'), fc.string({ maxLength: 180 }), async (site, text) => {
    const f = afterStatusUpdate(site)
    f.writeStatus({ maintenance: { active: true, message: '公告' + text } })
    f.io.sign = () => assert.fail('unapproved announcement must stop both sites')
    await assert.rejects(f.run(), /最新获批状态/)
    assert.deepEqual(f.writes, [])
  }))
})

test('keeps the latest approved announcements and percentages per site across rollback and retry', async () => {
  const { applyStatusChanges } = require('./service-status.cjs')
  const f = afterStatusUpdate()
  afterStatusUpdate('api', f)
  for (const [site, percent] of [['xm', 12], ['api', 27]]) {
    const key = site + '/service-status.json'
    const latest = applyStatusChanges(f.bodyOf(key), {
      maintenance: 'on', message: site + ' 公告', rollout: '1.0.0 ' + percent + '@windows|mac',
    }, new Date('2026-01-03T00:00:00.000Z'))
    f.put(key, undefined, JSON.stringify({ ...latest, site: undefined, signed: true }))
    approveUpdate(f, site)
  }
  await f.run()
  await f.run()
  assert.equal(f.writes.length, 7)
  for (const [site, percent] of [['xm', 12], ['api', 27]]) {
    const status = f.bodyOf(site + '/service-status.json')
    assert.equal(status.maintenance.message, site + ' 公告')
    assert.equal(status.rollout.percent, percent)
    assert.deepEqual(status.badVersionPlatforms['1.0.0'], ['windows', 'mac'])
  }
  f.approvals.api = f.approvals.xm
  await assert.rejects(f.run(), RollbackInputError)
  assert.equal(f.writes.length, 7)
})

test('records the verified status from the publishing job and takes approvals only from the release environment', (t) => {
  const workflow = (name) => YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', name + '.yml'), 'utf8'))
  const publish = workflow('service-status').jobs.publish
  const rollback = workflow('rollback-release').jobs.rollback
  const verify = publish.steps.find((s) => s.name === 'Verify clients now read exactly what was uploaded')
  const batch = rollback.steps.find((s) => s.run === 'node scripts/rollback-release.cjs batch')
  assert.equal(publish.environment, 'release')
  assert.equal(rollback.environment, 'release')
  assert.equal(verify.env.ROLLBACK_RECORD, '${{ vars.ROLLBACK_RECORD }}')
  assert.ok(verify.run.indexOf('cmp -s') >= 0 && verify.run.indexOf('status-approval') > verify.run.indexOf('cmp -s'))
  assert.ok(verify.run.includes('status-approval --site "$site" --file "$RUNNER_TEMP/$site/service-status.json" >> "$GITHUB_STEP_SUMMARY"'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-approval-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const site of ['xm', 'api']) {
    const name = 'ROLLBACK_STATUS_' + site.toUpperCase()
    assert.equal(batch.env[name], '${{ vars.' + name + ' }}')
    const f = afterStatusUpdate(site)
    const file = path.join(dir, site + '.json')
    fs.writeFileSync(file, f.objects.get(f.key).body)
    const run = (record) => spawnSync(process.execPath,
      [path.join(__dirname, 'rollback-release.cjs'), 'status-approval', '--site', site, '--file', file],
      { encoding: 'utf8', env: { ROLLBACK_RECORD: record } })
    const ok = run(JSON.stringify(f.record))
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(ok.stdout.trim(), name + ' = ' + f.approvals[site])
    for (const record of [undefined, JSON.stringify({ ...f.record, releaseBatchId: 'previous' }), 'broken-record']) {
      const missing = run(record)
      assert.equal(missing.status, 0, missing.stderr)
      assert.equal(missing.stdout, '')
      assert.doesNotMatch(missing.stderr, /broken-record/)
    }
  }
})

test('preserves a newer verified status from the status workflow and recognizes the rollback receipt on retry', async () => {
  const f = afterStatusUpdate()
  await f.run()
  const status = f.bodyOf(f.key)
  assert.deepEqual(status.maintenance, f.current.maintenance)
  assert.deepEqual(status.rollout, f.current.rollout)
  assert.equal(status.rollout.percent, 15)
  assert.deepEqual(status.badVersionPlatforms['1.0.0'], ['windows', 'mac'])
  assert.deepEqual(f.writes, [f.key, 'api/service-status.json', ...expectedRoots(first, f.manifests)])
  await f.run()
  assert.equal(f.writes.length, 7)
})

test('requires verifiable newer status and unchanged preflight snapshots before writing', async () => {
  for (const patch of [
    { updatedAt: '2026-01-01T00:00:00.000Z' }, { updatedAt: '2025-12-31T00:00:00.000Z' },
    { updatedAt: '2099-01-01T00:00:00.000Z' }, { updatedAt: 'invalid' }, { updatedAt: undefined },
    { updatedAt: '2026-02-30T00:00:00.000Z' }, { releaseBatchId: 'another' }, { site: 'api' }, { signed: false },
  ]) {
    const f = afterStatusUpdate()
    f.writeStatus(patch)
    // A matching byte approval must never replace the original time, site and signature checks.
    approveUpdate(f, 'xm')
    f.io.sign = () => assert.fail('must not sign before verification')
    await assert.rejects(f.run(), patch.signed === false ? /unverified status/ : /状态/)
    assert.deepEqual(f.writes, [])
  }
  const unknown = afterStatusUpdate()
  unknown.writeStatus({}, 'unrecognized')
  await assert.rejects(unknown.run(), RollbackInputError)
  unknown.writeStatus({})
  delete unknown.record.statuses.xm.updatedAt
  await assert.rejects(unknown.run(), RollbackInputError)
  assert.deepEqual(unknown.writes, [])
  const raced = afterStatusUpdate()
  raced.io.verifyArchive = () => raced.writeStatus({ updatedAt: '2026-01-03T00:00:00.000Z' })
  raced.io.sign = () => assert.fail('must recheck the approved status before signing')
  await assert.rejects(raced.run(), /回退期间改变/)
  assert.deepEqual(raced.writes, [])
})

test('covers every first-batch publish cut, pre-release mix and authorized subset without touching other roots', async () => {
  for (let switched = 0; switched <= 4; switched++) {
    for (let mask = 1; mask < 16; mask++) {
      for (const initial of [0, 5, 15]) {
        const f = batchFixture(switched, initial)
        const scope = first.filter((slot, i) => mask & (1 << i))
        const expected = first.slice(0, switched).filter((slot) => scope.includes(slot))
        const before = new Map(f.objects)
        await f.run(scope)
        const states = [...new Set(expected.map((slot) => slot.split('/')[0] + '/service-status.json'))]
        assert.deepEqual(f.writes, [...states, ...expectedRoots(expected, f.manifests)])
        for (const [key, object] of before) {
          if (!f.writes.includes(key)) assert.deepEqual(f.objects.get(key), object)
        }
        for (const key of states) {
          const status = f.bodyOf(key)
          const old = JSON.parse(before.get(key).body)
          for (const field of ['minimumVersion', 'rollout', 'featuresOff', 'site']) assert.deepEqual(status[field], old[field])
          assert.deepEqual(status.badVersions, ['0.2.21', '1.0.0'])
          assert.deepEqual(status.badVersionPlatforms, {
            '0.2.21': ['linux'], '1.0.0': expected.filter((slot) => slot.startsWith(old.site + '/')).map((slot) => slot.split('/')[1]),
          })
        }
      }
    }
  }
})

test('resumes after each committed status or root, including the last one, without repeating writes or signatures', async () => {
  for (let stop = 1; stop <= 7; stop++) {
    const f = batchFixture()
    const write = f.io.write
    let signatures = 0
    const sign = f.io.sign
    f.io.sign = (status) => { signatures++; return sign(status) }
    f.io.write = (...args) => {
      write(...args)
      if (f.writes.length === stop) throw new Error('interrupted')
    }
    await assert.rejects(f.run(), /interrupted/)
    f.io.write = write
    await f.run()
    assert.deepEqual(f.writes, ['xm/service-status.json', 'api/service-status.json', ...expectedRoots(first, f.manifests)])
    assert.equal(new Set(f.writes).size, 7)
    const signed = signatures
    f.checks.length = 0
    await f.run()
    assert.equal(signatures, signed)
    assert.equal(f.writes.length, 7)
    for (const key of f.writes) assert.ok(f.checks.includes('feed:' + key))
    assert.deepEqual(f.bodyOf('xm/service-status.json').badVersionPlatforms['1.0.0'], ['windows', 'mac'])
  }
})

test('rejects patches twice, unknown last roots, identical bytes from another batch and Darwin-only changes before writing', async () => {
  for (const kind of ['patch', 'last', 'identity', 'Darwin', 'backup', 'missing', 'batch']) {
    const f = batchFixture(4, 15)
    const key = kind === 'backup' ? 'api/manifests/0.2.28/latest-mac.yml' : kind === 'patch' ? 'xm/latest.yml' : 'api/latest-mac.yml'
    const { id, body } = f.objects.get(key)
    if (kind === 'patch') {
      for (const slot of first.slice(1)) {
        const path = f.manifests[slot]
        f.put(path, f.record.roots[slot].before.id, manifestFixture('0.2.28', path.split('/')[1], slot.split('/')[0]))
      }
      f.put(key, id, manifestFixture('1.0.1', 'latest.yml', 'xm'))
      f.record.roots['xm/windows'].published.sha256 = digest(f.objects.get(key).body)
    }
    if (kind === 'last') f.put(key, id, manifestFixture('1.0.1', 'latest-mac.yml', 'api'))
    if (kind === 'identity') f.put(key, 'another-batch', body)
    if (kind === 'Darwin') {
      const floor = macosMinimumVersions(f.record.badVersion).darwin
      const changed = body.toString().replace('minimumSystemVersion: ' + floor, 'minimumSystemVersion: 23.0.0')
      assert.notEqual(changed, body.toString())
      f.put(key, id, changed)
    }
    if (kind === 'backup') f.put(key, id, body + '\n')
    if (kind === 'missing') f.objects.delete(key)
    if (kind === 'batch') f.record.releaseBatchId = 'different'
    for (let n = 0; n < 2; n++) await assert.rejects(f.run(['xm/windows']), RollbackInputError)
    assert.deepEqual(f.writes, [])
  }
})

test('stops on a concurrent publication before or during writes, even on an already handled or excluded key', async () => {
  for (const change of ['preflight', 'linux', 'restored']) {
    const f = batchFixture()
    const replace = (key) => f.put(key, 'other', f.objects.get(key).body)
    const write = f.io.write
    f.io.write = (...args) => {
      write(...args)
      if (change === 'linux') replace('xm/latest-linux.yml')
      if (change === 'restored' && f.writes.length === 4) replace('xm/latest.yml')
    }
    if (change === 'preflight') f.io.verifyArchive = () => replace('api/latest-mac.yml')
    await assert.rejects(f.run(), RollbackInputError)
    assert.equal(f.writes.length, { preflight: 0, linux: 1, restored: 4 }[change])
  }
})


test('requires approved evidence and excludes all legacy writes for first-batch dispatches', () => {
  const { dispatch, approvedRecord } = require('./rollback-release.cjs')
  const job = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8')).jobs.rollback
  const setup = job.steps.find((step) => step.id === 'scope')
  const strict = job.steps.find((step) => step.run === 'node scripts/rollback-release.cjs batch')
  assert.equal(strict.if, "steps.scope.outputs.mode == 'batch'")
  assert.equal(strict.env.ROLLBACK_RECORD, '${{ vars.ROLLBACK_RECORD }}')
  for (const name of ['SITES', 'TO_VERSION', 'BAD_VERSION', 'BATCH_ID', 'PLATFORMS']) assert.equal(setup.env[name], strict.env[name])
  assert.equal(strict.env.RECORD_SHA256, '${{ inputs.record_sha256 }}')
  assert.ok(job.steps.indexOf(setup) < job.steps.indexOf(strict))
  for (const step of job.steps.slice(job.steps.indexOf(strict) + 1)) assert.equal(step.if, "steps.scope.outputs.mode == 'legacy'")
  const env = { SITES: 'xm api', PLATFORMS: 'xm/windows,api/mac', BAD_VERSION: '1.0.0', TO_VERSION: '0.2.28' }
  assert.throws(() => dispatch(env), /批号/)
  env.BATCH_ID = 'batch-123'
  const request = dispatch(env)
  assert.equal(request.mode, 'batch')
  assert.throws(() => approvedRecord(env, request), /受信/)
  const { record } = batchFixture()
  env.ROLLBACK_RECORD = JSON.stringify(record)
  env.RECORD_SHA256 = digest(env.ROLLBACK_RECORD)
  assert.deepEqual(approvedRecord(env, request), record)
  assert.throws(() => approvedRecord({ ...env, ROLLBACK_RECORD: env.ROLLBACK_RECORD + ' ' }, request), /记录摘要/)
  assert.throws(() => approvedRecord({ ...env, BATCH_ID: 'other' }, request), /批号/)
  assert.throws(() => approvedRecord({ ...env, API_MAC_SHA256: '0'.repeat(64) }, request), /摘要/)
  assert.throws(() => dispatch({ ...env, BAD_VERSION: '0.2.15', TO_VERSION: '0.2.10' }), /平台/)
  assert.equal(dispatch({ ...env, BATCH_ID: '', BAD_VERSION: '0.2.27', TO_VERSION: '0.2.26' }).mode, 'legacy')
})

test('trims dispatch fields without rewriting the frozen record and rejects Mac inputs for Linux', () => {
  const { dispatch, approvedRecord } = require('./rollback-release.cjs')
  const { record } = batchFixture()
  const env = {
    SITES: 'xm api', PLATFORMS: ' xm/windows, api/mac ', BAD_VERSION: ' 1.0.0 ', TO_VERSION: ' 0.2.28 ',
    BATCH_ID: ' batch-123 ', ROLLBACK_RECORD: JSON.stringify(record) + '\n', XM_MAC_SHA256: '   ',
    API_MAC_SHA256: ' ' + record.roots['api/mac'].archive.sha256.toUpperCase() + ' ',
  }
  env.RECORD_SHA256 = ' ' + digest(env.ROLLBACK_RECORD).toUpperCase() + '\t'
  assert.deepEqual(approvedRecord(env, dispatch(env)), record)
  assert.throws(() => dispatch({ ...env, BATCH_ID: ' ' }), /批号/)
  assert.equal(dispatch({ ...env, BATCH_ID: ' ', BAD_VERSION: '0.2.27', TO_VERSION: '0.2.26' }).mode, 'legacy')
  const linuxRecord = batchFixture(2, 0, linux).record
  delete linuxRecord.roots['api/mac']
  env.ROLLBACK_RECORD = JSON.stringify(linuxRecord)
  env.RECORD_SHA256 = digest(env.ROLLBACK_RECORD)
  env.PLATFORMS = 'linux'
  assert.throws(() => approvedRecord(env, dispatch(env)), /Linux.*Mac/)
  env.API_MAC_SHA256 = '  '
  assert.deepEqual(approvedRecord(env, dispatch(env)), linuxRecord)
})

test('preserves prior protection when the selection grows, stops on failed verification and rechecks propagation without writing', async () => {
  const f = batchFixture()
  await f.run(['xm/mac'])
  await f.run(['xm/windows'])
  assert.deepEqual(f.bodyOf('xm/service-status.json').badVersionPlatforms['1.0.0'], ['mac', 'windows'])
  const count = f.writes.length
  f.io.verifyFeed = () => { throw new Error('not propagated') }
  await assert.rejects(f.run(['xm/windows']), /not propagated/)
  assert.equal(f.writes.length, count)
  const archive = batchFixture()
  archive.io.verifyArchive = (site, name) => {
    if (site === 'api' && name === 'latest-mac.yml') throw new Error('unverified')
  }
  await assert.rejects(archive.run(['xm/windows']), /unverified/)
  assert.deepEqual(archive.writes, [])
  const status = batchFixture()
  status.io.verifyStatus = (s) => {
    if (s.signed && status.writes.length) throw new Error('read back failed')
  }
  await assert.rejects(status.run(), /read back failed/)
  assert.deepEqual(status.writes, ['xm/service-status.json'])
})

test('allows absent Linux controls only with explicit absence, and checks every previously committed object on retry', async () => {
  const f = batchFixture(1)
  for (const slot of linux) f.objects.set(f.manifests[slot], null)
  await assert.rejects(f.run(), RollbackInputError)
  assert.deepEqual(f.writes, [])
  for (const slot of linux) f.record.roots[slot].before = null
  await f.run()
  assert.deepEqual(f.writes, ['xm/service-status.json', 'xm/latest.yml'])
  const restored = f.objects.get('xm/latest.yml')
  f.put('xm/latest.yml', 'unknown', restored.body)
  await assert.rejects(f.run(), RollbackInputError)
  assert.equal(f.writes.length, 2)
})

test('does not treat a non-classic version as a known pre-switch root for the first release', async () => {
  const f = batchFixture(3)
  const before = f.put('api/latest-mac.yml', 'unknown', manifestFixture('0.2.26', 'latest-mac.yml', 'api'))
  f.record.roots['api/mac'].before = { ...before, version: '0.2.26' }
  await assert.rejects(f.run(['xm/mac']), RollbackInputError)
  assert.deepEqual(f.writes, [])
})

test('requires valid protection after restoration and rejects malformed or conflicting status before writing', async () => {
  for (const changes of [
    { minimumVersion: '1.0.0' }, { badVersionPlatforms: { '0.2.21': ['typo'] } },
    { badVersionPlatforms: { '1.0.0': ['linux'] } }, { releaseBatchId: 'other' },
  ]) {
    const f = batchFixture()
    const key = 'api/service-status.json'
    f.record.statuses.api = f.put(key, 'new', JSON.stringify({ ...f.bodyOf(key), ...changes }))
    await assert.rejects(f.run(), RollbackInputError)
    assert.deepEqual(f.writes, [])
  }
  const f = batchFixture()
  const old = f.objects.get('xm/service-status.json')
  await f.run()
  f.objects.set('xm/service-status.json', old)
  f.writes.length = 0
  await assert.rejects(f.run(), /缺少撤回保护/)
  assert.deepEqual(f.writes, [])
})

function withdrawTarget(f, site, platforms) {
  const key = site + '/service-status.json'
  const status = f.bodyOf(key)
  status.badVersions.push(f.record.target)
  if (platforms) status.badVersionPlatforms[f.record.target] = platforms
  f.record.statuses[site] = f.put(key, 'status-' + site, JSON.stringify(status))
}

test('refuses a withdrawn rollback target at either site before signing or writing any part of the batch', async () => {
  for (const site of ['xm', 'api']) {
    for (const [platform, scopes] of [
      ['windows', [null, ['windows'], ['windows-x64']]],
      ['mac', [null, ['mac'], [' Mac-X64 '], ['linux', 'mac-arm64']]],
    ]) {
      for (const blocked of scopes) {
        const f = batchFixture()
        withdrawTarget(f, site, blocked)
        const scope = [site + '/' + platform, site === 'xm' ? 'api/mac' : 'xm/windows']
        f.io.sign = () => assert.fail('must check both sites before signing')
        await assert.rejects(f.run(scope), /0\.2\.28.*撤回/)
        assert.deepEqual(f.writes, [])
      }
    }
  }
})

test('keeps unrelated target withdrawals intact and checks again when the selection grows', async () => {
  const f = batchFixture()
  withdrawTarget(f, 'api', ['mac-arm64'])
  await f.run(['xm/mac', 'api/windows'])
  assert.deepEqual(f.writes, ['xm/service-status.json', 'api/service-status.json', freeMac, officialMac, 'api/latest.yml'])
  assert.deepEqual(f.bodyOf('api/service-status.json').badVersionPlatforms['0.2.28'], ['mac-arm64'])
  f.writes.length = 0
  await f.run(['api/windows'])
  await assert.rejects(f.run(['api/mac']), /0\.2\.28.*撤回/)
  assert.deepEqual(f.writes, [])
})

test('rejects a previously restored but withdrawn target on a no-op retry', async () => {
  const f = batchFixture()
  await f.run(['xm/windows'])
  // 复用真实回执，模拟旧作业已经恢复了清单，但状态里仍撤回目标版本。
  withdrawTarget(f, 'xm', ['windows'])
  f.writes.length = 0
  await assert.rejects(f.run(['xm/windows']), /0\.2\.28.*撤回/)
  assert.deepEqual(f.writes, [])
})

test('uses origin bytes, identity and the exact If-Match validator and never falls back to an unconditional put', () => {
  const { createOrigin } = require('./rollback-release.cjs')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-r2-fake-'))
  try {
    const calls = []
    const io = createOrigin({
      R2_ACCOUNT_ID: '0'.repeat(32), R2_BUCKET: 'example', RUNNER_TEMP: directory,
      OBJECT_PREFIX: 'primary', API_OBJECT_PREFIX: 'history',
    }, (command, args, options) => {
      assert.equal(command, 'aws')
      assert.equal(options.env.AWS_MAX_ATTEMPTS, '1')
      assert.equal(args[args.indexOf('--key') + 1], 'history/latest.yml')
      calls.push(args[1])
      if (args[1] === 'get-object') {
        fs.writeFileSync(args.at(-1), 'old')
        return { status: 0, stdout: JSON.stringify({ ContentLength: 3, Metadata: { 'object-id': 'unique' }, ETag: '"abc"' }) }
      }
      assert.equal(args[args.indexOf('--if-match') + 1], '"abc"')
      assert.equal(args[args.indexOf('--metadata') + 1], 'object-id=new-id')
      assert.equal(fs.readFileSync(args[args.indexOf('--body') + 1], 'utf8'), 'new')
      return { status: 1, stderr: 'PreconditionFailed' }
    })
    const previous = io.read('api/latest.yml')
    assert.deepEqual(previous, { body: Buffer.from('old'), etag: '"abc"', id: 'unique' })
    assert.throws(() => io.write('api/latest.yml', Buffer.from('new'), 'new-id', previous), /条件/)
    assert.deepEqual(calls, ['get-object', 'put-object'])
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('verifies the exact served bytes on retried requests, including length and HTTP errors', async () => {
  const { verifyFeedBytes } = require('./rollback-release.cjs')
  await withFeed({ 'latest.yml': Buffer.from('original') }, async (base) => {
    await verifyFeedBytes('xm/latest.yml', Buffer.from('original'), base)
    for (const text of ['original\n', 'origina', 'ORIGINAL']) {
      await assert.rejects(verifyFeedBytes('xm/latest.yml', Buffer.from(text), base), RollbackInputError)
    }
    await assert.rejects(verifyFeedBytes('xm/service-status.json', Buffer.from('absent'), base), RollbackInputError)
  })
})


test('never signs or refreshes an already covered legacy withdrawal and refuses bare or mixed versions', () => {
  const { prepareLegacyStatus } = require('./rollback-release.cjs')
  const destination = { site: 'xm', target: '0.2.26' }
  const current = { badVersions: ['0.2.27'], badVersionPlatforms: { '0.2.27': ['mac'] }, updatedAt: '2026-01-01T00:00:00.000Z' }
  assert.equal(prepareLegacyStatus(current, '0.2.27@mac ', true, destination), null)
  assert.equal(prepareLegacyStatus({ badVersions: ['0.2.27'] }, '0.2.27@mac ', true, destination), null)
  assert.deepEqual(prepareLegacyStatus(current, '0.2.27@mac 0.2.27@windows ', true, destination).badVersionPlatforms['0.2.27'], ['mac', 'windows'])
  assert.ok(prepareLegacyStatus(current, '0.2.27@mac ', false, destination))
  for (const invalid of ['0.2.27', '0.2.27@win', '0.2.27@mac 0.2.26@windows', '1.0.0@mac']) {
    assert.throws(() => prepareLegacyStatus(current, invalid, true, destination), RollbackInputError)
  }
})

test('checks the minimum version before returning protected in legacy and restored batch plans', async () => {
  const { prepareLegacyStatus } = require('./rollback-release.cjs')
  const prepare = (status, platform = 'mac') => prepareLegacyStatus(
    { badVersions: ['0.2.27'], ...status }, '0.2.27@' + platform, true, { site: 'xm', target: '0.2.26' },
  )
  for (const minimumVersion of ['', 1, 'new', '0.2.27-pre', null]) {
    assert.throws(() => prepare({ minimumVersion }), /最低版本/)
  }
  for (const minimumVersionPlatforms of [[], ['typo'], 'windows', null]) {
    assert.throws(() => prepare({ minimumVersion: '0.2.20', minimumVersionPlatforms }), /最低版本/)
  }
  assert.throws(() => prepare({ minimumVersionPlatforms: ['linux'] }), /最低版本/)
  assert.throws(() => prepare({ minimumVersion: '0.2.27' }), /最低版本/)
  assert.throws(() => prepare({ minimumVersion: '0.2.27', minimumVersionPlatforms: [' Mac-X64 '] }), /最低版本/)
  assert.equal(prepare({ minimumVersion: '0.2.26' }), null)
  const arm = { minimumVersion: '0.2.27', minimumVersionPlatforms: ['linux-arm64'] }
  assert.equal(prepare(arm, 'linux-x64'), null)
  assert.throws(() => prepare(arm, 'linux-arm64'), /最低版本/)

  const f = batchFixture()
  const key = 'xm/service-status.json'
  await f.run(['xm/mac'])
  f.writes.length = 0
  const status = { ...f.bodyOf(key), minimumVersion: '1.0.0', minimumVersionPlatforms: ['mac-arm64'] }
  f.record.statuses.xm = f.put(key, 'status-xm', JSON.stringify(status))
  await assert.rejects(f.run(['xm/mac']), /最低版本/)
  assert.deepEqual(f.writes, [])
})

test('checks the planned legacy target even when protected and distinguishes Linux packages', () => {
  const { prepareLegacyStatus } = require('./rollback-release.cjs')
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const step = workflow.jobs.rollback.steps.find((entry) => /Withdraw the live version/.test(String(entry.name)))
  const destination = { site: 'xm', target: '0.2.26' }
  const prepare = (scope) => prepareLegacyStatus({
    badVersions: ['0.2.26', '0.2.27'], badVersionPlatforms: { '0.2.26': [scope] },
  }, '0.2.27@linux-arm64', true, destination)
  assert.equal(prepare('linux-x64'), null)
  assert.throws(() => prepare('linux-arm64'), /0\.2\.26.*撤回/)
  assert.throws(() => prepare('linux'), /0\.2\.26.*撤回/)
  assert.equal(step.env.TARGET, '${{ steps.plan.outputs.target }}')
})


function runWithdrawStep({ sites, withdrawn = '', historyWithdrawn = '', live = null, historyLive = null, simulateSigning = false }) {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const job = workflow.jobs.rollback
  const step = job.steps.find((entry) => /Withdraw the live version/.test(String(entry.name)))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-withdraw-'))
  try {
    const bin = path.join(workspace, 'bin')
    const scripts = path.join(workspace, 'scripts')
    const electron = path.join(workspace, 'electron')
    const served = path.join(workspace, 'served')
    const uploaded = path.join(workspace, 'uploaded')
    for (const directory of [bin, scripts, electron, path.join(served, 'xingmang-manager'), path.join(served, 'xingmang-manager-api'), uploaded]) fs.mkdirSync(directory, { recursive: true })
    for (const name of ['rollback-release.cjs', 'service-status.cjs', 'service-status-signature.cjs', 'update-manifest-signature.cjs', 'update-release-utils.cjs', 'macos-artifact-names.cjs', 'linux-artifact-names.cjs', 'merge-macos-free-artifacts.cjs']) {
      fs.copyFileSync(path.join(root, 'scripts', name), path.join(scripts, name))
    }
    const signingEnv = {}
    if (simulateSigning) {
      // 缺签、错签走原检查，只模拟验签通过和签发时刻。实际 Bash 步骤不能吞掉警告。
      fs.writeFileSync(path.join(scripts, 'update-manifest-signature.cjs'), 'exports.readPinnedPublicKeys = () => []\n')
      fs.writeFileSync(path.join(scripts, 'service-status-signature.cjs'), `
const real = require(${JSON.stringify(require.resolve('./service-status-signature.cjs'))})
exports.inspectStatusSignature = (status, keys) => status[real.SIGNATURE_FIELD] === 'signed'
  ? 'signed' : real.inspectStatusSignature(status, keys)
if (require.main === module && process.argv[2] === 'sign') console.log('sign ' + process.argv[4])
`)
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      const pinned = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
      fs.writeFileSync(path.join(electron, 'update-package-signature.ts'), `// update-signing-keys:begin\nexport const keys = [\n  '${pinned}',\n]\n// update-signing-keys:end\n`)
      signingEnv.XINGMANG_UPDATE_SIGNING_KEY = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
    }
    if (live) fs.writeFileSync(path.join(served, 'xingmang-manager', 'service-status.json'), JSON.stringify(live))
    if (historyLive) fs.writeFileSync(path.join(served, 'xingmang-manager-api', 'service-status.json'), JSON.stringify(historyLive))
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
file=served/\${1#https://updates.example.test/}
if [ -f "$file" ]; then cp "$file" "$output"; printf 200; else printf 404; fi
`)
    // aws s3 cp <本地文件> s3://<桶>/<路径> …：照路径存一份，看传到了哪个目录。
    fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/bash
key=\${4#s3://*/}
mkdir -p uploaded/"$(dirname "$key")"
cp "$3" uploaded/"$key"
`)
    for (const name of ['curl', 'aws']) fs.chmodSync(path.join(bin, name), 0o755)
    const offlineWithdraw = `exec 2>&1
curl() { /bin/bash ./bin/curl "$@"; }
aws() { /bin/bash ./bin/aws "$@"; }
node() { "$TEST_NODE" "$@"; }
${step.run}`
    const result = spawnSync(planBash, ['-c', offlineWithdraw], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        PATH: process.platform === 'win32' ? path.resolve(path.dirname(planBash), '../usr/bin') : '/usr/bin:/bin',
        TEST_NODE: process.execPath.replaceAll('\\', '/'),
        NODE_PATH: path.join(root, 'node_modules'),
        HOME: workspace,
        RUNNER_TEMP: '.',
        ...job.env,
        R2_ACCOUNT_ID: 'account',
        R2_BUCKET: 'bucket',
        SITES: sites,
        PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
        API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
        WITHDRAWN: withdrawn,
        API_WITHDRAWN: historyWithdrawn,
        TARGET: '0.2.26',
        ...signingEnv,
      },
    })
    const files = {}
    for (const prefix of ['xingmang-manager', 'xingmang-manager-api']) {
      const file = path.join(uploaded, prefix, 'service-status.json')
      if (fs.existsSync(file)) files[prefix] = JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    return { status: result.status, log: result.stdout + result.stderr, files }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
}

test('shows the proposed withdrawal, rollout and minimum before signing without changing the action', planOnly, () => {
  const run = runWithdrawStep({
    sites: 'xm', withdrawn: '0.2.27@windows', simulateSigning: true,
    live: { badVersions: ['0.2.24'], rollout: { version: '0.2.27', percent: 35 }, minimumVersion: '0.2.25' },
  })
  assert.equal(run.status, 0, run.log)
  assert.match(run.log, /^sign .*xm\/service-status\.json/m)
  const summary = run.log.split(/^sign /m)[0]
  assert.match(summary, /撤回的版本：0\.2\.24、0\.2\.27.*Windows/)
  assert.match(summary, /分批放量：0\.2\.27.*35%/)
  assert.match(summary, /最低版本：0\.2\.25/)
  assert.match(summary, /^::warning::星芒站/m)
})

test('shows each legacy signature warning in the workflow log before signing, including a borrowed status', planOnly, () => {
  const both = runWithdrawStep({
    sites: 'xm api', withdrawn: '0.2.27@windows', historyWithdrawn: '0.2.27@mac', simulateSigning: true,
    live: {}, historyLive: { [SIGNATURE_FIELD]: 'invalid' },
  })
  assert.equal(both.status, 0, both.log)
  const beforeSigning = both.log.split(/^sign /m)[0]
  assert.match(beforeSigning, /^::warning::星芒站.*没有发布者签名/m)
  assert.match(beforeSigning, /^::warning::历史站.*发布者签名对不上/m)
  assert.match(both.log, /^sign .*xm\/service-status\.json\nsign .*api\/service-status\.json/m)
  const seeded = runWithdrawStep({
    sites: 'api', historyWithdrawn: '0.2.27@mac', simulateSigning: true, live: { [SIGNATURE_FIELD]: 'invalid' },
  })
  assert.equal(seeded.status, 0, seeded.log)
  assert.match(seeded.log, /^::warning::历史站.*星芒站.*发布者签名对不上.*\nsign .*api\/service-status\.json/m)
})

test('does not warn for valid or missing legacy status and still copies a signed seed', planOnly, () => {
  const covered = { badVersions: ['0.2.27'], [SIGNATURE_FIELD]: 'signed' }
  const both = runWithdrawStep({
    sites: 'xm api', withdrawn: '0.2.27@windows', historyWithdrawn: '0.2.27@mac', simulateSigning: true, live: covered,
  })
  assert.equal(both.status, 0, both.log)
  assert.doesNotMatch(both.log, /::warning::/)
  assert.deepEqual(Object.keys(both.files), ['xingmang-manager-api'])
  const blank = runWithdrawStep({ sites: 'api', historyWithdrawn: '0.2.27@mac', simulateSigning: true })
  assert.equal(blank.status, 0, blank.log)
  assert.doesNotMatch(blank.log, /::warning::/)
})

test('rejects a withdrawn legacy target before uploading either status, including a borrowed withdrawal', planOnly, () => {
  const live = { badVersions: ['0.2.26'], badVersionPlatforms: { '0.2.26': ['mac-arm64'] } }
  const result = runWithdrawStep({
    sites: 'xm api', withdrawn: '0.2.27@windows', historyWithdrawn: '0.2.27@mac', simulateSigning: true, live,
  })
  assert.notEqual(result.status, 0)
  assert.match(result.log, /0\.2\.26.*撤回/)
  assert.doesNotMatch(result.log, /^sign /m)
  assert.deepEqual(result.files, {})
})

test('each site withdraws the bad version in its own status file and a site with nothing to roll back is left alone', planOnly, () => {
  const live = { badVersions: ['0.2.5'], minimumVersion: '0.2.3' }
  const one = runWithdrawStep({ sites: 'xm api', withdrawn: '0.2.27@windows ', historyWithdrawn: ' ', live, historyLive: { badVersions: ['0.2.4'] } })
  assert.equal(one.status, 0, one.log)
  assert.deepEqual(one.files['xingmang-manager'].badVersions, ['0.2.5', '0.2.27'])
  assert.deepEqual(one.files['xingmang-manager'].badVersionPlatforms, { '0.2.27': ['windows'] })
  assert.equal(typeof one.files['xingmang-manager'][SIGNATURE_FIELD], 'string')
  assert.equal(one.files['xingmang-manager-api'], undefined)
  assert.match(one.log, /历史站没有要退回的平台，它的状态文件不动/)

  // 两边都退：各自叠在各自线上那份上，星芒站的最低版本不会抄到历史站去。
  const both = runWithdrawStep({ sites: 'xm api', withdrawn: '0.2.27@windows ', historyWithdrawn: '0.2.27@mac ', live, historyLive: { badVersions: ['0.2.4'] } })
  assert.equal(both.status, 0, both.log)
  assert.deepEqual(both.files['xingmang-manager'].badVersions, ['0.2.5', '0.2.27'])
  assert.deepEqual(both.files['xingmang-manager-api'].badVersions, ['0.2.4', '0.2.27'])
  assert.deepEqual(both.files['xingmang-manager-api'].badVersionPlatforms, { '0.2.27': ['mac'] })
  assert.equal(both.files['xingmang-manager-api'].minimumVersion, undefined)
  assert.equal(typeof both.files['xingmang-manager-api'][SIGNATURE_FIELD], 'string')

  // 历史站目录里还没有状态文件：照星芒站线上那份整份抄过来再撤；星芒站也没有才从空白开始。
  const seeded = runWithdrawStep({ sites: 'api', historyWithdrawn: '0.2.27@mac ', live })
  assert.equal(seeded.status, 0, seeded.log)
  assert.deepEqual(seeded.files['xingmang-manager-api'].badVersions, ['0.2.5', '0.2.27'])
  assert.equal(seeded.files['xingmang-manager-api'].minimumVersion, '0.2.3')
  assert.equal(seeded.files['xingmang-manager'], undefined)
  assert.match(seeded.log, /历史站线上还没有状态文件，照星芒站线上那份抄一份再撤/)
  const blank = runWithdrawStep({ sites: 'api', historyWithdrawn: '0.2.27@windows ' })
  assert.equal(blank.status, 0, blank.log)
  assert.deepEqual(blank.files['xingmang-manager-api'].badVersions, ['0.2.27'])
})

test('the rollback picks the site from its own input, defaulting to both', posixOnly, () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'rollback-release.yml'), 'utf8'))
  const { site } = workflow.on.workflow_dispatch.inputs
  assert.equal(site.type, 'choice')
  assert.equal(site.default, 'both: 两套包都退（平时选这个）')
  assert.deepEqual(site.options.map((option) => option.split(':')[0]), ['both', 'xm', 'api'])
  assert.equal(workflow.jobs.rollback.env.API_OBJECT_PREFIX, 'xingmang-manager-api')
  const feed = workflow.jobs.rollback.steps.find((entry) => entry.id === 'feed')
  const run = (choice) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-feed-'))
    try {
      const output = path.join(workspace, 'output')
      const result = spawnSync('/bin/bash', ['-c', feed.run], {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: workspace, GITHUB_OUTPUT: output, SITE_CHOICE: choice },
      })
      return { status: result.status, log: result.stdout + result.stderr, outputs: fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '' }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  }
  const both = run(site.default)
  assert.equal(both.status, 0, both.log)
  assert.match(both.outputs, /^sites=xm api$/m)
  assert.match(both.outputs, /^base=https:\/\/[^\n]+\/xingmang-manager$/m)
  assert.match(both.outputs, /^api_base=https:\/\/[^\n]+\/xingmang-manager-api$/m)
  assert.match(run('api: 只退历史站那套包').outputs, /^sites=api$/m)
  const typo = run('all')
  assert.notEqual(typo.status, 0)
  assert.match(typo.log, /::error::看不懂要退哪套包（all）/)
  assert.equal(typo.outputs, '')
})
