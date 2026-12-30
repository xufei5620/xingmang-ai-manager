const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const fc = require('fast-check')
const YAML = require('yaml')
const { builderArtifactNames, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { renameMacosChipArtifacts } = require('./rename-macos-chip-artifacts.cjs')
const {
  architectureArtifactNames,
  assertMacosReleaseManifest,
  buildMergedMetadataDocument,
  mergeMacosFreeArchitectureOutputs,
} = require('./merge-macos-free-artifacts.cjs')
const { parseLatestMacMetadata } = require('./verify-macos-free-artifacts.cjs')

const version = '0.2.28'

function temporaryOutputDirectory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-macos-merge-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const outputDirectory = path.join(root, `release-free-${version}`)
  fs.mkdirSync(outputDirectory)
  return outputDirectory
}

function sha512(text) {
  return createHash('sha512').update(text).digest('base64')
}

function writeStage(outputDirectory, architecture, overrides = {}) {
  const directory = path.join(outputDirectory, `arch-${architecture}`)
  fs.mkdirSync(directory)
  const [dmgName, zipName, blockmapName] = architectureArtifactNames(version, architecture)
  const zipBody = `zip-${architecture}`
  fs.writeFileSync(path.join(directory, dmgName), `dmg-${architecture}`)
  fs.writeFileSync(path.join(directory, zipName), zipBody)
  fs.writeFileSync(path.join(directory, blockmapName), `blockmap-${architecture}`)
  const document = {
    version,
    files: [{
      url: zipName,
      sha512: sha512(zipBody),
      size: Buffer.byteLength(zipBody),
      blockMapSize: 32,
    }],
    path: zipName,
    sha512: sha512(zipBody),
    releaseDate: `2026-09-19T0${architecture === 'arm64' ? 1 : 2}:00:00.000Z`,
    ...overrides,
  }
  // electron-builder leaves its own unpacked tree behind; the merge is expected
  // to drop it rather than carry it into a release directory.
  fs.mkdirSync(path.join(directory, `mac-${architecture}`))
  fs.writeFileSync(path.join(directory, `mac-${architecture}`, 'placeholder'), 'app')
  fs.writeFileSync(path.join(directory, 'builder-effective-config.yaml'), 'effective: true')
  fs.writeFileSync(path.join(directory, 'latest-mac.yml'), YAML.stringify(document, { lineWidth: 0 }))
  return { directory, architecture, names: [dmgName, zipName, blockmapName], document }
}

function bothStages(outputDirectory) {
  return [
    { architecture: 'arm64', directory: path.join(outputDirectory, 'arch-arm64') },
    { architecture: 'x64', directory: path.join(outputDirectory, 'arch-x64') },
  ]
}

test('merges two unsigned builder outputs into a classic candidate and preserves its floor through renaming', (t) => {
  const outputDirectory = temporaryOutputDirectory(t)
  const arm64 = writeStage(outputDirectory, 'arm64')
  const x64 = writeStage(outputDirectory, 'x64')

  const result = mergeMacosFreeArchitectureOutputs({
    outputDirectory,
    version,
    stages: bothStages(outputDirectory),
  })

  assert.equal(result.outputDirectory, outputDirectory)
  assert.deepEqual(
    fs.readdirSync(outputDirectory).sort(),
    [...arm64.names, ...x64.names, 'latest-mac.yml'].sort(),
  )
  assert.equal(fs.existsSync(arm64.directory), false)
  assert.equal(fs.existsSync(x64.directory), false)

  const metadata = parseLatestMacMetadata(
    fs.readFileSync(result.metadataPath, 'utf8'),
    version,
    [...arm64.names, ...x64.names],
  )
  assert.equal(metadata.rawPrimaryPath, arm64.document.path)
  assert.deepEqual(metadata.files.map((entry) => entry.rawUrl), [
    arm64.document.path,
    x64.document.path,
  ])
  assert.deepEqual(metadata.files.map((entry) => entry.size), [
    arm64.document.files[0].size,
    x64.document.files[0].size,
  ])

  // Whatever else electron-builder wrote into the primary architecture's
  // manifest has to survive: the merge only replaces the file list.
  const merged = YAML.parse(fs.readFileSync(result.metadataPath, 'utf8'))
  assert.equal(merged.releaseDate, arm64.document.releaseDate)
  assert.deepEqual(merged.files.map((entry) => entry.blockMapSize), [32, 32])
  assert.equal(merged.minimumSystemVersion, '22.0.0')
  assert.throws(() => assertMacosReleaseManifest(merged, { requireSignatures: false }), /arm64.*x64/)

  renameMacosChipArtifacts({ outputDirectory, version })
  const candidate = YAML.parse(fs.readFileSync(result.metadataPath, 'utf8'))
  assert.equal(candidate.minimumSystemVersion, '22.0.0')
  assert.doesNotThrow(() => assertMacosReleaseManifest(candidate, { requireSignatures: false }))
  assert.throws(() => assertMacosReleaseManifest(candidate), /xingmangSignature/)
})

test('checks both classic minimums before moving files, even when only the second stage conflicts', (t) => {
  for (const architecture of ['arm64', 'x64']) {
    for (const minimumSystemVersion of ['22.5.0', '13.0.0', '22.0', '022.0.0', '22.0.0 ', 22, null]) {
      const outputDirectory = temporaryOutputDirectory(t)
      for (const arch of ['arm64', 'x64']) {
        writeStage(outputDirectory, arch, { minimumSystemVersion: arch === architecture ? minimumSystemVersion : '22.0.0' })
      }
      assert.throws(() => mergeMacosFreeArchitectureOutputs({
        outputDirectory, version, stages: bothStages(outputDirectory),
      }), /minimumSystemVersion/)
      assert.deepEqual(fs.readdirSync(outputDirectory).sort(), ['arch-arm64', 'arch-x64'])
    }
  }
})

test('refuses to inherit one architecture’s floor or carry a signature over a URL change', (t) => {
  const outputDirectory = temporaryOutputDirectory(t)
  const arm64 = writeStage(outputDirectory, 'arm64', { minimumSystemVersion: '22.0.0' })
  const x64 = writeStage(outputDirectory, 'x64')
  assert.throws(() => buildMergedMetadataDocument([arm64, x64]), /minimumSystemVersion/)
  x64.document.minimumSystemVersion = '22.0.0'
  x64.document.files[0].xingmangSiteSignature = sha512('stale')
  fs.writeFileSync(path.join(x64.directory, 'latest-mac.yml'), YAML.stringify(x64.document))
  assert.throws(() => mergeMacosFreeArchitectureOutputs({
    outputDirectory, version, stages: bothStages(outputDirectory),
  }), /签名/)
})

test('never assigns the classic floor to earlier releases and checks both declarations when present', () => {
  const otherVersion = '0.2.27'
  const stages = ['arm64', 'x64'].map((architecture) => {
    const file = { url: builderArtifactNames(otherVersion, architecture).zip, sha512: sha512(architecture) }
    return { architecture, document: { version: otherVersion, files: [file], path: file.url, sha512: file.sha512 } }
  })
  assert.equal(Object.hasOwn(buildMergedMetadataDocument(stages), 'minimumSystemVersion'), false)
  stages[0].document.minimumSystemVersion = '23.1.0'
  for (const floor of [undefined, '23.2.0', '23.1', '023.1.0', '23.1.0-alpha', '99999999999999999.0.0']) {
    stages[1].document.minimumSystemVersion = floor
    assert.throws(() => buildMergedMetadataDocument(stages), /minimumSystemVersion/)
  }
  stages[1].document.minimumSystemVersion = '23.1.0'
  assert.equal(buildMergedMetadataDocument(stages).minimumSystemVersion, '23.1.0')
})

test('requires the exact Darwin floor for every 1.0+ architecture before merging and on the final manifest', () => {
  for (const version of ['1.0.0', '1.2.3', '2.0.0']) {
    const stages = ['arm64', 'x64'].map((architecture) => {
      const file = { url: builderArtifactNames(version, architecture).zip, sha512: sha512(architecture) }
      return { architecture, document: { version, files: [file], path: file.url, sha512: file.sha512 } }
    })
    assert.throws(() => buildMergedMetadataDocument(stages), /minimumSystemVersion/)
    for (const stage of stages) stage.document.minimumSystemVersion = '22.5.0'
    assert.equal(buildMergedMetadataDocument(stages).minimumSystemVersion, '22.5.0')
    const final = signedShape(version, '22.5.0')
    assert.doesNotThrow(() => assertMacosReleaseManifest(final))
    for (const minimumSystemVersion of [undefined, '13.4', '13.4.0', '22.0.0', '22.4.0', '22.6.0', '22.5.0 ', null]) {
      for (const stage of stages) {
        stage.document.minimumSystemVersion = minimumSystemVersion
        assert.throws(() => buildMergedMetadataDocument(stages), /minimumSystemVersion/)
        stage.document.minimumSystemVersion = '22.5.0'
      }
      for (const requireSignatures of [false, true]) {
        assert.throws(() => assertMacosReleaseManifest({ ...final, minimumSystemVersion }, { requireSignatures }), /minimumSystemVersion/)
      }
    }
  }
})

function signedShape(version = '0.2.28', minimumSystemVersion = '22.0.0') {
  const files = ['arm64', 'x64'].map((arch) => ({
    url: releaseArtifactNames(version, arch).zip,
    sha512: sha512(arch),
    xingmangSignature: sha512(`v1-${arch}`),
    xingmangSiteSignature: sha512(`v2-${arch}`),
  }))
  return { version, minimumSystemVersion, files, path: files[0].url, sha512: files[0].sha512 }
}

test('requires both canonical signature fields per final URL unless explicitly checking a candidate', () => {
  const document = signedShape()
  document.files.reverse()
  assert.doesNotThrow(() => assertMacosReleaseManifest(document))
  for (const index of [0, 1]) {
    for (const field of ['xingmangSignature', 'xingmangSiteSignature']) {
      const partial = signedShape()
      delete partial.files[index][field]
      assert.doesNotThrow(() => assertMacosReleaseManifest(partial, { requireSignatures: false }))
      assert.throws(() => assertMacosReleaseManifest(partial, { requireSignatures: null }), new RegExp(field))
      for (const invalid of [undefined, null, '', ' ', 12, sha512('v1') + '!', Buffer.alloc(63).toString('base64')]) {
        partial.files[index][field] = invalid
        assert.throws(() => assertMacosReleaseManifest(partial), new RegExp(field))
      }
    }
  }
})

test('never normalizes extra characters in an exact release URL or a signed field', () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 1 }),
    fc.constantFrom('url', 'sha512', 'xingmangSignature', 'xingmangSiteSignature'),
    fc.string({ minLength: 1 }),
    (index, field, suffix) => {
      const document = signedShape()
      document.files[index][field] += suffix
      assert.throws(() => assertMacosReleaseManifest(document), /arm64.*x64|sha512|xingmangSignature|xingmangSiteSignature/)
    },
  ))
})

test('rejects missing, duplicate, extra or non-final URLs, wrong primary digests and lost classic floors before signing', () => {
  for (const [change, reason] of [
    [(doc) => { doc.files.pop() }, /arm64.*x64/],
    [(doc) => { doc.files[1] = doc.files[0] }, /arm64.*x64/],
    [(doc) => { doc.files.push({ ...doc.files[0], url: 'extra.dmg' }) }, /arm64.*x64/],
    [(doc) => { doc.files[1].url = builderArtifactNames(version, 'x64').zip }, /arm64.*x64/],
    [(doc) => { doc.files[1].url = releaseArtifactNames('1.0.0', 'x64').zip }, /arm64.*x64/],
    [(doc) => { doc.files[1].url = './' + doc.files[1].url }, /arm64.*x64/],
    [(doc) => { doc.files[1].sha512 += '!' }, /sha512/],
    [(doc) => { doc.path = doc.files[1].url }, /path.*sha512/],
    [(doc) => { doc.path = doc.path.toLowerCase() }, /path.*sha512/],
    [(doc) => { delete doc.minimumSystemVersion }, /minimumSystemVersion/],
    [(doc) => { doc.minimumSystemVersion = '22.5.0' }, /minimumSystemVersion/],
  ]) {
    const doc = signedShape()
    change(doc)
    assert.throws(() => assertMacosReleaseManifest(doc, { requireSignatures: false }), reason)
    assert.throws(() => assertMacosReleaseManifest(doc), reason)
  }
})

test('refuses a staging directory whose manifest describes another build', (t) => {
  const foreignZip = `XingMang-AI-Manager-${version}-x64.zip`
  const foreignDigest = sha512('zip-x64')
  for (const [overrides, expected] of [
    [{ version: '9.9.9' }, /版本/],
    [{
      files: [{ url: foreignZip, sha512: foreignDigest, size: 7 }],
      path: foreignZip,
      sha512: foreignDigest,
    }, /主更新文件必须是预期架构/],
  ]) {
    const outputDirectory = temporaryOutputDirectory(t)
    writeStage(outputDirectory, 'arm64', overrides)
    writeStage(outputDirectory, 'x64')
    assert.throws(() => mergeMacosFreeArchitectureOutputs({
      outputDirectory,
      version,
      stages: bothStages(outputDirectory),
    }), expected)
  }
})

test('refuses a staging directory carrying an artifact it did not build', (t) => {
  const outputDirectory = temporaryOutputDirectory(t)
  const arm64 = writeStage(outputDirectory, 'arm64')
  writeStage(outputDirectory, 'x64')
  fs.writeFileSync(
    path.join(arm64.directory, `XingMang-AI-Manager-${version}-x64.zip`),
    'foreign',
  )

  assert.throws(() => mergeMacosFreeArchitectureOutputs({
    outputDirectory,
    version,
    stages: bothStages(outputDirectory),
  }), /非预期 ZIP\/DMG\/blockmap/)
})

test('never overwrites something already sitting in the release directory', (t) => {
  const outputDirectory = temporaryOutputDirectory(t)
  const arm64 = writeStage(outputDirectory, 'arm64')
  writeStage(outputDirectory, 'x64')
  const occupied = path.join(outputDirectory, arm64.names[1])
  fs.writeFileSync(occupied, 'existing')

  assert.throws(() => mergeMacosFreeArchitectureOutputs({
    outputDirectory,
    version,
    stages: bothStages(outputDirectory),
  }), /已存在同名产物/)
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'existing')
  // Nothing may move before every check has passed, or a rejected merge leaves
  // a directory that looks half-released.
  assert.equal(fs.existsSync(path.join(outputDirectory, arm64.names[0])), false)
  assert.equal(fs.existsSync(arm64.directory), true)
})

test('only ever deletes staging directories directly under the release directory', (t) => {
  const outputDirectory = temporaryOutputDirectory(t)
  writeStage(outputDirectory, 'arm64')
  writeStage(outputDirectory, 'x64')

  assert.throws(() => mergeMacosFreeArchitectureOutputs({
    outputDirectory,
    version,
    stages: [
      { architecture: 'arm64', directory: outputDirectory },
      { architecture: 'x64', directory: path.join(outputDirectory, 'arch-x64') },
    ],
  }), /直接子目录/)
  assert.equal(fs.existsSync(path.join(outputDirectory, 'arch-arm64')), true)

  assert.throws(() => mergeMacosFreeArchitectureOutputs({
    outputDirectory,
    version,
    stages: [{ architecture: 'arm64', directory: path.join(outputDirectory, 'arch-arm64') }],
  }), /arm64、x64 顺序/)
})
