const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {
  FEED_URL, RETIRED_FEED_URLS, ASSET_HOSTS, LATEST_KEY, CONTENT_TYPE, VERIFICATION, MIN_PACKAGE_BYTES,
  packageSourceUrl, packageKey, validateHop, releaseVersion, parseSums, validateLatest, followRedirects, resolveAssetUrl, darwinOpenCodeRequirement, requestHead, inspectPackage,
  synchronizeOpenCode, createRuntimeDependencies, safeOpenCodeSyncFailure,
} = require('./sync-opencode-cos.cjs')
const { safeSyncFailure } = require('./cos-sync-utils.cjs')
const { LICENSE_CONTENT_TYPE, licenseKey, readLicenseFiles } = require('./cos-license-files.cjs')

const ASSET = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc'

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

const [RETIRED_TAURI_FEED_URL, RETIRED_UPDATER_FEED_URL] = RETIRED_FEED_URLS
const MAC_PACKAGES = ['opencode-desktop-mac-arm64.app.tar.gz', 'opencode-desktop-mac-x64.app.tar.gz']

/**
 * SHA256SUMS as OpenCode's publish-github-release.sh writes it (sha256sum of every asset; 2.4.5
 * has 27 lines). The Mac packages carry the digest the mock download reports for that version.
 */
function sums(version, files = MAC_PACKAGES) {
  return [
    `${sha256('cli')}  opencode-darwin-arm64.zip`,
    ...files.map(function (file) { return `${sha256(`v${version}/${file}`)}  ${file}` }),
    `${sha256('dmg')}  opencode-desktop-mac-arm64.dmg`,
    `${sha256('zip')}  opencode-desktop-mac-arm64.zip`,
    `${sha256('exe')}  opencode-desktop-win-x64.exe`,
    '',
  ].join('\n')
}

function taggedSums(version) {
  return `https://github.com/anomalyco/opencode/releases/download/v${version}/SHA256SUMS`
}

function assetFor(url) {
  return `${ASSET}?name=${encodeURIComponent(new URL(url).pathname.split('/').slice(-2).join('/'))}&sig=SECRET-SIGNATURE`
}

function createFixture() {
  const fixture = {
    version: '1.18.34',
    bundleVersion: null,
    redirects: new Map(),
    latest: null,
    objects: new Map(),
    publications: [],
    pointers: [],
    downloads: [],
    heads: [],
    inspections: [],
    removedFiles: [],
    removed: [],
    reads: 0,
  }
  fixture.dependencies = {
    async requestHead(url) {
      fixture.heads.push(url)
      if (fixture.redirects.has(url)) return fixture.redirects.get(url)
      // What GitHub does: the latest-release address names the tag, which then names the asset.
      if (url === FEED_URL) return { status: 302, location: new URL(taggedSums(fixture.version)).pathname }
      return { status: 302, location: assetFor(url) }
    },
    async fetchText(input) {
      assert.match(input.url, /SHA256SUMS/)
      assert.deepEqual(input.allowedHosts, ASSET_HOSTS)
      return fixture.sums ?? sums(fixture.version)
    },
    async downloadResource(input) {
      fixture.downloads.push(clone({ ...input, onProgress: undefined }))
      const name = new URL(input.url).searchParams.get('name')
      return { bytes: MIN_PACKAGE_BYTES + 140 * 1024 * 1024 + name.length, sha256: sha256(name), etag: '"github"' }
    },
    async inspectPackage(filePath, workDirectory, machine) {
      fixture.inspections.push({ filePath, machine })
      if (fixture.inspectionError) throw new Error('codesign SECRET-PATH')
      return { version: fixture.bundleVersion || fixture.version, bundleIdentifier: 'ai.opencode.desktop', minimumSystemVersion: '12.0' }
    },
    async removeFile(filePath) { fixture.removedFiles.push(filePath) },
    // The texts the sync really ships: scripts/cos-licenses/opencode-desktop/.
    readLicenseFiles() { return readLicenseFiles('opencode-desktop') },
    async createWorkDirectory() { return path.resolve(os.tmpdir(), 'mock-opencode-cos') },
    async removeWorkDirectory(directory) { fixture.removed.push(directory) },
  }
  fixture.store = {
    async readJson(key) {
      assert.equal(key, LATEST_KEY)
      fixture.reads += 1
      return clone(fixture.readOverride ? fixture.readOverride(fixture.reads) : fixture.latest)
    },
    async inspect(key) { return clone(fixture.objects.get(key) || null) },
    publicUrl(key) { return `https://mock-bucket.cos.ap-shanghai.myqcloud.com/${key}` },
    async publishFile(key, filePath, input) {
      fixture.publications.push({ key, filePath, ...input, onProgress: undefined })
      if (fixture.publicationError) throw new Error('PRIMARY-SECRET signed URL')
      const existing = fixture.objects.get(key)
      if (existing && existing.sha256 !== input.expectedSha256) throw new Error('Mock immutable object conflict')
      const result = { key, bytes: input.expectedBytes, sha256: input.expectedSha256, contentType: input.contentType, etag: existing?.etag || `"cos-${input.expectedSha256.slice(0, 16)}"` }
      fixture.objects.set(key, result)
      return result
    },
    async publishJson(key, value, input) {
      assert.equal(key, LATEST_KEY)
      assert.equal(input.overwrite, true)
      assert.match(input.cacheControl, /no-cache/)
      fixture.pointers.push(clone(value))
      fixture.latest = clone(value)
      return { key }
    },
  }
  fixture.run = function (extra = {}) {
    return synchronizeOpenCode({ store: fixture.store, dependencies: fixture.dependencies, now: function () { return '2026-10-14T16:00:00.000Z' }, ...extra })
  }
  return fixture
}

test('the version is the one tag GitHub\'s latest-release redirect names', () => {
  assert.equal(releaseVersion([FEED_URL, taggedSums('2.4.5')]), '2.4.5')
  assert.equal(releaseVersion([FEED_URL, taggedSums('2.4.5'), taggedSums('2.4.5')]), '2.4.5')
  for (const hops of [
    [FEED_URL],
    [FEED_URL, taggedSums('2.4.5'), taggedSums('2.4.4')],
    [FEED_URL, 'https://github.com/anomalyco/opencode/releases/download/v2.4.5/latest-mac.yml'],
    [FEED_URL, 'https://github.com/anomalyco/opencode/releases/download/2.4.5/SHA256SUMS'],
    [FEED_URL, 'https://github.com/anomalyco/opencode/releases/download/v2.4.5-beta.1/SHA256SUMS'],
    [FEED_URL, 'https://github.com/anomalyco/opencode/releases/download/v2.4.5/sub/SHA256SUMS'],
    [FEED_URL, 'https://github.com/someone/else/releases/download/v2.4.5/SHA256SUMS'],
    [FEED_URL, `https://release-assets.githubusercontent.com${new URL(taggedSums('2.4.5')).pathname}`],
  ]) {
    assert.throws(() => releaseVersion(hops), (error) => /版本号/.test(error.message) && safeSyncFailure(error).code === 'metadata-invalid')
  }
})

test('SHA256SUMS must list each Mac chip\'s package exactly once, and only those lines count', () => {
  const arm64 = sha256('v2.4.5/opencode-desktop-mac-arm64.app.tar.gz')
  const x64 = sha256('v2.4.5/opencode-desktop-mac-x64.app.tar.gz')
  assert.deepEqual(parseSums(sums('2.4.5')), { 'macos-arm64': arm64, 'macos-x64': x64 })
  assert.deepEqual(parseSums(sums('2.4.5').replace(/\n/g, '\r\n')), { 'macos-arm64': arm64, 'macos-x64': x64 })
  // shasum and sha256sum in binary mode mark the name with "*".
  assert.deepEqual(parseSums(sums('2.4.5').replace('  opencode-desktop-mac-x64', ' *opencode-desktop-mac-x64')), { 'macos-arm64': arm64, 'macos-x64': x64 })
  assert.deepEqual(parseSums(`# checksums\n${sums('2.4.5')}junk line\n`), { 'macos-arm64': arm64, 'macos-x64': x64 })
  for (const value of [
    sums('2.4.5', ['opencode-desktop-mac-arm64.app.tar.gz']),
    sums('2.4.5', ['opencode-desktop-mac-arm64.zip', 'opencode-desktop-mac-x64.zip']),
    sums('2.4.5', [...MAC_PACKAGES, 'opencode-desktop-mac-x64.app.tar.gz']),
    sums('2.4.5').replace(arm64, arm64.toUpperCase()),
    sums('2.4.5').replace(arm64, arm64.slice(1)),
    sums('2.4.5').replace('  opencode-desktop-mac-arm64.app.tar.gz', '  sub/opencode-desktop-mac-arm64.app.tar.gz'),
    '',
    { 'opencode-desktop-mac-arm64.app.tar.gz': arm64 },
  ]) {
    assert.throws(() => parseSums(value), (error) => /SHA256SUMS/.test(error.message) && safeSyncFailure(error).code === 'metadata-invalid')
  }
  assert.equal(packageSourceUrl('2.4.5', 'macos-arm64'), 'https://github.com/anomalyco/opencode/releases/download/v2.4.5/opencode-desktop-mac-arm64.app.tar.gz')
  assert.equal(packageKey('macos-x64', 'b'.repeat(64)), `xingmang/offline/opencode/macos-x64/sha256-${'b'.repeat(64)}/opencode-desktop-mac-x64.app.tar.gz`)
})

test('every hop stays on this repository\'s release paths or GitHub\'s asset hosts', async () => {
  assert.equal(validateHop(FEED_URL).href, FEED_URL)
  assert.equal(validateHop(assetFor(FEED_URL)).hostname, 'release-assets.githubusercontent.com')
  assert.equal(validateHop('https://objects.githubusercontent.com/x?sig=1').hostname, 'objects.githubusercontent.com')
  for (const value of [
    'http://github.com/anomalyco/opencode/releases/latest/download/latest.json',
    'https://github.com/evil/opencode/releases/latest/download/latest.json',
    'https://github.com/anomalyco/opencode/releases/latest/download/latest.json?x=1',
    'https://github.com:8443/anomalyco/opencode/releases/latest/download/latest.json',
    'https://user@github.com/anomalyco/opencode/releases/latest/download/latest.json',
    'https://evil.invalid/opencode.tar.gz',
    'not a url',
  ]) assert.throws(() => validateHop(value))

  const fixture = createFixture()
  assert.deepEqual(await followRedirects(FEED_URL, fixture.dependencies), { assetUrl: assetFor(taggedSums('1.18.34')), hops: [FEED_URL, taggedSums('1.18.34')] })
  assert.equal(await resolveAssetUrl(packageSourceUrl('1.18.34', 'macos-arm64'), fixture.dependencies), assetFor(packageSourceUrl('1.18.34', 'macos-arm64')))

  fixture.redirects.set(FEED_URL, { status: 302, location: 'https://evil.invalid/latest.json' })
  await assert.rejects(resolveAssetUrl(FEED_URL, fixture.dependencies), /不认识的地址/)
  fixture.redirects.set(FEED_URL, { status: 200 })
  await assert.rejects(resolveAssetUrl(FEED_URL, fixture.dependencies), /HTTP 200/)
  fixture.redirects.set(FEED_URL, { status: 302, location: FEED_URL })
  await assert.rejects(resolveAssetUrl(FEED_URL, fixture.dependencies), /循环/)
  assert.throws(() => requestHead('https://evil.invalid/x'), /不认识的地址/)
})

test('the first run uploads both verified packages under their digests, then writes the pointer last', async () => {
  const fixture = createFixture()
  const result = await fixture.run()
  assert.equal(result.changed, true)
  assert.equal(fixture.publications.length, 3)
  for (const publication of fixture.publications.slice(0, 2)) {
    assert.equal(publication.contentType, CONTENT_TYPE)
    assert.match(publication.cacheControl, /immutable/)
  }
  // The MIT text goes up once both packages are in, before the pointer (D98).
  const [text] = await readLicenseFiles('opencode-desktop')
  const licenseObject = licenseKey('xingmang/offline/opencode', text.sha256, 'LICENSE.txt')
  assert.deepEqual([fixture.publications[2].key, fixture.publications[2].contentType, fixture.publications[2].expectedSha256, fixture.publications[2].cacheControl],
    [licenseObject, LICENSE_CONTENT_TYPE, text.sha256, 'public, max-age=31536000, immutable'])
  assert.deepEqual(fixture.inspections.map(function (inspection) { return inspection.machine }), ['arm64', 'x86_64'])
  for (const download of fixture.downloads) {
    assert.deepEqual(download.allowedHosts, ASSET_HOSTS)
    assert.equal(new URL(download.url).hostname, 'release-assets.githubusercontent.com')
  }
  assert.equal(fixture.pointers.length, 1)
  const manifest = fixture.latest
  assert.equal(manifest.version, '1.18.34')
  assert.deepEqual(manifest.source, { feedUrl: FEED_URL })
  const name = 'v1.18.34/opencode-desktop-mac-arm64.app.tar.gz'
  const key = packageKey('macos-arm64', sha256(name))
  assert.deepEqual(manifest.files[0], {
    platformId: 'macos-arm64', platform: 'macos', architecture: 'arm64', kind: 'app-archive', format: 'tar.gz',
    fileName: 'opencode-desktop-mac-arm64.app.tar.gz', type: CONTENT_TYPE, verification: VERIFICATION, version: '1.18.34',
    key, url: fixture.store.publicUrl(key), size: MIN_PACKAGE_BYTES + 140 * 1024 * 1024 + name.length, sha256: sha256(name),
    sourceUrl: packageSourceUrl('1.18.34', 'macos-arm64'), cosEtag: `"cos-${sha256(name).slice(0, 16)}"`,
  })
  assert.equal(manifest.files[1].platformId, 'macos-x64')
  assert.deepEqual(manifest.license, { spdx: 'MIT', files: [{ fileName: 'LICENSE.txt', key: licenseObject, url: fixture.store.publicUrl(licenseObject),
    bytes: text.bytes, sha256: text.sha256, contentType: LICENSE_CONTENT_TYPE, cosEtag: `"cos-${text.sha256.slice(0, 16)}"` }] })
  assert.equal(validateLatest(manifest, fixture.store.publicUrl), manifest)
  assert.doesNotMatch(JSON.stringify(manifest), /SECRET-SIGNATURE/)
  assert.equal(fixture.removed.length, 1)
  assert.equal(fixture.removedFiles.length, 2)
})

test('an unchanged release with intact objects means no download and no write; a new or damaged one is uploaded', async () => {
  const fixture = createFixture()
  await fixture.run()
  const unchanged = await fixture.run()
  assert.equal(unchanged.changed, false)
  assert.equal(fixture.downloads.length, 2)
  assert.equal(fixture.pointers.length, 1)

  const key = fixture.latest.files[1].key
  fixture.objects.set(key, { ...fixture.objects.get(key), etag: '"replaced-by-hand"' })
  const repaired = await fixture.run()
  assert.equal(repaired.changed, true)
  assert.equal(fixture.downloads.length, 4)

  fixture.version = '1.18.35'
  const next = await fixture.run()
  assert.equal(next.changed, true)
  assert.equal(fixture.latest.version, '1.18.35')
  assert.equal(fixture.pointers.length, 3)
})

test('a pointer from before the license field gains the text without downloading the packages again', async () => {
  const fixture = createFixture()
  await fixture.run()
  // What the bucket held before D98: both packages and a pointer without the license text.
  const before = clone(fixture.latest)
  delete fixture.latest.license
  fixture.latest.source.feedUrl = RETIRED_TAURI_FEED_URL
  for (const key of [...fixture.objects.keys()]) if (key.includes('/licenses/')) fixture.objects.delete(key)
  fixture.publications.length = 0
  const events = []
  const result = await fixture.run({ now: function () { return '2026-10-14T22:00:00.000Z' }, progress: (event) => events.push(event) })
  assert.equal(result.changed, true)
  assert.equal(fixture.downloads.length, 2)
  assert.equal(fixture.inspections.length, 2)
  // No package to unpack, so no temporary directory either.
  assert.equal(events.some((event) => event.stage === 'prepare-temp'), false)
  assert.deepEqual(fixture.publications.map(function (publication) { return publication.key }), [before.license.files[0].key])
  assert.equal(fixture.pointers.length, 2)
  assert.deepEqual(fixture.latest, { ...before, generatedAt: '2026-10-14T22:00:00.000Z' })

  const unchanged = await fixture.run()
  assert.equal(unchanged.changed, false)
  assert.equal(fixture.pointers.length, 2)
  assert.equal(fixture.publications.length, 1)
})

test('a checkout without the license text fails before anything is downloaded', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-license-missing-'))
  try {
    const fixture = createFixture()
    fixture.dependencies.readLicenseFiles = function () { return readLicenseFiles('opencode-desktop', directory) }
    await assert.rejects(fixture.run(), (error) => {
      assert.deepEqual(safeOpenCodeSyncFailure(error), { stage: 'read-license', latestState: 'not-written-by-this-run', failure: { code: 'license-unreadable' } })
      return true
    })
    assert.equal(fixture.downloads.length, 0)
    assert.equal(fixture.publications.length, 0)
    assert.equal(fixture.pointers.length, 0)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('a pointer written under either retired feed still counts, and the first release after it replaces it', async () => {
  for (const [retired, before, after] of [[RETIRED_TAURI_FEED_URL, '1.19.4', '1.19.5'], [RETIRED_UPDATER_FEED_URL, '1.19.6', '2.4.5']]) {
    const fixture = createFixture()
    fixture.version = before
    await fixture.run()
    // What the bucket held: 1.19.4 from 2026-10-27 on, 1.19.6 from 2026-12-04 on, filed under the feed of the day.
    fixture.latest.source.feedUrl = retired
    assert.equal(validateLatest(fixture.latest, fixture.store.publicUrl).version, before)
    const unchanged = await fixture.run()
    assert.equal(unchanged.changed, false)
    assert.equal(fixture.latest.source.feedUrl, retired)

    fixture.version = after
    const updated = await fixture.run()
    assert.equal(updated.changed, true)
    assert.equal(fixture.latest.version, after)
    assert.deepEqual(fixture.latest.source, { feedUrl: FEED_URL })
    assert.deepEqual(fixture.downloads.slice(-2).map(function (download) { return new URL(download.url).searchParams.get('name') }),
      [`v${after}/opencode-desktop-mac-arm64.app.tar.gz`, `v${after}/opencode-desktop-mac-x64.app.tar.gz`])
    assert.equal(fixture.heads.some(function (url) { return /\/latest(?:-mac\.yml|\.json)$/.test(url) }), false)
  }
})

test('a download that is not the file SHA256SUMS lists is never unpacked or uploaded', async () => {
  const fixture = createFixture()
  const download = fixture.dependencies.downloadResource
  fixture.dependencies.downloadResource = async function (input) {
    const result = await download(input)
    return input.url.includes('x64') ? { ...result, sha256: sha256('swapped') } : result
  }
  await assert.rejects(fixture.run(), (error) => {
    assert.match(error.message, /SHA256SUMS/)
    assert.deepEqual(safeOpenCodeSyncFailure(error), { stage: 'source-download', version: '1.18.34', platformId: 'macos-x64', latestState: 'not-written-by-this-run', failure: { code: 'download-mismatch' } })
    return true
  })
  assert.deepEqual(fixture.inspections.map(function (inspection) { return inspection.machine }), ['arm64'])
  assert.equal(fixture.publications.length, 1)
  assert.equal(fixture.pointers.length, 0)
  assert.equal(fixture.removed.length, 1)
})

test('the same version with other bytes in SHA256SUMS than the bucket holds is downloaded again', async () => {
  const fixture = createFixture()
  await fixture.run()
  const before = clone(fixture.latest)
  const download = fixture.dependencies.downloadResource
  fixture.dependencies.downloadResource = async function (input) {
    return { ...await download(input), sha256: sha256(`rebuilt ${new URL(input.url).searchParams.get('name')}`) }
  }
  fixture.sums = sums('1.18.34').replace(/^[a-f0-9]{64}(?=  opencode-desktop-mac-(arm64|x64)\.app\.tar\.gz$)/gm, function (_digest, architecture) {
    return sha256(`rebuilt v1.18.34/opencode-desktop-mac-${architecture}.app.tar.gz`)
  })
  const result = await fixture.run()
  assert.equal(result.changed, true)
  assert.equal(fixture.downloads.length, 4)
  assert.equal(fixture.latest.version, before.version)
  assert.notEqual(fixture.latest.files[0].sha256, before.files[0].sha256)
})

test('a package the client would refuse is never uploaded and the diagnostic leaks nothing', async () => {
  const refused = createFixture()
  refused.inspectionError = true
  const events = []
  await assert.rejects(refused.run({ progress: (event) => events.push(event) }), (error) => {
    const diagnostic = safeOpenCodeSyncFailure(error)
    assert.equal(diagnostic.stage, 'verify-package')
    assert.equal(diagnostic.platformId, 'macos-arm64')
    assert.equal(diagnostic.latestState, 'not-written-by-this-run')
    assert.doesNotMatch(JSON.stringify(diagnostic), /SECRET/)
    return true
  })
  assert.doesNotMatch(JSON.stringify(events), /SECRET/)
  assert.equal(refused.publications.length, 0)
  assert.equal(refused.pointers.length, 0)
  assert.equal(refused.removed.length, 1)

  const mislabelled = createFixture()
  mislabelled.bundleVersion = '1.18.33'
  await assert.rejects(mislabelled.run(), (error) => {
    assert.match(error.message, /版本和 GitHub 最新一版不一致/)
    assert.equal(safeOpenCodeSyncFailure(error).stage, 'verify-package')
    assert.deepEqual(safeOpenCodeSyncFailure(error).failure, { code: 'package-identity-mismatch',
      observed: { expectedVersion: '1.18.34', packageVersion: '1.18.33', bundleIdentifier: 'ai.opencode.desktop' } })
    return true
  })
  assert.equal(mislabelled.publications.length, 0)

  const badFeed = createFixture()
  badFeed.sums = sums('1.18.34', ['opencode-desktop-mac-arm64.app.tar.gz'])
  await assert.rejects(badFeed.run(), (error) => safeOpenCodeSyncFailure(error).stage === 'source-feed')
  assert.equal(badFeed.downloads.length, 0)
})

test('a pointer changed by another run stops the write; a cleanup failure never hides the first error', async () => {
  const fixture = createFixture()
  fixture.readOverride = (reads) => reads === 1 ? null : { changed: true }
  await assert.rejects(fixture.run(), (error) => safeOpenCodeSyncFailure(error).stage === 'cos-recheck-latest')
  assert.equal(fixture.pointers.length, 0)

  const failing = createFixture()
  failing.publicationError = true
  failing.dependencies.removeWorkDirectory = async function () { throw new Error('CLEANUP-SECRET') }
  await assert.rejects(failing.run(), (error) => {
    const diagnostic = safeOpenCodeSyncFailure(error)
    assert.equal(diagnostic.stage, 'cos-publish-package')
    assert.doesNotMatch(JSON.stringify(diagnostic), /SECRET/)
    return true
  })
  assert.deepEqual(safeOpenCodeSyncFailure(new Error('SECRET')), { stage: 'setup', latestState: 'not-written-by-this-run', failure: { code: 'operation-failed' } })
})

test('an existing pointer must describe this bucket and the exact object layout', async () => {
  const fixture = createFixture()
  await fixture.run()
  const good = clone(fixture.latest)
  for (const mutate of [
    (value) => { value.product = 'codex' },
    (value) => { value.source.feedUrl = 'https://evil.invalid/latest.json' },
    (value) => { value.files.pop() },
    (value) => { value.files[1] = clone(value.files[0]) },
    (value) => { value.files[0].key = 'xingmang/offline/opencode/latest.json' },
    (value) => { value.files[0].sourceUrl = 'https://evil.invalid/opencode.tar.gz' },
    (value) => { value.files[0].version = '1.18.33' },
    (value) => { value.files[0].type = 'application/zip' },
    (value) => { value.files[0].verification = 'none' },
    (value) => { value.files[0].size = 1 },
    (value) => { value.files[0].cosEtag = '' },
    (value) => { value.license = 'MIT' },
    (value) => { value.license.spdx = '' },
    (value) => { value.license.files[0].key = value.files[0].key },
    (value) => { value.license.files[0].url = 'https://evil.invalid/LICENSE.txt' },
    (value) => { value.license.files[0].contentType = 'application/octet-stream' },
    (value) => { value.license.files[0].cosEtag = 'a\nb' },
  ]) {
    const value = clone(good)
    mutate(value)
    assert.throws(() => validateLatest(value, fixture.store.publicUrl))
  }
  const elsewhere = createFixture()
  const moved = clone(good)
  moved.files[0].url = `https://other-bucket.cos.ap-shanghai.myqcloud.com/${moved.files[0].key}`
  elsewhere.latest = moved
  await assert.rejects(elsewhere.run(), (error) => safeOpenCodeSyncFailure(error).stage === 'cos-read-latest')
  assert.equal(elsewhere.downloads.length, 0)
})

test('the package check unpacks with bsdtar and asks codesign, Gatekeeper and lipo the client\'s questions', async () => {
  await assert.rejects(inspectPackage('/tmp/x.tar.gz', os.tmpdir(), 'arm64', async function () { throw new Error('not reached') }, 'linux'), /macOS runner/)
  assert.equal(darwinOpenCodeRequirement(), 'identifier "ai.opencode.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "5NZ4Q7NXJ4"')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-package-test-'))
  try {
    function runner({ entries = ['OpenCode.app'], info = { CFBundleIdentifier: 'ai.opencode.desktop', CFBundleExecutable: 'OpenCode', CFBundleShortVersionString: '1.18.34', LSMinimumSystemVersion: '12.0' }, archs = 'arm64', failing = null } = {}) {
      const calls = []
      async function run(executable, args, options) {
        calls.push({ executable, args, options })
        if (executable === failing) throw new Error('SECRET exit 1')
        if (executable === '/usr/bin/tar') {
          for (const entry of entries) await fs.mkdir(path.join(args[3], entry), { recursive: true })
          return { stdout: '' }
        }
        if (executable === '/usr/bin/plutil') return { stdout: JSON.stringify(info) }
        if (executable === '/usr/bin/lipo') return { stdout: `${archs}\n` }
        return { stdout: '' }
      }
      return { run, calls }
    }
    const good = runner()
    const result = await inspectPackage(path.join(directory, 'opencode.tar.gz'), directory, 'arm64', good.run, 'darwin')
    assert.deepEqual(result, { version: '1.18.34', bundleIdentifier: 'ai.opencode.desktop', minimumSystemVersion: '12.0' })
    const byExecutable = Object.fromEntries(good.calls.map(function (call) { return [call.executable, call.args] }))
    assert.deepEqual(byExecutable['/usr/bin/tar'].slice(0, 3), ['-xzf', path.join(directory, 'opencode.tar.gz'), '-C'])
    const application = path.join(directory, 'extract-arm64', 'OpenCode.app')
    assert.deepEqual(byExecutable['/usr/bin/codesign'], ['--verify', '--strict', '--deep', `-R=${darwinOpenCodeRequirement()}`, application])
    assert.deepEqual(byExecutable['/usr/sbin/spctl'], ['--assess', '--type', 'execute', application])
    assert.deepEqual(byExecutable['/usr/bin/lipo'], ['-archs', path.join(application, 'Contents', 'MacOS', 'OpenCode')])
    for (const call of good.calls) assert.equal(call.options.env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin')
    await assert.rejects(fs.access(path.join(directory, 'extract-arm64')), { code: 'ENOENT' })

    for (const [options, message, code] of [
      [{ entries: ['OpenCode.app', 'Evil.app'] }, /只有 OpenCode\.app/, 'package-format-invalid'],
      [{ entries: ['Other.app'] }, /只有 OpenCode\.app/, 'package-format-invalid'],
      [{ info: { CFBundleIdentifier: 'com.evil.app', CFBundleExecutable: 'OpenCode' } }, /bundle id/, 'package-identity-mismatch'],
      [{ info: { CFBundleIdentifier: 'ai.opencode.desktop', CFBundleExecutable: '../../bin/sh' } }, /可执行文件名/, 'package-identity-mismatch'],
      [{ failing: '/usr/bin/codesign' }, /5NZ4Q7NXJ4/, 'package-signature-invalid'],
      [{ failing: '/usr/sbin/spctl' }, /Gatekeeper/, 'package-signature-invalid'],
      [{ archs: 'x86_64' }, /芯片/, 'package-identity-mismatch'],
    ]) {
      const refused = runner(options)
      await assert.rejects(inspectPackage(path.join(directory, 'opencode.tar.gz'), directory, 'arm64', refused.run, 'darwin'), (error) => {
        assert.match(error.message, message)
        assert.doesNotMatch(error.message, /SECRET/)
        assert.equal(safeSyncFailure(error).code, code)
        assert.doesNotMatch(JSON.stringify(safeSyncFailure(error)), /SECRET/)
        if (options.archs) assert.deepEqual(safeSyncFailure(error).observed, { packageArchitecture: options.archs })
        return true
      })
      await assert.rejects(fs.access(path.join(directory, 'extract-arm64')), { code: 'ENOENT' })
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('runtime temp directories are created under the real temp root and only they can be removed', async () => {
  const runtime = createRuntimeDependencies({})
  const directory = await runtime.createWorkDirectory()
  try {
    assert.equal(path.dirname(directory), await fs.realpath(os.tmpdir()))
    assert.match(path.basename(directory), /^xingmang-opencode-cos-/)
    await assert.rejects(runtime.removeWorkDirectory(path.join(directory, 'nested')), /拒绝删除/)
    await assert.rejects(runtime.removeWorkDirectory(path.join(path.dirname(directory), 'unrelated')), /拒绝删除/)
  } finally {
    await runtime.removeWorkDirectory(directory)
  }
  await assert.rejects(fs.access(directory), { code: 'ENOENT' })
})
