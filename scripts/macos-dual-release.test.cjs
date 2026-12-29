const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { gzipSync } = require('node:zlib')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { buildReleasePlan } = require('./release-sites.cjs')
const { resolveVerifyTarget } = require('./verify-update-feed.cjs')
const { parseLatestMetadata, verifyRemoteFeed } = require('./update-release-utils.cjs')
const { assertMacosReleaseManifest } = require('./merge-macos-free-artifacts.cjs')

const fingerprint = 'AB'.repeat(20)
const manifest = 'latest-mac.yml'
const url = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
const developerUrl = url + 'developer-id/'

test('both the publishing and frozen archive paths require the verified Developer ID build before signing', () => {
  const { jobs } = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8'))
  const build = jobs['macos-build']
  const steps = build.steps
  const sign = steps.findIndex(step => step.run === 'node scripts/macos-notarize-build.cjs')
  const cleanup = steps.findIndex(step => step.run === 'node scripts/macos-notary-cleanup.cjs')
  assert.ok(sign > steps.findIndex(step => step.run?.includes('macos-release-keychain.cjs --release')))
  assert.ok(cleanup > sign && steps[cleanup].if.includes('always()'))
  assert.equal(steps.filter(step => /secrets\.XINGMANG_MAC_(DEVELOPER_ID|NOTARY)/.test(JSON.stringify(step))).length, 1)
  assert.ok(steps.findIndex(step => step.with?.name?.startsWith('macos-developer-id-')) > cleanup)
  for (const job of [jobs.publish, jobs.archive]) {
    const download = job.steps.findIndex(step => step.with?.path === 'release-artifacts-developer-id')
    const check = job.steps.findIndex(step => step.run?.includes('macos-dual-release.cjs check'))
    const signing = job.steps.findIndex(step => step.run?.includes('sign --manifest "release-artifacts-developer-id/latest-mac.yml" --site xm'))
    const verify = job.steps.findIndex(step => step.run?.includes('xm_developer_id_sha256='))
    assert.ok(download >= 0 && check > download && signing > check && verify > signing)
    assert.match(job.steps[check].run, /buildReleasePlan/)
    assert.ok(verify < job.steps.findIndex(step => /Upload the installers|Archive and verify/.test(step.name)))
  }
  const publish = jobs.publish.steps
  for (const title of ['Upload the installers', 'Verify the uploaded files', 'Publish the update manifests']) {
    const step = publish.find(s => s.name?.startsWith(title))
    assert.match(step.run, /release-artifacts-developer-id/)
    assert.match(step.run, /developer-id\b/)
  }
  const attachments = publish.find(step => step.run?.includes('gh release create'))
  assert.match(attachments.run, /release-artifacts-developer-id\/\*\.dmg/)
  assert.ok(jobs['cos-sync'].steps.some(step => step.with?.path === 'release-artifacts' && step.with?.name?.includes('macos-developer-id-')))
  assert.ok(jobs.attest.steps.some(step => step.with?.['subject-path']?.includes('release-artifacts-developer-id/*.zip')))
})

function candidate(t, version, label) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mac-pair-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const files = ARCHITECTURES.map(arch => {
    const { zip, dmg, blockmap } = releaseArtifactNames(version, arch)
    const contents = Buffer.from(label + arch)
    fs.writeFileSync(path.join(directory, zip), contents)
    fs.writeFileSync(path.join(directory, dmg), label + ' image ' + arch)
    fs.writeFileSync(path.join(directory, blockmap), gzipSync(JSON.stringify({
      version: '2', files: [{ name: 'file', offset: 0, sizes: [contents.length], checksums: ['YWJjZA=='] }],
    })))
    return { url: zip, size: contents.length, sha512: createHash('sha512').update(contents).digest('base64') }
  })
  const document = { version, files, path: files[0].url, sha512: files[0].sha512, releaseNotes: '同一版说明' }
  fs.writeFileSync(path.join(directory, manifest), YAML.stringify(document))
  return directory
}

function read(directory) {
  return fs.readFileSync(path.join(directory, manifest), 'utf8')
}

test('xm Mac releases require both identities starting with 1.0 and for the frozen rollback archive only', () => {
  for (const version of ['1.0.0-rc.1', '1.0.0', '1.0.1', '2.0.0']) {
    for (const platform of ['macos', 'both', 'all']) assert.equal(buildReleasePlan(version, platform).developer_id, true)
    for (const platform of ['windows', 'linux']) assert.equal(buildReleasePlan(version, platform).developer_id, false)
  }
  assert.equal(buildReleasePlan('0.2.28', 'both', true).developer_id, true)
  assert.equal(buildReleasePlan('0.2.28', 'both').developer_id, false)
  assert.equal(buildReleasePlan('0.2.27', 'macos').developer_id, false)
})

test('the official mirror verifier cannot fall back to the original directory or the history site', () => {
  const args = ['--platform=macos', '--site=xm']
  assert.equal(resolveVerifyTarget(args, {}, '1.0.0').baseUrl, url)
  assert.equal(resolveVerifyTarget([...args, '--developer-id'], {}, '1.0.0').baseUrl, developerUrl)
  for (const bad of [['--site=api', '--platform=macos'], ['--site=xm', '--platform=windows'], [...args, url]]) {
    assert.throws(() => resolveVerifyTarget([...bad, '--developer-id'], {}, '1.0.0'))
  }
})

test('a line marker alone must never turn a self-signed manifest into a Developer ID update', t => {
  const classic = candidate(t, '1.0.0', 'classic')
  const doc = YAML.parse(read(classic))
  for (const marker of [null, '', 'abc', fingerprint]) {
    assert.throws(() => assertMacosReleaseManifest({ ...doc, xingmangDeveloperIdSha1: marker }, { requireSignatures: false }))
  }
})

test('a Mac release needs the frozen signed rollback with the identical Developer ID identity', async t => {
  const { checkRecovery, prepareDeveloperId } = require('./macos-dual-release.cjs')
  const directory = candidate(t, '0.2.28', 'rollback')
  const file = path.join(directory, manifest)
  fs.writeFileSync(file, YAML.stringify({ ...YAML.parse(read(directory)), minimumSystemVersion: '22.0.0' }))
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
  for (const version of ['1.0.0', '1.0.1']) {
    const classic = candidate(t, version, 'classic')
    const official = candidate(t, version, 'official')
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

test('each missing Mac asset stops both feeds before publishing, including non-ZIP downloads', async t => {
  const { prepareDeveloperId, checkPair } = require('./macos-dual-release.cjs')
  const version = '1.0.0'
  const classic = candidate(t, version, 'classic')
  const official = candidate(t, version, 'official')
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
  const duplicate = candidate(t, version, 'classic')
  await prepareDeveloperId(duplicate, version, fingerprint)
  await assert.rejects(checkPair(classic, duplicate, version), /相同/)
  const doc = YAML.parse(read(official))
  fs.writeFileSync(path.join(official, manifest), YAML.stringify({ ...doc, releaseNotes: '另一版说明' }))
  await assert.rejects(checkPair(classic, official, version), /说明/)
})
