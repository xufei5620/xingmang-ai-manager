// In-memory objects and immutable version receipts. No workflow, network or release credentials.
const { createHash } = require('node:crypto')
const { createBatchManifestFixture } = require('./release-batch-manifest.test-support.cjs')
const { createTestSigner } = require('./service-status-signature.test-support.cjs')
const { signStatus } = require('./service-status-signature.cjs')
const { ARCHITECTURES, releaseArtifactNames } = require('./macos-artifact-names.cjs')

const desktop = ['xm/latest.yml', 'xm/latest-mac.yml', 'api/latest.yml', 'api/latest-mac.yml']
const linux = ['xm/latest-linux.yml', 'xm/latest-linux-arm64.yml']
const roots = [...desktop, ...linux]
const oldTime = '2026-01-01T03:00:00.000Z'
const effectiveAt = '2026-01-02T03:00:00.000Z'
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const clone = (object) => object && { ...object, bytes: Buffer.from(object.bytes) }
const pin = ({ versionId, batchId, bytes }) => ({ versionId, batchId, sha256: hash(bytes) })
const archive = (key) => key.replace('/', '/manifests/0.2.28/')

function fakeRelease({
  wave = 'desktop', version = '1.0.0', cuts = 4, before = [], otherVersion = '0.2.27',
  mode = 'withdraw', status = {}, targets, archiveOnly = false,
} = {}) {
  const { build, pinnedKeys } = createBatchManifestFixture()
  const { privateKey, publicKey } = createTestSigner()
  const rootKeys = wave === 'desktop' ? desktop : linux
  const objects = new Map()
  const versions = new Map()
  const receipts = new Map()
  const operations = new Map()
  const packages = new Map()
  const writes = []
  const audits = []
  const signatures = []
  const batchId = wave + '-batch-1'
  const record = { wave, batchId, version: archiveOnly ? '0.2.28' : version, roots: {}, statuses: {}, artifacts: {} }
  const request = {
    mode: archiveOnly ? 'archive' : mode,
    targets: targets || rootKeys.slice(), operator: 'fixture', effectiveAt, operationId: 'approved-1',
  }
  const staged = new Map()
  const input = { record, request, staged }
  function replace(key, bytes, batch) {
    const object = { versionId: 'obj-' + (versions.size + 1), batchId: batch, bytes: Buffer.from(bytes) }
    object.etag = '"' + hash(object.bytes).slice(0, 32) + '"'
    versions.set(object.versionId, { key, object: clone(object) })
    objects.set(key, object)
    return pin(object)
  }
  function manifest(key, number, overrides = {}) {
    const [site, name] = key.split('/')
    const { bytes, artifacts } = build({ site, name, version: number, ...overrides })
    if (name === 'latest-mac.yml' && number === '0.2.28') {
      for (const arch of ARCHITECTURES) {
        const { dmg } = releaseArtifactNames(number, arch)
        artifacts.set(dmg, Buffer.from(site + '/' + dmg))
      }
    }
    for (const [file, content] of artifacts) packages.set(site + '/' + file, content)
    return bytes
  }
  for (const key of roots) {
    const index = rootKeys.indexOf(key)
    const cut = index >= 0 && index < cuts && !archiveOnly
    const prior = index < 0 ? otherVersion : (before[index] || '0.2.27')
    const original = { ...replace(key, manifest(key, prior), index < 0 ? 'other-wave' : 'earlier'), version: prior }
    const darwin = key.endsWith('-mac.yml')
    if (darwin && prior === '0.2.28') original.minimumSystemVersion = '22.0.0'
    const live = cut ? { ...replace(key, manifest(key, version), batchId), version } : { ...original }
    const entry = { live }
    record.roots[key] = entry
    if (index < 0) continue
    entry.before = original
    if (cut) {
      if (darwin) live.minimumSystemVersion = '22.5.0'
      entry.candidate = { batchId, sha256: live.sha256, ...(darwin ? { minimumSystemVersion: live.minimumSystemVersion } : {}) }
    }
    const bytes = manifest(key, '0.2.28')
    const backup = archiveOnly
      ? { batchId, sha256: hash(bytes), versionId: null }
      : replace(archive(key), bytes, 'recovery-28')
    if (archiveOnly) staged.set(key, bytes)
    if (darwin) backup.minimumSystemVersion = '22.0.0'
    entry.archive = backup
  }
  for (const [key, bytes] of packages) {
    if (!key.includes('0.2.28')) continue
    const approved = archiveOnly
      ? { batchId, sha256: hash(bytes), versionId: null }
      : replace(key, bytes, 'recovery-28')
    record.artifacts[key] = { ...approved, size: bytes.length }
  }
  const sign = (plain) => signStatus(plain, privateKey, [publicKey])
  for (const site of ['xm', 'api']) {
    const data = sign({ updatedAt: oldTime, badVersions: [], ...status[site] })
    record.statuses[site] = replace(site + '/service-status.json', Buffer.from(JSON.stringify(data)), 'initial')
  }

  let releaseLock = Promise.resolve()
  const host = {
    pinnedKeys, statusKeys: [publicKey],
    lockName: 'update-feed', conditionalWrites: true,
    async withReleaseLock(name, run) {
      if (name !== 'update-feed') throw Error('wrong lock')
      const result = releaseLock.then(() => run(host))
      releaseLock = result.then(() => {}, () => {})
      return result
    },
    async read(key) { return clone(objects.get(key)) || null },
    async readVersion(key, id) {
      const previous = versions.get(id)
      return previous?.key === key ? clone(previous.object) : null
    },
    async readArtifact(site, name) { return packages.get(site + '/' + name) },
    async verifyArtifact() { return true },
    async signStatus(site, value) { signatures.push(site); return sign(value) },
    async readOperation(id) { return operations.get(id) ?? null },
    async reserveOperation(id, intent) {
      if (!operations.has(id)) operations.set(id, intent)
      return operations.get(id) === intent
    },
    async receipt(token) { return receipts.get(token) || null },
    async compareExchange(action) {
      const { key, expected, expectedSha256, expectedBatchId, ifMatch, ifNoneMatch } = action
      const prior = objects.get(key)
      if (prior ? prior.versionId !== expected || prior.batchId !== expectedBatchId || hash(prior.bytes) !== expectedSha256 || ifMatch !== prior.etag
        : expected !== null || expectedBatchId !== null || ifNoneMatch !== '*') throw Error('CAS')
      return commit(action)
    },
    async putUnderLock(action) { return commit(action) },
    async verifyClients() { return true },
    async audit(event) { audits.push(event) },
  }
  function commit({ key, batchId, bytes, token }) {
    if (receipts.has(token)) throw Error('duplicate write')
    const stamp = replace(key, bytes, batchId)
    receipts.set(token, stamp)
    writes.push(key)
    return stamp
  }
  return { host, input, writes, signatures, audits, objects, versions, receipts, packages, replace, manifest, sign }
}

module.exports = { fakeRelease, archive, pin, desktop, linux, roots, hash }
