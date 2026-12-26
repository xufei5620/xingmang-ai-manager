const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { test } = require('node:test')
const { gzipSync } = require('node:zlib')
const fc = require('fast-check')
const YAML = require('yaml')
const { createBatchManifestFixture } = require('./release-batch-manifest.test-support.cjs')
const { MAX_ARTIFACT_BYTES, MAX_BLOCKMAP_BYTES, MAX_METADATA_BYTES } = require('./update-release-utils.cjs')
const { verifyBatchManifest } = require('./release-batch-manifest.cjs')

const { pinnedKeys, build } = createBatchManifestFixture()
const windows = 'latest.yml'
const mac = 'latest-mac.yml'
const linux = 'latest-linux.yml'
const armLinux = 'latest-linux-arm64.yml'

function fixture(name = mac, site = 'xm', version = '0.2.28') {
  const { bytes, artifacts } = build({ site, name, version })
  const reads = []
  const checks = []
  const options = {
    site, name, expected: version, bytes, pinnedKeys,
    async readArtifact(path) {
      reads.push(path)
      return artifacts.get(path)
    },
    async verifyArtifact(entry) {
      checks.push(entry)
      return true
    },
  }
  return { options, artifacts, reads, checks }
}

function edit(bytes, change) {
  const document = YAML.parse(bytes.toString())
  change(document)
  return Buffer.from(YAML.stringify(document))
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

test('rejects invalid inputs, cross-site keys and incomplete backups before any artifact read', async () => {
  const { options, reads } = fixture()
  for (const override of [
    { bytes: options.bytes.toString() }, { bytes: Buffer.alloc(0) }, { bytes: Buffer.alloc(MAX_METADATA_BYTES + 1) },
    { bytes: Buffer.concat([options.bytes, Buffer.from([35, 255])]) },
    { bytes: Buffer.concat([options.bytes, Buffer.from('version: 0.2.28\n')]) },
    { site: 'api' }, { site: 'unknown' }, { name: '../latest-mac.yml' }, { name: windows },
    { expected: '0.2.27' }, { expected: '0.2.28-alpha' }, { live: '0.2.27' }, { live: '0.2.28' },
    { live: null }, { live: '1.0.0/pre' }, { pinnedKeys: [] }, { pinnedKeys: createBatchManifestFixture().pinnedKeys },
    { readArtifact: undefined }, { verifyArtifact: undefined },
  ]) {
    await assert.rejects(verifyBatchManifest({ ...options, ...override }))
  }
  assert.deepEqual(reads, [])
})

test('requires both signatures on every file, including both Mac architectures at both sites', async () => {
  for (const [name, site] of [[windows, 'xm'], [windows, 'api'], [mac, 'xm'], [mac, 'api'], [linux, 'xm'], [armLinux, 'xm']]) {
    const { options, reads } = fixture(name, site)
    const other = build({ site: site === 'xm' ? 'api' : 'xm', name, version: options.expected })
    await assert.rejects(verifyBatchManifest({ ...options, bytes: other.bytes }))
    for (let index = 0; index < (name === mac ? 2 : 1); index++) {
      for (const field of ['xingmangSignature', 'xingmangSiteSignature']) {
        for (const value of [undefined, Buffer.alloc(64).toString('base64')]) {
          const bytes = edit(options.bytes, ({ files }) => { files[index][field] = value })
          const original = Buffer.from(bytes)
          await assert.rejects(verifyBatchManifest({ ...options, bytes, live: '1.0.0' }), /签名/)
          assert.deepEqual(bytes, original)
        }
      }
    }
    assert.deepEqual(reads, [])
  }
})

test('refuses non-canonical signature text even if it decodes to the same bytes', async () => {
  const { options, reads } = fixture(mac, 'api')
  for (const field of ['xingmangSignature', 'xingmangSiteSignature']) {
    const bytes = edit(options.bytes, ({ files }) => {
      const signature = files[1][field]
      files[1][field] = `!${signature}`
      assert.deepEqual(Buffer.from(files[1][field], 'base64'), Buffer.from(signature, 'base64'))
    })
    await assert.rejects(verifyBatchManifest({ ...options, bytes }), /签名/)
  }
  assert.deepEqual(reads, [])
})

test('requires the exact signed inventory for the platform and a three-part Mac system minimum', async () => {
  const { options, reads } = fixture()
  for (const change of [
    (doc) => { doc.files.pop() },
    (doc) => { doc.path = doc.path.toLowerCase() },
    (doc) => { doc.files[1].url = '../other.zip' },
    (doc) => { doc.files[1].size = undefined },
    (doc) => { doc.files[1].size = String(doc.files[1].size) },
    (doc) => { doc.files[1].size = MAX_ARTIFACT_BYTES + 1 },
    (doc) => { doc.minimumSystemVersion = undefined },
    (doc) => { doc.minimumSystemVersion = '13.4' },
    (doc) => { doc.minimumSystemVersion = '22.4.0-beta' },
  ]) {
    await assert.rejects(verifyBatchManifest({ ...options, bytes: edit(options.bytes, change) }))
  }
  assert.deepEqual(reads, [])
  for (const [name, site, wrongName] of [[linux, 'api', linux], [linux, 'xm', armLinux], [armLinux, 'xm', windows]]) {
    const invalid = fixture(name, site)
    await assert.rejects(verifyBatchManifest({ ...invalid.options, name: wrongName }))
    assert.deepEqual(invalid.reads, [])
  }
})

test('hashes the exact final YAML and preserves rollback-specific metadata without signing it again', async () => {
  const { options } = fixture(mac, 'api')
  const original = Buffer.from(options.bytes)
  const variants = [
    original,
    Buffer.from(original.toString().replaceAll('\n', '\r\n')),
    Buffer.concat([original, Buffer.from('# comment\n')]),
    edit(original, (doc) => { doc.releaseNotes = '回退版' }),
  ]
  const hashes = new Set()
  for (const bytes of variants) {
    const result = await verifyBatchManifest({ ...options, live: '1.0.0', bytes })
    assert.equal(result.version, '0.2.28')
    assert.equal(result.minimumSystemVersion, YAML.parse(bytes.toString()).minimumSystemVersion)
    assert.equal(result.sha256, sha256(bytes))
    hashes.add(result.sha256)
  }
  assert.equal(hashes.size, variants.length)
  const altered = edit(original, (doc) => { doc.minimumSystemVersion = '22.4.1' })
  await assert.rejects(verifyBatchManifest({ ...options, live: '1.0.0', bytes: altered }), /Darwin 22\.0\.0/)
  assert.deepEqual(options.bytes, original)
})

test('checks every installer and required blockmap, returning only reproducible evidence', async () => {
  for (const [name, site] of [[windows, 'xm'], [windows, 'api'], [mac, 'xm'], [mac, 'api'], [linux, 'xm'], [armLinux, 'xm']]) {
    const { options, checks, artifacts, reads } = fixture(name, site, '1.0.0')
    const result = await verifyBatchManifest(options)
    assert.equal(result.minimumSystemVersion, name === mac ? '22.5.0' : null)
    const installers = [...artifacts.keys()].filter((path) => !path.endsWith('.blockmap'))
    assert.deepEqual(reads.sort(), [...artifacts.keys()].sort())
    assert.deepEqual(checks.map(({ encodedPath }) => encodedPath), installers)
    for (const check of checks) {
      const bytes = artifacts.get(check.encodedPath)
      assert.deepEqual(check, { site, name, version: '1.0.0', encodedPath: check.encodedPath, bytes })
      assert.notEqual(check.bytes, bytes)
    }
    assert.deepEqual(result.artifacts, installers.map((encodedPath) => {
      const bytes = artifacts.get(encodedPath)
      const map = artifacts.get(`${encodedPath}.blockmap`)
      return {
        encodedPath,
        size: bytes.length,
        sha256: sha256(bytes),
        sha512: createHash('sha512').update(bytes).digest('base64'),
        blockmap: map ? { size: map.length, sha256: sha256(map) } : null,
      }
    }))
  }
})

test('only the signed status may set rollout for the recovery or 1.0 installer manifest', async () => {
  for (const name of [windows, mac, linux, armLinux]) {
    for (const version of ['0.2.28', '1.0.0']) {
      const { options } = fixture(name, 'xm', version)
      for (const percent of [0, 25, 100, '100', null]) {
        const bytes = edit(options.bytes, (doc) => { doc.stagingPercentage = percent })
        await assert.rejects(verifyBatchManifest({ ...options, bytes }), /清单.*放量/)
      }
    }
  }
})

test('fails closed on missing, malformed or oversized blockmaps, even on the second Mac ZIP', async () => {
  for (const name of [windows, mac]) {
    const { options, artifacts } = fixture(name)
    const path = [...artifacts.keys()].at(-1)
    assert.match(path, /\.blockmap$/)
    for (const bad of [undefined, Buffer.alloc(0), Buffer.alloc(MAX_BLOCKMAP_BYTES + 1), Buffer.from('html'), gzipSync('{}')]) {
      artifacts.set(path, bad)
      await assert.rejects(verifyBatchManifest(options), /blockmap/)
    }
  }
})

test('requires explicit acceptance of the same bytes and protects the bucket from verifier mutations', async () => {
  const { options, artifacts } = fixture()
  const [path, original] = artifacts.entries().next().value
  const snapshot = Buffer.from(original)
  for (const value of [undefined, 1, false, 'true', { verified: true }]) {
    await assert.rejects(verifyBatchManifest({ ...options, verifyArtifact: async () => value }))
  }
  await assert.rejects(verifyBatchManifest({
    ...options,
    verifyArtifact: async (entry) => {
      entry.bytes[0] ^= 1
      return true
    },
  }))
  assert.deepEqual(artifacts.get(path), snapshot)
  await assert.rejects(verifyBatchManifest({ ...options, readArtifact: async () => new Uint8Array(original) }))
  await assert.rejects(verifyBatchManifest({ ...options, readArtifact: async () => Buffer.alloc(0) }))
  for (const callback of ['readArtifact', 'verifyArtifact']) {
    await assert.rejects(verifyBatchManifest({
      ...options,
      [callback]: async () => { throw new Error('sensitive adapter detail') },
    }), (error) => !error.message.includes('sensitive adapter detail'))
  }
})

test('rejects missing or truncated packages and refuses a failure on the final package', async () => {
  const { options, artifacts, checks } = fixture()
  const last = [...artifacts.keys()].filter((key) => key.endsWith('.zip')).at(-1)
  const original = artifacts.get(last)
  for (const bad of [undefined, original.subarray(1)]) {
    artifacts.set(last, bad)
    await assert.rejects(verifyBatchManifest(options))
    assert.equal(checks.some((item) => item.encodedPath === last), false)
  }
  artifacts.set(last, original)
  await assert.rejects(verifyBatchManifest({
    ...options,
    async verifyArtifact(request) {
      assert.ok(Object.isFrozen(request))
      return request.encodedPath !== last
    },
  }), /安装包签名/)
})

test('binds the manifest evidence to the snapshot taken before the first asynchronous read', async () => {
  const { options } = fixture()
  const expected = sha256(options.bytes)
  const pending = verifyBatchManifest(options)
  options.bytes.fill(0)
  const result = await pending
  assert.equal(result.sha256, expected)
})

test('rejects arbitrary byte changes to either Mac installer before accepting its extra signature', async () => {
  const { options, artifacts, checks } = fixture()
  const paths = [...artifacts.keys()].filter((path) => path.endsWith('.zip'))
  await fc.assert(fc.asyncProperty(fc.constantFrom(...paths), fc.nat(), fc.integer({ min: 1, max: 255 }), async (path, offset, mask) => {
    const original = artifacts.get(path)
    const modified = Buffer.from(original)
    modified[offset % modified.length] ^= mask
    checks.length = 0
    await assert.rejects(verifyBatchManifest({
      ...options,
      readArtifact: async (key) => key === path ? modified : artifacts.get(key),
    }), /SHA-512/)
    assert.equal(checks.some((entry) => entry.encodedPath === path), false)
  }), { numRuns: 32 })
})
