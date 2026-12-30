const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { gunzipSync, gzipSync } = require('node:zlib')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { parseLatestMetadata, verifyRemoteFeed } = require('./update-release-utils.cjs')
const { assertMacosReleaseManifest } = require('./merge-macos-free-artifacts.cjs')

const fingerprint = 'AB'.repeat(20)
const manifest = 'latest-mac.yml'
const url = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
const developerUrl = url + 'developer-id/'

test('the Mac builder runs the client channel check on final packages before any upload', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8'))
  const steps = workflow.jobs['macos-build'].steps
  const index = steps.findIndex(step => step.run?.includes('macos-dual-release.cjs prepare'))
  const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'))
  assert.ok(index >= 0 && index < upload)
  const commands = steps[index].run.trim().split('\n')
  assert.equal(commands[0], 'set -euo pipefail')
  assert.equal(commands.at(-1), 'node scripts/macos-dual-release.cjs identify')
  assert.equal(steps[index].if, steps[upload].if)
  assert.deepEqual(Object.keys(steps[index].env), ['PACKAGE_VERSION'])
  assert.ok(!steps[index]['continue-on-error'])
})

test('the frozen Mac archive checks both channels before storing the fifth manifest', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8')
  const archive = workflow.slice(workflow.indexOf('\n  archive:'), workflow.indexOf('\n  cos-sync:'))
  const check = archive.indexOf('macos-dual-release.cjs check')
  const store = archive.indexOf('release-archive.cjs')
  assert.ok(check >= 0 && check < store, 'both sets of Mac artifacts must be verified before archiving')
})

async function candidate(t, version, label) {
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mac-pair-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  for (const arch of ARCHITECTURES) {
    // Long enough to be split into several blocks, and the same size on every line and chip.
    const { zip, blockmap } = releaseArtifactNames(version, arch)
    const contents = Buffer.concat(Array.from({ length: 4000 }, (_, index) => createHash('sha256').update(label + arch + index).digest()))
    fs.writeFileSync(path.join(directory, zip), contents)
    await buildBlockMap(path.join(directory, zip), 'gzip', path.join(directory, blockmap))
  }
  const files = ARCHITECTURES.map(arch => {
    const { zip, dmg } = releaseArtifactNames(version, arch)
    const contents = fs.readFileSync(path.join(directory, zip))
    fs.writeFileSync(path.join(directory, dmg), label + ' image ' + arch)
    return { url: zip, size: contents.length, sha512: createHash('sha512').update(contents).digest('base64') }
  })
  const document = {
    version, minimumSystemVersion: '22.0.0',
    files, path: files[0].url, sha512: files[0].sha512, releaseNotes: '同一版说明',
  }
  fs.writeFileSync(path.join(directory, manifest), YAML.stringify(document))
  return directory
}

function read(directory) {
  return fs.readFileSync(path.join(directory, manifest), 'utf8')
}

test('the client must recognize every chip and format, including when the two releases are reversed', async t => {
  const { identifyChannels, prepareDeveloperId } = require('./macos-dual-release.cjs')
  const version = '0.2.28'
  const classic = await candidate(t, version, 'classic')
  const official = await candidate(t, version, 'official')
  await prepareDeveloperId(official, version, fingerprint)
  const expected = new Map()
  for (const arch of ARCHITECTURES) {
    for (const kind of ['zip', 'dmg']) {
      expected.set(path.join(classic, releaseArtifactNames(version, arch)[kind]), { kind: 'free' })
      expected.set(path.join(official, developerIdArtifactNames(version, arch)[kind]), { kind: 'developer-id', certificateSha1: fingerprint })
    }
  }
  const calls = []
  const readChannel = async file => {
    calls.push(file)
    return expected.get(file)
  }
  await identifyChannels(classic, official, version, readChannel)
  assert.deepEqual(calls.sort(), [...expected.keys()].sort())
  const free = { kind: 'free' }
  const signed = { kind: 'developer-id', certificateSha1: fingerprint }
  await assert.rejects(identifyChannels(classic, official, version,
    async file => expected.get(file).kind === 'free' ? signed : free), /签名线路/)
  for (const [target, valid] of expected) {
    for (const wrong of [null, valid.kind === 'free' ? signed : free, { ...signed, certificateSha1: 'CD'.repeat(20) }]) {
      await assert.rejects(identifyChannels(classic, official, version,
        async file => file === target ? wrong : expected.get(file)), /签名线路/)
    }
  }
})

test('a line marker alone must never turn a self-signed manifest into a Developer ID update', async t => {
  const classic = await candidate(t, '0.2.28', 'classic')
  const doc = YAML.parse(read(classic))
  for (const marker of [null, '', 'abc', fingerprint]) {
    assert.throws(() => assertMacosReleaseManifest({ ...doc, xingmangDeveloperIdSha1: marker }, { requireSignatures: false }))
  }
})

test('a Mac release needs the frozen signed rollback with the identical Developer ID identity', async t => {
  const { checkRecovery, prepareDeveloperId } = require('./macos-dual-release.cjs')
  const directory = await candidate(t, '0.2.28', 'rollback')
  await prepareDeveloperId(directory, '0.2.28', fingerprint)
  const current = { version: '1.0.0', xingmangDeveloperIdSha1: fingerprint }
  const rollback = read(directory)
  const verified = []
  const verifySignature = text => verified.push(text)
  const verifyAssets = async options => verified.push(options)
  await checkRecovery(current, rollback, { verifySignature, verifyAssets })
  assert.equal(verified[0], rollback)
  assert.equal(verified[1].baseUrl, developerUrl)
  assert.equal(verified[1].metadataText, rollback)
  await assert.rejects(checkRecovery(current, rollback, { verifySignature() { throw new Error('unsigned') }, verifyAssets }), /unsigned/)
  await assert.rejects(checkRecovery(current, rollback, { verifySignature, async verifyAssets() { throw new Error('missing') } }), /missing/)
  await assert.rejects(checkRecovery({ ...current, xingmangDeveloperIdSha1: 'CD'.repeat(20) }, rollback, { verifySignature, verifyAssets }), /证书/)
  await assert.rejects(checkRecovery(current, rollback.replaceAll('0.2.28', '0.2.27'), { verifySignature, verifyAssets }), /回退/)
})

test('the two Mac feeds stay disjoint across two releases, including the manifests read back from storage', async t => {
  const { prepareDeveloperId, checkPair } = require('./macos-dual-release.cjs')
  for (const version of ['0.2.27', '0.2.28']) {
    const classic = await candidate(t, version, 'classic')
    const official = await candidate(t, version, 'official')
    const original = read(classic)
    await prepareDeveloperId(official, version, fingerprint)
    await checkPair(classic, official, version)
    assert.equal(read(classic), original)
    const metadata = parseLatestMetadata(read(official), manifest)
    assert.equal(metadata.xingmangDeveloperIdSha1, fingerprint)
    assert.deepEqual(metadata.files.map(file => file.rawUrl), ARCHITECTURES.map(arch => developerIdArtifactNames(version, arch).zip))
    for (const [baseUrl, own, other] of [[url, classic, official], [developerUrl, official, classic]]) {
      function response(dir, request) {
        assert.ok(request.startsWith(baseUrl))
        const bytes = fs.readFileSync(path.join(dir, request.slice(baseUrl.length)))
        return Object.defineProperty(new Response(bytes), 'url', { value: request })
      }
      const stub = t.mock.method(globalThis, 'fetch', async request => response(own, request))
      const options = { baseUrl, platform: 'macos', verifyAssets: true }
      const result = await verifyRemoteFeed(options)
      assert.equal(result.mac.metadata.version, version)
      stub.mock.mockImplementation(async request => response(other, request))
      await assert.rejects(verifyRemoteFeed(options), /线路/)
      stub.mock.restore()
    }
  }
})

test('a valid index taken from the other chip, the other line or an older build of the same size is refused', async t => {
  const { prepareDeveloperId, checkPair } = require('./macos-dual-release.cjs')
  const version = '0.2.28'
  const classic = await candidate(t, version, 'classic')
  const official = await candidate(t, version, 'official')
  await prepareDeveloperId(official, version, fingerprint)
  const own = developerIdArtifactNames(version, 'arm64').blockmap
  const file = path.join(official, own)
  const original = fs.readFileSync(file)
  const cut = JSON.parse(gunzipSync(original).toString('utf8'))
  assert.ok(cut.files[0].sizes.length > 1)
  cut.files[0].sizes.pop()
  cut.files[0].checksums.pop()
  const second = JSON.parse(gunzipSync(original).toString('utf8'))
  second.files.push(second.files[0])
  for (const wrong of [
    fs.readFileSync(path.join(official, developerIdArtifactNames(version, 'x64').blockmap)),
    fs.readFileSync(path.join(classic, releaseArtifactNames(version, 'arm64').blockmap)),
    gzipSync(JSON.stringify(cut)),
    gzipSync(JSON.stringify(second)),
  ]) {
    fs.writeFileSync(file, wrong)
    await assert.rejects(checkPair(classic, official, version), error => error.message === own + ' 不是这份更新包的差分索引')
  }
  fs.writeFileSync(file, original)
  await checkPair(classic, official, version)
})

test('each missing Mac asset stops both feeds before publishing, including non-ZIP downloads', async t => {
  const { prepareDeveloperId, checkPair } = require('./macos-dual-release.cjs')
  const version = '0.2.28'
  const classic = await candidate(t, version, 'classic')
  const official = await candidate(t, version, 'official')
  await prepareDeveloperId(official, version, fingerprint)
  for (const dir of [classic, official]) {
    for (const file of fs.readdirSync(dir)) {
      const target = path.join(dir, file)
      fs.renameSync(target, target + '.missing')
      await assert.rejects(checkPair(classic, official, version))
      fs.renameSync(target + '.missing', target)
    }
  }
  await assert.rejects(checkPair(official, classic, version))
  await assert.rejects(checkPair(classic, official, '1.0.1'))
  const duplicate = await candidate(t, version, 'classic')
  await prepareDeveloperId(duplicate, version, fingerprint)
  await assert.rejects(checkPair(classic, duplicate, version), /相同/)
  const doc = YAML.parse(read(official))
  fs.writeFileSync(path.join(official, manifest), YAML.stringify({ ...doc, releaseNotes: '另一版说明' }))
  await assert.rejects(checkPair(classic, official, version), /说明/)
})
