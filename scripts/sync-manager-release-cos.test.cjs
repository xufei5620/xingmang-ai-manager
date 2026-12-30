const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { gzipSync } = require('node:zlib')
const YAML = require('yaml')
const fc = require('fast-check')
const { createCosStore } = require('./cos-sync-utils.cjs')
const { macosMinimumVersions } = require('./update-release-utils.cjs')
const { safeManagerSyncFailure } = require('./cos-manager-sync-diagnostics.cjs')
const {
  API_LATEST_KEY,
  LATEST_KEY,
  MAX_HISTORY_VERSIONS,
  buildAllowedArtifacts,
  buildManagerHistoryIndex,
  buildManagerIndex,
  buildManagerReleasePlan,
  parseArguments,
  syncManagerRelease,
  validateManagerIndex,
} = require('./sync-manager-release-cos.cjs')

const PUBLIC_BASE = 'https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/'
const VERSION = '0.2.13'

function digest(buffer, algorithm, encoding = 'hex') {
  return createHash(algorithm).update(buffer).digest(encoding)
}

function blockmap() {
  return gzipSync(JSON.stringify({ version: '2', files: [{
    name: 'file', offset: 0, sizes: [1], checksums: ['YQ=='],
  }] }))
}

function fixture(t, { platforms = ['windows'], version = VERSION, payload = 'release payload', site = 'xm', developerId = false } = {}) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-manager-cos-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const descriptors = [...buildAllowedArtifacts(version, site).values()].filter((file) => platforms.includes(file.platform))
  for (const file of descriptors.filter((entry) => entry.kind !== 'manifest')) {
    const content = file.kind === 'blockmap' ? blockmap() : Buffer.from(`${payload}:${file.fileName}`)
    fs.writeFileSync(path.join(directory, file.fileName), content)
  }
  for (const file of descriptors.filter((entry) => entry.kind === 'manifest')) {
    const payloads = descriptors.filter((candidate) => (
      candidate.platform === file.platform
      && (file.platform === 'macos' ? candidate.kind === 'update'
        : candidate.kind === 'installer' && candidate.architecture === file.architecture)
    ))
    const files = payloads.map((entry) => {
      const bytes = fs.readFileSync(path.join(directory, entry.fileName))
      return { url: entry.fileName, size: bytes.length, sha512: digest(bytes, 'sha512', 'base64') }
    })
    const identity = {}
    if (file.platform === 'macos' && developerId) {
      identity.xingmangDeveloperIdSha1 = 'AB'.repeat(20)
      identity.xingmangDeveloperIdDmgs = {}
      for (const entry of descriptors.filter((item) => item.platform === 'macos' && item.kind === 'installer')) {
        const bytes = fs.readFileSync(path.join(directory, entry.fileName))
        identity.xingmangDeveloperIdDmgs[entry.fileName] = { size: bytes.length, sha256: digest(bytes, 'sha256') }
      }
    }
    fs.writeFileSync(path.join(directory, file.fileName), YAML.stringify({
      version,
      ...(file.platform === 'macos' ? { minimumSystemVersion: macosMinimumVersions(version).darwin } : {}),
      ...identity,
      files,
      path: files[0].url,
      sha512: files[0].sha512,
    }))
  }
  return { directory, version, ...(site === 'xm' ? {} : { site }) }
}

function memoryStore({ previous = null, secondRead = undefined, thirdRead = undefined,
  failKey = null, corruptResult = false, failCandidate = false, failPointerAfterWrite = false, latestKey = LATEST_KEY } = {}) {
  const LATEST_KEY = latestKey
  const events = []
  let pointer = previous
  let reads = 0
  return {
    events,
    pointer() { return pointer },
    async readJson(key) {
      assert.equal(key, LATEST_KEY)
      reads += 1
      if (reads === 2 && secondRead !== undefined) pointer = secondRead
      if (reads === 3 && thirdRead !== undefined) pointer = thirdRead
      return pointer
    },
    async publishFile(key, filePath, options) {
      events.push({ kind: 'file', key, options })
      if (key === failKey) throw new Error('mock upload failure')
      const buffer = fs.readFileSync(filePath)
      return {
        key,
        url: `${PUBLIC_BASE}${key.split('/').map(encodeURIComponent).join('/')}`,
        bytes: buffer.length,
        sha256: corruptResult ? '0'.repeat(64) : digest(buffer, 'sha256'),
        contentType: options.contentType,
      }
    },
    async verifyFile(key, options) {
      events.push({ kind: 'verify', key, options })
      if (key === failKey) throw new Error('mock missing object')
      return {
        key,
        url: `${PUBLIC_BASE}${key.split('/').map(encodeURIComponent).join('/')}`,
        bytes: options.expectedBytes,
        sha256: corruptResult ? '0'.repeat(64) : options.expectedSha256,
        contentType: options.contentType,
      }
    },
    async publishJson(key, value, options) {
      events.push({ kind: 'json', key, value, options })
      if (key === failKey) throw new Error('mock index upload failure')
      if (failCandidate && key !== LATEST_KEY) throw new Error('mock candidate readback failure')
      if (key === LATEST_KEY) pointer = value
      if (key === LATEST_KEY && failPointerAfterWrite) throw new Error('mock pointer result unknown')
      return { key, url: `${PUBLIC_BASE}${key}` }
    },
  }
}

async function indexFor(options) {
  const plan = await buildManagerReleasePlan(options.directory, options.version, { site: options.site })
  return buildManagerIndex(plan, null, PUBLIC_BASE)
}

function optionsFor(local, store) {
  return { ...local, store, config: { publicBaseUrl: PUBLIC_BASE } }
}

function macManifestDigest(local) {
  return digest(fs.readFileSync(path.join(local.directory, 'latest-mac.yml')), 'sha256')
}

test('the xm mirror accepts only Developer ID update archives from the first 1.0 prerelease', async (t) => {
  for (const version of ['1.0.0-beta.1', '1.0.0', '2.0.0']) {
    const local = fixture(t, { platforms: ['windows', 'macos', 'linux'], version, developerId: true })
    const verified = []
    const index = await syncManagerRelease({
      ...optionsFor(local, memoryStore()),
      env: { EXPECTED_MAC_SHA256: macManifestDigest(local) },
      verifyManifestText(text, keys, opts) {
        assert.ok(keys.length)
        assert.deepEqual(opts, { name: 'latest-mac.yml', site: 'xm' })
        verified.push(text)
      },
    })
    assert.deepEqual(verified, [fs.readFileSync(path.join(local.directory, 'latest-mac.yml'), 'utf8')])
    assert.equal(index.files.length, 14)
    for (const suffix of ['Apple-Silicon-arm64', 'Intel-x64']) {
      const base = 'XingMang-AI-Manager-' + version + '-'
      const zip = base + 'Developer-ID-' + suffix + '.zip'
      for (const name of [base + suffix + '.dmg', zip, zip + '.blockmap']) {
        assert.ok(index.files.some((file) => file.fileName === name), name)
      }
      assert.equal(buildAllowedArtifacts(version).has(base + suffix + '.zip'), false)
      assert.equal(buildAllowedArtifacts(version, 'api').has(base + suffix + '.zip'), true)
    }
    assert.deepEqual(validateManagerIndex(index, PUBLIC_BASE), index)
  }
})

test('a complete free release cannot be mirrored as the xm 1.0 macOS download', async (t) => {
  const local = fixture(t, { platforms: ['macos'], version: '1.0.0', site: 'api' })
  const store = memoryStore()
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, store), site: 'xm' }), /不允许同步|Developer ID/)
  assert.deepEqual(store.events, [])
})

test('the xm mirror checks the certificate marker and both same-name DMG digests before writing', async (t) => {
  const local = fixture(t, { platforms: ['macos'], version: '1.0.0', developerId: true })
  const manifest = path.join(local.directory, 'latest-mac.yml')
  const original = fs.readFileSync(manifest, 'utf8')
  const expectedMacSha256 = macManifestDigest(local)
  await assert.rejects(buildManagerReleasePlan(local.directory, local.version, { expectedMacSha256 }), /签名/)
  const [arm, intel] = Object.keys(YAML.parse(original).xingmangDeveloperIdDmgs)
  for (const mutate of [
    (value) => { delete value.xingmangDeveloperIdSha1 },
    (value) => { value.xingmangDeveloperIdSha1 = 'ab'.repeat(20) },
    (value) => { delete value.xingmangDeveloperIdDmgs },
    (value) => { delete value.xingmangDeveloperIdDmgs[arm] },
    (value) => { value.xingmangDeveloperIdDmgs.extra = { ...value.xingmangDeveloperIdDmgs[arm] } },
    (value) => { value.xingmangDeveloperIdDmgs[arm].size += 1 },
    (value) => { value.xingmangDeveloperIdDmgs[intel].sha256 = '0'.repeat(64) },
  ]) {
    const value = YAML.parse(original)
    mutate(value)
    fs.writeFileSync(manifest, YAML.stringify(value))
    const store = memoryStore()
    await assert.rejects(syncManagerRelease({
      ...optionsFor(local, store), env: { EXPECTED_MAC_SHA256: macManifestDigest(local) },
    }), /Developer ID|指纹|DMG/)
    assert.deepEqual(store.events, [])
  }
  fs.writeFileSync(manifest, original)
  const dmg = path.join(local.directory, arm)
  fs.writeFileSync(dmg, Buffer.alloc(fs.statSync(dmg).size, 0x44))
  await assert.rejects(buildManagerReleasePlan(local.directory, local.version, { expectedMacSha256 }), /DMG/)
})

test('the mirror requires an independently approved digest even when a substituted DMG and its manifest agree', async (t) => {
  const local = fixture(t, { platforms: ['macos'], version: '1.0.0', developerId: true })
  const approved = macManifestDigest(local)
  const manifest = path.join(local.directory, 'latest-mac.yml')
  const value = YAML.parse(fs.readFileSync(manifest, 'utf8'))
  const [name] = Object.keys(value.xingmangDeveloperIdDmgs)
  const replacement = Buffer.from('free installer')
  fs.writeFileSync(path.join(local.directory, name), replacement)
  value.xingmangDeveloperIdDmgs[name] = { size: replacement.length, sha256: digest(replacement, 'sha256') }
  fs.writeFileSync(manifest, YAML.stringify(value))
  for (const env of [{}, { EXPECTED_MAC_SHA256: approved }]) {
    const store = memoryStore()
    await assert.rejects(syncManagerRelease({
      ...optionsFor(local, store), env, verifyManifestText() {},
    }), /核准.*SHA-256/)
    assert.deepEqual(store.events, [])
  }
})

test('installer-only import cannot bypass macOS channel checks on xm 1.0', async (t) => {
  const local = keepInstallersOnly(fixture(t, { platforms: ['macos'], version: '1.0.0' }))
  const store = memoryStore()
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, store), installersOnly: true }), /Developer ID/)
  assert.deepEqual(store.events, [])
})

test('a 1.0 mirror job approved for Mac cannot silently publish just the other platforms', async (t) => {
  const local = fixture(t, { version: '1.0.0', platforms: ['windows', 'linux'] })
  const store = memoryStore()
  await assert.rejects(syncManagerRelease({
    ...optionsFor(local, store), env: { EXPECTED_MAC_SHA256: 'a'.repeat(64) },
  }), /缺少.*Developer ID/)
  assert.deepEqual(store.events, [])
  const index = await syncManagerRelease({ ...optionsFor(local, store), env: { EXPECTED_MAC_SHA256: '' } })
  assert.deepEqual([...new Set(index.files.map((file) => file.platform))].sort(), ['linux', 'windows'])
})

test('the Mac channel is fixed by site and major version for arbitrary mirror releases', () => {
  const number = fc.integer({ min: 0, max: 1000 })
  fc.assert(fc.property(fc.constantFrom('api', 'xm'), fc.oneof(fc.constant(0), number), number, number,
    fc.constantFrom('', '-0', '-rc.1', '+build.1'), (site, major, minor, patch, suffix) => {
      const version = [major, minor, patch].join('.') + suffix
      const files = [...buildAllowedArtifacts(version, site).values()].filter((file) => file.platform === 'macos')
      const updates = files.filter((file) => file.kind === 'blockmap' || file.kind === 'update')
      assert.equal(updates.length, 4)
      for (const file of updates) assert.equal(file.fileName.includes('-Developer-ID-'), site === 'xm' && major >= 1)
    }))
})

test('publication diagnostics identify the platform and distinguish a file failure from an uncertain latest write', async (t) => {
  const local = fixture(t)
  const fileStore = memoryStore({ failKey: `xingmang/releases/${VERSION}/XingMang-AI-Manager-${VERSION}-Setup.exe` })
  const diagnostics = []
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, fileStore), onDiagnostic: event => diagnostics.push(event) }), error => {
    const value = safeManagerSyncFailure(error)
    assert.equal(value.stage, 'cos-publish-file')
    assert.equal(value.platform, 'windows')
    assert.equal(value.architecture, 'x64')
    assert.equal(value.latestState, 'not-written-by-this-run')
    return true
  })
  assert.equal(fileStore.pointer(), null)
  const pointerStore = memoryStore({ failPointerAfterWrite: true })
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, pointerStore), onDiagnostic: event => diagnostics.push(event) }), error => {
    const value = safeManagerSyncFailure(error)
    assert.equal(value.stage, 'cos-publish-latest')
    assert.equal(value.latestState, 'write-unconfirmed')
    return true
  })
  assert.equal(pointerStore.pointer().version, VERSION)
  assert.equal(pointerStore.events.filter(event => event.key === LATEST_KEY).length, 1)
  assert.doesNotMatch(JSON.stringify(diagnostics), /https:|filePath|mock upload|mock pointer/)
})

test('the complete release is verified and synchronized before the absolute latest index', async (t) => {
  const local = fixture(t, { platforms: ['windows', 'macos', 'linux'] })
  const store = memoryStore()
  const index = await syncManagerRelease(optionsFor(local, store))
  assert.equal(index.files.length, 14)
  assert.equal(index.version, VERSION)
  assert.equal(index.product, 'xingmang-ai-manager')
  assert.equal(store.events.at(-1).key, LATEST_KEY)
  assert.equal(store.events.at(-1).kind, 'json')
  // The pointer write also hands the store a retry observer for the log; the
  // write itself keeps exactly these two options.
  const { onRetry, ...pointerOptions } = store.events.at(-1).options
  assert.deepEqual(pointerOptions, { overwrite: true, cacheControl: 'no-cache' })
  assert.equal(typeof onRetry, 'function')
  const firstManifest = store.events.findIndex((event) => event.key.endsWith('.yml'))
  assert.equal(firstManifest, 10)
  assert.ok(store.events.slice(firstManifest, -2).every((event) => event.key.endsWith('.yml')))
  assert.match(store.events.at(-2).key, /^xingmang\/releases\/0\.2\.13\/indexes\/[a-f0-9]{64}\.json$/)
  assert.deepEqual(store.events.at(-2).value, index)
  assert.equal(store.events.at(-2).options.overwrite, undefined)
  for (const entry of index.files) {
    assert.equal(entry.key, `xingmang/releases/${VERSION}/${entry.fileName}`)
    assert.equal(entry.url, `${PUBLIC_BASE}${entry.key}`)
    assert.equal(entry.sha256, digest(fs.readFileSync(path.join(local.directory, entry.fileName)), 'sha256'))
    assert.ok(entry.size > 0)
    assert.equal(store.events.find((event) => event.key === entry.key).options.contentType, entry.type)
  }
  const manifest = YAML.parse(fs.readFileSync(path.join(local.directory, 'latest-mac.yml'), 'utf8'))
  for (const file of manifest.files) {
    assert.ok(index.files.some((entry) => entry.url === new URL(file.url, `${PUBLIC_BASE}xingmang/releases/${VERSION}/latest-mac.yml`).href))
  }
})

test('a same-version platform supplement preserves every previously published platform', async (t) => {
  const windows = fixture(t)
  const previous = await indexFor(windows)
  const macos = fixture(t, { platforms: ['macos'] })
  const store = memoryStore({ previous })
  const index = await syncManagerRelease(optionsFor(macos, store))
  assert.equal(index.files.length, 10)
  for (const entry of previous.files) assert.deepEqual(index.files.find((file) => file.fileName === entry.fileName), entry)
  assert.equal(store.events.filter((event) => event.kind === 'file').length, 7)
})

test('an upgrade retains downloads for other platforms still on their previous version', async (t) => {
  const old = fixture(t, { platforms: ['windows', 'macos'] })
  const previous = await indexFor(old)
  const next = fixture(t, { version: '0.2.14' })
  const store = memoryStore({ previous })
  const index = await syncManagerRelease(optionsFor(next, store))
  assert.equal(index.version, '0.2.14')
  assert.equal(index.files.length, 10)
  assert.ok(index.files.filter((file) => file.platform === 'macos').every((file) => file.version === VERSION))
  assert.ok(index.files.filter((file) => file.platform === 'windows').every((file) => file.version === '0.2.14'))
  validateManagerIndex(index, PUBLIC_BASE)
})

test('older versions and changed same-version bytes are rejected before any upload', async (t) => {
  const old = fixture(t)
  const newer = fixture(t, { version: '0.2.14' })
  const newerStore = memoryStore({ previous: await indexFor(newer) })
  await assert.rejects(syncManagerRelease(optionsFor(old, newerStore)), /不能回退/)
  assert.equal(newerStore.events.length, 0)
  const changed = fixture(t, { payload: 'different build' })
  const sameStore = memoryStore({ previous: await indexFor(old) })
  await assert.rejects(syncManagerRelease(optionsFor(changed, sameStore)), /不能替换内容/)
  assert.equal(sameStore.events.length, 0)
})

test('missing payloads and a single Linux architecture fail before publication', async (t) => {
  const windows = fixture(t)
  fs.unlinkSync(path.join(windows.directory, `XingMang-AI-Manager-${VERSION}-Setup.exe.blockmap`))
  const store = memoryStore()
  await assert.rejects(syncManagerRelease(optionsFor(windows, store)), /产物不完整/)
  assert.equal(store.events.length, 0)
  const linux = fixture(t, { platforms: ['linux'] })
  fs.unlinkSync(path.join(linux.directory, 'latest-linux-arm64.yml'))
  await assert.rejects(buildManagerReleasePlan(linux.directory, VERSION), /latest-linux-arm64/)
})

test('unexpected filenames, version mismatches and nested directories cannot be uploaded', async (t) => {
  const local = fixture(t)
  fs.writeFileSync(path.join(local.directory, 'credentials.json'), '{}')
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION), /不允许同步/)
  fs.unlinkSync(path.join(local.directory, 'credentials.json'))
  fs.mkdirSync(path.join(local.directory, 'nested'))
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION), /不允许同步/)
  fs.rmdirSync(path.join(local.directory, 'nested'))
  await assert.rejects(buildManagerReleasePlan(local.directory, '0.2.14'), /不允许同步/)
})

test('manifest hashes, sizes, versions and file paths must match the local release exactly', async (t) => {
  const local = fixture(t)
  const manifestPath = path.join(local.directory, 'latest.yml')
  const original = fs.readFileSync(manifestPath, 'utf8')
  for (const mutation of [
    (value) => { value.files[0].size += 1 },
    (value) => { value.files[0].sha512 = digest(Buffer.from('tampered'), 'sha512', 'base64'); value.sha512 = value.files[0].sha512 },
    (value) => { value.version = '0.2.14' },
    (value) => { value.files[0].url = '../outside.exe'; value.path = '../outside.exe' },
  ]) {
    const value = YAML.parse(original)
    mutation(value)
    fs.writeFileSync(manifestPath, YAML.stringify(value))
    await assert.rejects(buildManagerReleasePlan(local.directory, VERSION), /不匹配|版本|路径/)
  }
})

test('invalid blockmaps and oversized metadata are rejected', async (t) => {
  const local = fixture(t)
  const filePath = path.join(local.directory, `XingMang-AI-Manager-${VERSION}-Setup.exe.blockmap`)
  fs.writeFileSync(filePath, 'not gzip')
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION), /blockmap/)
  fs.writeFileSync(filePath, blockmap())
  fs.writeFileSync(path.join(local.directory, 'latest.yml'), 'x'.repeat(1024 * 1024 + 1))
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION))
})

test('installer-only import is explicit and the normal publish mode still requires a complete release', async (t) => {
  const local = fixture(t, { platforms: ['windows', 'macos', 'linux'] })
  for (const file of buildAllowedArtifacts(VERSION).values()) {
    if (file.kind !== 'installer') fs.unlinkSync(path.join(local.directory, file.fileName))
  }
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION), /产物不完整/)
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION, { installersOnly: 'true' }), /模式无效/)
  const plan = await buildManagerReleasePlan(local.directory, VERSION, { installersOnly: true })
  assert.equal(plan.files.length, 5)
  assert.ok(plan.files.every((file) => file.kind === 'installer'))
  const store = memoryStore()
  const index = await syncManagerRelease({ ...optionsFor(local, store), installersOnly: true })
  assert.equal(index.files.length, 5)
  assert.equal(store.events.filter((event) => event.kind === 'file').length, 5)
  assert.equal(store.events.at(-1).key, LATEST_KEY)
})

test('installer-only import rejects updater files and retains immutable same-version validation', async (t) => {
  for (const fileName of ['latest.yml', `XingMang-AI-Manager-${VERSION}-Setup.exe.blockmap`, `XingMang-AI-Manager-${VERSION}-Intel-x64.zip`]) {
    const local = fixture(t)
    for (const file of buildAllowedArtifacts(VERSION).values()) {
      if (file.kind !== 'installer' && fs.existsSync(path.join(local.directory, file.fileName))) {
        fs.unlinkSync(path.join(local.directory, file.fileName))
      }
    }
    fs.writeFileSync(path.join(local.directory, fileName), 'must not import')
    await assert.rejects(buildManagerReleasePlan(local.directory, VERSION, { installersOnly: true }), /不允许同步/)
  }
  const original = fixture(t)
  const previous = await indexFor(original)
  const changed = fixture(t, { payload: 'changed published installer' })
  for (const file of buildAllowedArtifacts(VERSION).values()) {
    if (file.kind !== 'installer' && fs.existsSync(path.join(changed.directory, file.fileName))) {
      fs.unlinkSync(path.join(changed.directory, file.fileName))
    }
  }
  const store = memoryStore({ previous })
  await assert.rejects(syncManagerRelease({ ...optionsFor(changed, store), installersOnly: true }), /不能替换内容/)
  assert.equal(store.events.length, 0)
})

test('file changes after planning are rejected before the first COS request in either import mode', async (t) => {
  for (const installersOnly of [false, true]) {
    for (const changeSize of [false, true]) {
      const local = fixture(t)
      if (installersOnly) {
        for (const file of buildAllowedArtifacts(VERSION).values()) {
          if (file.kind !== 'installer' && fs.existsSync(path.join(local.directory, file.fileName))) {
            fs.unlinkSync(path.join(local.directory, file.fileName))
          }
        }
      }
      const installer = path.join(local.directory, `XingMang-AI-Manager-${VERSION}-Setup.exe`)
      const original = fs.readFileSync(installer)
      let networkRequests = 0
      let pointerWrites = 0
      const config = {
        bucket: 'xingmang-downloads-1342302199', region: 'ap-shanghai',
        publicBaseUrl: PUBLIC_BASE, secretId: 'TESTSECRETID', secretKey: 'TESTSECRETKEY',
      }
      const actualStore = createCosStore(config, {
        requestImpl() {
          networkRequests += 1
          throw new Error('mock COS requests must not start after file mutation')
        },
      })
      const store = {
        async readJson(key) {
          assert.equal(key, LATEST_KEY)
          // readJson follows plan construction, before publishFile hashes the
          // upload. Exercise the real store's pre-PUT check, not a mock copy.
          fs.writeFileSync(installer, Buffer.alloc(original.length + Number(changeSize), 0x42))
          return null
        },
        publishFile: actualStore.publishFile,
        async publishJson() { pointerWrites += 1 },
      }
      await assert.rejects(syncManagerRelease({ ...local, installersOnly, store, config }), /预校验结果不一致/)
      assert.equal(networkRequests, 0, 'changed bytes must never reach an immutable object PUT')
      assert.equal(pointerWrites, 0)
    }
  }
})

test('hard-linked release files are rejected before their bytes are published', async (t) => {
  const local = fixture(t)
  const source = path.join(local.directory, `XingMang-AI-Manager-${VERSION}-Setup.exe`)
  const alias = `${source}.alias`
  fs.linkSync(source, alias)
  fs.renameSync(alias, path.join(path.dirname(local.directory), `${path.basename(local.directory)}-alias`))
  const externalAlias = path.join(path.dirname(local.directory), `${path.basename(local.directory)}-alias`)
  t.after(() => fs.unlinkSync(externalAlias))
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION))
})

test('symlinked artifacts cannot substitute files outside the release directory', async (t) => {
  const local = fixture(t)
  const outside = path.join(path.dirname(local.directory), `${path.basename(local.directory)}-external`)
  fs.writeFileSync(outside, 'outside')
  t.after(() => fs.unlinkSync(outside))
  const source = path.join(local.directory, `XingMang-AI-Manager-${VERSION}-Setup.exe`)
  fs.unlinkSync(source)
  try {
    fs.symlinkSync(outside, source)
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('the runner cannot create symlinks'); return }
    throw error
  }
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION))
})

test('failed uploads or mismatched public readbacks leave the previous latest pointer untouched', async (t) => {
  const local = fixture(t)
  for (const settings of [
    { failKey: `xingmang/releases/${VERSION}/latest.yml` },
    { corruptResult: true },
  ]) {
    const store = memoryStore(settings)
    await assert.rejects(syncManagerRelease(optionsFor(local, store)))
    assert.equal(store.pointer(), null)
    assert.ok(store.events.every((event) => event.kind === 'file'))
  }
})

test('a newer pointer found before the final write prevents rollback', async (t) => {
  const local = fixture(t)
  const next = fixture(t, { version: '0.2.14' })
  const index = await indexFor(next)
  const store = memoryStore({ secondRead: index })
  await assert.rejects(syncManagerRelease(optionsFor(local, store)), /不能回退/)
  assert.equal(store.pointer(), index)
  assert.ok(store.events.every((event) => event.kind === 'file'))
})

test('candidate publication failures stop before the mutable pointer and preserve its previous value', async (t) => {
  const local = fixture(t)
  const store = memoryStore({ failCandidate: true })
  await assert.rejects(syncManagerRelease(optionsFor(local, store)), /candidate/)
  assert.equal(store.pointer(), null)
  assert.ok(store.events.every((event) => event.key !== LATEST_KEY))
})

test('pointer changes during candidate verification stop the switch without overwriting other platforms', async (t) => {
  const local = fixture(t)
  const linux = fixture(t, { platforms: ['linux'] })
  const newerPointer = await indexFor(linux)
  const store = memoryStore({ thirdRead: newerPointer })
  await assert.rejects(syncManagerRelease(optionsFor(local, store)), /发生变更/)
  assert.equal(store.pointer(), newerPointer)
  assert.ok(store.events.every((event) => event.key !== LATEST_KEY))
})

test('an unknown pointer write is surfaced without a blind rollback write', async (t) => {
  const local = fixture(t)
  const store = memoryStore({ failPointerAfterWrite: true })
  await assert.rejects(syncManagerRelease(optionsFor(local, store)), /unknown/)
  assert.equal(store.events.filter((event) => event.key === LATEST_KEY).length, 1)
  assert.equal(store.pointer().version, VERSION)
})

test('the final pointer read merges a newly supplemented platform instead of discarding it', async (t) => {
  const local = fixture(t)
  const linux = fixture(t, { platforms: ['linux'] })
  const store = memoryStore({ secondRead: await indexFor(linux) })
  const index = await syncManagerRelease(optionsFor(local, store))
  assert.equal(index.files.length, 7)
  assert.equal(index.files.filter((file) => file.platform === 'linux').length, 4)
})

test('untrusted existing index URLs and digests fail closed before any upload', async (t) => {
  const local = fixture(t)
  const previous = await indexFor(local)
  for (const field of ['url', 'sha256', 'key']) {
    const altered = structuredClone(previous)
    altered.files[0][field] = field === 'url' ? 'https://evil.invalid/file' : 'invalid'
    const store = memoryStore({ previous: altered })
    await assert.rejects(syncManagerRelease(optionsFor(local, store)), /无效/)
    assert.equal(store.events.length, 0)
  }
})

test('CLI arguments reject missing, duplicate and unknown values', () => {
  assert.deepEqual(parseArguments(['--directory', 'release-artifacts', '--version', VERSION]), { directory: 'release-artifacts', version: VERSION })
  assert.deepEqual(parseArguments(['--directory', 'release-artifacts-api', '--version', VERSION, '--site', 'api']),
    { directory: 'release-artifacts-api', version: VERSION, site: 'api' })
  for (const args of [[], ['--version', VERSION], ['--directory', 'x', '--version'],
    ['--directory', 'x', '--directory', 'y', '--version', VERSION], ['--token', 'secret'],
    ['--directory', 'x', '--version', VERSION, '--site', 'sub2api'], ['--directory', 'x', '--version', VERSION, '--site', 'api', '--site', 'xm'],
    ['--directory', 'x', '--version', VERSION, '--site', '__proto__']]) {
    assert.throws(() => parseArguments(args))
  }
})

// 两套包的安装文件同名（0.2.27 起），历史站那套进 COS 另一个目录、另一份清单：教程站 docs-sub 只读那一份，
// docs-new 只读星芒站那一份，两站的下载互不串。
test('the history site set goes to its own directory and its own latest index, never the 星芒站 one', async (t) => {
  const local = fixture(t, { platforms: ['windows', 'macos'], site: 'api' })
  const store = memoryStore({ latestKey: API_LATEST_KEY })
  const index = await syncManagerRelease({ ...optionsFor(local, store), site: 'api' })
  assert.equal(API_LATEST_KEY, 'xingmang/api/latest.json')
  assert.equal(index.files.length, 10)
  assert.equal(index.product, 'xingmang-ai-manager')
  for (const entry of index.files) {
    assert.equal(entry.key, `xingmang/api/releases/${VERSION}/${entry.fileName}`)
    assert.equal(entry.url, `${PUBLIC_BASE}${entry.key}`)
  }
  assert.ok(store.events.every((event) => event.key.startsWith('xingmang/api/')), JSON.stringify(store.events.map((event) => event.key)))
  assert.equal(store.events.some((event) => event.key === LATEST_KEY), false)
  assert.match(store.events.at(-2).key, /^xingmang\/api\/releases\/0\.2\.13\/indexes\/[a-f0-9]{64}\.json$/)
  assert.equal(store.events.at(-1).key, API_LATEST_KEY)
  assert.deepEqual(store.pointer(), index)
})

test('the history site set has no Linux packages and refuses them before any upload', async (t) => {
  assert.equal([...buildAllowedArtifacts(VERSION, 'api').values()].some((file) => file.platform === 'linux'), false)
  assert.ok([...buildAllowedArtifacts(VERSION, 'xm').values()].some((file) => file.platform === 'linux'))
  const local = fixture(t, { platforms: ['windows', 'linux'] })
  const store = memoryStore({ latestKey: API_LATEST_KEY })
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, store), site: 'api' }), /不允许同步/)
  assert.deepEqual(store.events, [])
  await assert.rejects(buildManagerReleasePlan(local.directory, VERSION, { site: 'sub2api' }), /站点无效/)
})

test('an index of one site never accepts entries that point at the other site', async (t) => {
  const history = await indexFor(fixture(t, { site: 'api' }))
  const current = await indexFor(fixture(t))
  assert.deepEqual(validateManagerIndex(history, PUBLIC_BASE, 'api'), history)
  assert.deepEqual(validateManagerIndex(current, PUBLIC_BASE), current)
  assert.throws(() => validateManagerIndex(history, PUBLIC_BASE), /无效文件地址/)
  assert.throws(() => validateManagerIndex(current, PUBLIC_BASE, 'api'), /无效文件地址/)
  // A history site sync must not adopt the 星芒站 index as its previous state either.
  const local = fixture(t, { site: 'api' })
  const store = memoryStore({ previous: current, latestKey: API_LATEST_KEY })
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, store), site: 'api' }), /无效文件地址/)
  assert.deepEqual(store.events, [])
})

test('the release store may spend two hours on one installer and its retries reach the log with stage and platform', async (t) => {
  const local = fixture(t)
  const base = memoryStore()
  const created = []
  const failure = new Error('PRIVATE signed upload URL')
  const store = {
    ...base,
    async readJson(key, options) {
      options.onRetry({ attempt: 1, delayMs: 1000, error: failure })
      return base.readJson(key)
    },
    async publishFile(key, filePath, options) {
      assert.equal(typeof options.onProgress, 'function')
      options.onRetry({ attempt: 2, delayMs: 5000, error: failure })
      return base.publishFile(key, filePath, options)
    },
    async publishJson(key, value, options) {
      options.onRetry({ attempt: 1, delayMs: 2500, error: failure })
      return base.publishJson(key, value, options)
    },
  }
  const utilities = { ...require('./cos-sync-utils.cjs'), createCosStore(config, options) { created.push(options); return store } }
  const events = []
  await syncManagerRelease({ ...local, utilities, config: { publicBaseUrl: PUBLIC_BASE }, onDiagnostic: event => events.push(event) })
  // Longer than the 75-minute default of the 90-minute Claude official package jobs.
  assert.deepEqual(created, [{ multipartDeadlineMs: 120 * 60 * 1000 }])
  const retries = events.filter(event => event.event === 'retry')
  assert.deepEqual([...new Set(retries.map(event => event.stage))], ['cos-read-latest', 'cos-publish-file', 'cos-recheck-latest', 'cos-publish-candidate', 'cos-recheck-candidate-state', 'cos-publish-latest'])
  const fileRetries = retries.filter(event => event.stage === 'cos-publish-file')
  assert.equal(fileRetries.length, base.events.filter(event => event.kind === 'file').length)
  for (const retry of fileRetries) {
    assert.equal(retry.platform, 'windows')
    assert.equal(retry.version, VERSION)
    assert.equal(retry.attempt, 2)
    assert.equal(retry.delayMs, 5000)
    assert.deepEqual(retry.failure, { code: 'operation-failed' })
  }
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|signed upload|filePath|https:/)
})

function keepInstallersOnly(local) {
  for (const file of buildAllowedArtifacts(local.version).values()) {
    if (file.kind !== 'installer' && fs.existsSync(path.join(local.directory, file.fileName))) {
      fs.unlinkSync(path.join(local.directory, file.fileName))
    }
  }
  return local
}

async function upgrade(t, previous, version, platforms = ['windows', 'macos']) {
  const local = fixture(t, { version, platforms })
  return buildManagerIndex(await buildManagerReleasePlan(local.directory, version), previous, PUBLIC_BASE)
}

function historyVersions(index) {
  return [...new Set((index.history || []).map((file) => file.version))]
}

test('each upgrade keeps the replaced installers as history, three versions at most', async (t) => {
  let index = await upgrade(t, null, '0.2.13')
  assert.equal(Object.hasOwn(index, 'history'), false)
  index = await upgrade(t, index, '0.2.14')
  assert.deepEqual(historyVersions(index), ['0.2.13'])
  // Update archives, block maps and updater manifests never become history.
  assert.deepEqual(index.history.map((file) => file.fileName).sort(), [...buildAllowedArtifacts('0.2.13').values()]
    .filter((file) => file.kind === 'installer' && file.platform !== 'linux').map((file) => file.fileName).sort())
  for (const version of ['0.2.15', '0.2.16']) index = await upgrade(t, index, version)
  assert.deepEqual(historyVersions(index), ['0.2.15', '0.2.14', '0.2.13'])
  index = await upgrade(t, index, '0.2.17')
  assert.equal(MAX_HISTORY_VERSIONS, 3)
  assert.deepEqual(historyVersions(index), ['0.2.16', '0.2.15', '0.2.14'])
  assert.ok(index.files.every((file) => file.version === '0.2.17'))
  assert.deepEqual(validateManagerIndex(index, PUBLIC_BASE), index)
})

test('a platform supplement moves only that platform into history and keeps the rest offered', async (t) => {
  const previous = await upgrade(t, null, VERSION)
  const windows = await upgrade(t, previous, '0.2.14', ['windows'])
  assert.deepEqual(windows.history.map((file) => file.fileName), [`XingMang-AI-Manager-${VERSION}-Setup.exe`])
  assert.ok(windows.files.filter((file) => file.platform === 'macos').every((file) => file.version === VERSION))
  const both = await upgrade(t, windows, '0.2.14', ['macos'])
  assert.deepEqual(both.history.map((file) => file.platform).sort(), ['macos', 'macos', 'windows'])
  assert.ok(both.files.every((file) => file.version === '0.2.14'))
  const again = await upgrade(t, both, '0.2.14', ['macos'])
  assert.deepEqual(again, both)
})

test('existing history entries must be valid older installers before anything is uploaded', async (t) => {
  const previous = await upgrade(t, await upgrade(t, null, VERSION), '0.2.14')
  const local = fixture(t, { version: '0.2.15' })
  const current = previous.files.find((file) => file.kind === 'installer')
  for (const mutate of [
    (value) => { value.history = 'not a list' },
    (value) => { value.history[0].url = 'https://evil.invalid/setup.exe' },
    (value) => { value.history[0].sha256 = 'invalid' },
    (value) => { value.history.push(structuredClone(value.history[0])) },
    (value) => { value.history.push(structuredClone(current)) },
    (value) => { value.history.push(value.files.find((file) => file.kind === 'blockmap')) },
    (value) => {
      for (const version of ['0.2.10', '0.2.11', '0.2.12']) {
        const fileName = `XingMang-AI-Manager-${version}-Setup.exe`
        const key = `xingmang/releases/${version}/${fileName}`
        value.history.push({ ...value.history[0], fileName, version, key, url: `${PUBLIC_BASE}${key}` })
      }
    },
  ]) {
    const altered = structuredClone(previous)
    mutate(altered)
    const store = memoryStore({ previous: altered })
    await assert.rejects(syncManagerRelease(optionsFor(local, store)), /无效|历史/)
    assert.equal(store.events.length, 0)
  }
})

test('history-only mode reads every installer back and records an older release without changing the offered files', async (t) => {
  const previous = await upgrade(t, null, '0.2.18')
  const local = keepInstallersOnly(fixture(t, { version: '0.2.15', platforms: ['windows', 'macos'] }))
  const store = memoryStore({ previous })
  const index = await syncManagerRelease({ ...optionsFor(local, store), installersOnly: true, historyOnly: true })
  assert.equal(store.events.filter((event) => event.kind === 'file').length, 0)
  const verified = store.events.filter((event) => event.kind === 'verify')
  assert.equal(verified.length, 3)
  for (const event of verified) {
    assert.match(event.key, /^xingmang\/releases\/0\.2\.15\//)
    assert.equal(event.options.expectedSha256, digest(fs.readFileSync(path.join(local.directory, path.basename(event.key))), 'sha256'))
  }
  assert.equal(index.version, '0.2.18')
  assert.deepEqual(index.files, previous.files)
  assert.deepEqual(historyVersions(index), ['0.2.15'])
  assert.ok(index.history.every((file) => file.kind === 'installer'))
  assert.match(store.events.at(-2).key, /^xingmang\/releases\/0\.2\.18\/indexes\/[a-f0-9]{64}\.json$/)
  assert.deepEqual(store.pointer(), index)
  const repeated = memoryStore({ previous: index })
  assert.deepEqual(await syncManagerRelease({ ...optionsFor(local, repeated), installersOnly: true, historyOnly: true }), index)
})

test('history-only mode never uploads and leaves the pointer alone when a check fails', async (t) => {
  const previous = await upgrade(t, null, '0.2.18')
  const local = keepInstallersOnly(fixture(t, { version: '0.2.15', platforms: ['windows'] }))
  for (const settings of [{ failKey: 'xingmang/releases/0.2.15/XingMang-AI-Manager-0.2.15-Setup.exe' }, { corruptResult: true }]) {
    const store = memoryStore({ previous, ...settings })
    await assert.rejects(syncManagerRelease({ ...optionsFor(local, store), installersOnly: true, historyOnly: true }), /mock missing object|核对回读/)
    assert.ok(store.events.every((event) => event.kind === 'verify'))
    assert.equal(store.pointer(), previous)
  }
})

test('history-only mode refuses a missing index, a current or newer version and a full release directory', async (t) => {
  const local = keepInstallersOnly(fixture(t, { version: '0.2.15', platforms: ['windows'] }))
  const missing = memoryStore()
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, missing), installersOnly: true, historyOnly: true }), /还没有星芒下载清单/)
  const same = memoryStore({ previous: await upgrade(t, null, '0.2.15') })
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, same), installersOnly: true, historyOnly: true }), /只能补/)
  await assert.rejects(syncManagerRelease({ ...optionsFor(fixture(t, { version: '0.2.15' }), memoryStore()), historyOnly: true }), /只能核对已发布的安装包/)
  await assert.rejects(syncManagerRelease({ ...optionsFor(local, memoryStore()), installersOnly: true, historyOnly: 'true' }), /模式无效/)
  for (const store of [missing, same]) assert.ok(store.events.every((event) => event.kind !== 'json'))
})

test('a backfill older than every retained version or with different recorded bytes is refused', async (t) => {
  let index = await upgrade(t, null, '0.2.13')
  for (const version of ['0.2.14', '0.2.15', '0.2.16', '0.2.17']) index = await upgrade(t, index, version)
  const oldest = await buildManagerReleasePlan(keepInstallersOnly(fixture(t, { version: '0.2.12', platforms: ['windows'] })).directory, '0.2.12', { installersOnly: true })
  assert.throws(() => buildManagerHistoryIndex(oldest, index, PUBLIC_BASE), /挤掉/)
  const recorded = await buildManagerReleasePlan(keepInstallersOnly(fixture(t, { version: '0.2.15', platforms: ['windows'], payload: 'rebuilt' })).directory, '0.2.15', { installersOnly: true })
  assert.throws(() => buildManagerHistoryIndex(recorded, index, PUBLIC_BASE), /内容不一致/)
})
