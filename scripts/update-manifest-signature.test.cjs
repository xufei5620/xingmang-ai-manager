const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createHash, generateKeyPairSync } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const YAML = require('yaml')
const { builderArtifactNames, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const {
  SIGNATURE_FIELD,
  SITE_SIGNATURE_FIELD,
  UpdateSignatureError,
  buildPayload,
  buildSitePayload,
  exportPublicKey,
  loadSigningKey,
  prepareRollbackText,
  readPinnedPublicKeys,
  signManifestText,
  verifyManifestText,
} = require('./update-manifest-signature.cjs')

function keyPair() {
  const { privateKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKey: exportPublicKey(privateKey) }
}

const xm = { site: 'xm' }

// 0.2.18～0.2.26 发布时签出来的样子：只有老格式签名。拿现在的签法签完再去掉分站签名，老签名一个字节都不差。
function legacySigned(text, privateKey, publicKey, options = xm) {
  const document = YAML.parseDocument(signManifestText(text, privateKey, [publicKey], options))
  for (const item of document.get('files').items) item.delete(SITE_SIGNATURE_FIELD)
  return document.toString()
}

function manifestText(version = '0.2.11', installer = Buffer.from(`installer ${version}`)) {
  const file = `XingMang-AI-Manager-${version}-Setup.exe`
  const sha512 = createHash('sha512').update(installer).digest('base64')
  // electron-builder 写出来的样子：顶层 path/sha512 与 files[0] 重复，releaseDate 带引号。
  return {
    file,
    installer,
    text: [
      `version: ${version}`,
      'files:',
      `  - url: ${file}`,
      `    sha512: ${sha512}`,
      `    size: ${installer.length}`,
      `path: ${file}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-09-25T12:00:00.000Z'",
      '',
    ].join('\n'),
  }
}

test('signs every file entry twice and leaves the rest of the manifest untouched', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = manifestText()
  const signed = signManifestText(text, privateKey, [publicKey], xm)
  const original = YAML.parse(text)
  const parsed = YAML.parse(signed)
  assert.equal(typeof parsed.files[0][SIGNATURE_FIELD], 'string')
  assert.equal(typeof parsed.files[0][SITE_SIGNATURE_FIELD], 'string')
  delete parsed.files[0][SIGNATURE_FIELD]
  delete parsed.files[0][SITE_SIGNATURE_FIELD]
  assert.deepEqual(parsed, original)
  // electron-updater 读的其余行一个字节都不变，两个签名只是多出来的两行。
  const added = signed.split('\n').filter((line) => !text.split('\n').includes(line))
  assert.equal(added.length, 2)
  assert.match(added[0], new RegExp(`^    ${SIGNATURE_FIELD}: `))
  assert.match(added[1], new RegExp(`^    ${SITE_SIGNATURE_FIELD}: `))
  assert.equal(verifyManifestText(signed, [publicKey], xm), 1)
})

test('signing is deterministic so a re-run publish uploads identical bytes', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = manifestText()
  assert.equal(signManifestText(text, privateKey, [publicKey], xm), signManifestText(text, privateKey, [publicKey], xm))
})

test('refuses to sign with a key the client does not trust', () => {
  const signer = keyPair()
  const pinned = keyPair()
  assert.throws(() => signManifestText(manifestText().text, signer.privateKey, [pinned.publicKey], xm), /不在客户端内置名单里/)
})

test('refuses to sign or verify without naming exactly one site', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = manifestText()
  for (const site of [undefined, '', 'XM', 'both', 'xm ']) {
    assert.throws(() => signManifestText(text, privateKey, [publicKey], { site }), /--site xm（星芒站）或 --site api（历史站）/)
  }
  const signed = signManifestText(text, privateKey, [publicKey], xm)
  assert.throws(() => verifyManifestText(signed, [publicKey]), /--site xm/)
})

test('the site signature only verifies for the site it was made for', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = manifestText()
  const history = signManifestText(text, privateKey, [publicKey], { site: 'api' })
  assert.equal(verifyManifestText(history, [publicKey], { site: 'api' }), 1)
  // 两套包同版本、同文件名、同一把钥匙：历史站的清单整份拷进星芒站目录，老格式签名照样对得上，分站签名对不上。
  assert.throws(() => verifyManifestText(history, [publicKey], xm), /签的是历史站那套包，不是星芒站的/)
  const main = signManifestText(text, privateKey, [publicKey], xm)
  assert.throws(() => verifyManifestText(main, [publicKey], { site: 'api' }), /签的是星芒站那套包，不是历史站的/)
  // 老格式签名两边一模一样：它不分站，所以新客户端不认它。
  assert.equal(YAML.parse(history).files[0][SIGNATURE_FIELD], YAML.parse(main).files[0][SIGNATURE_FIELD])
})

test('rejects a manifest that carries only the old-format signature', () => {
  const { privateKey, publicKey } = keyPair()
  const old = legacySigned(manifestText().text, privateKey, publicKey)
  assert.throws(() => verifyManifestText(old, [publicKey], xm), /没有分站签名/)
})

test('rejects a manifest whose entry was swapped after signing', () => {
  const { privateKey, publicKey } = keyPair()
  const signed = signManifestText(manifestText().text, privateKey, [publicKey], xm)
  const forged = manifestText('0.2.11', Buffer.from('something else'))
  const tampered = YAML.parse(signed)
  tampered.files[0].sha512 = YAML.parse(forged.text).files[0].sha512
  tampered.sha512 = tampered.files[0].sha512
  assert.throws(() => verifyManifestText(YAML.stringify(tampered), [publicKey], xm), /签名校验不通过/)
})

test('rejects an old signed entry re-announced under a higher version', () => {
  const { privateKey, publicKey } = keyPair()
  const signed = YAML.parse(signManifestText(manifestText('0.2.11').text, privateKey, [publicKey], xm))
  signed.version = '0.2.12'
  assert.throws(() => verifyManifestText(YAML.stringify(signed), [publicKey], xm), /签名校验不通过/)
  // 只换老签名、留着对的分站签名也不行：老客户端还在用老签名。
  const mixed = YAML.parse(signManifestText(manifestText('0.2.11').text, privateKey, [publicKey], xm))
  mixed.files[0][SIGNATURE_FIELD] = YAML.parse(signManifestText(manifestText('0.2.10').text, privateKey, [publicKey], xm)).files[0][SIGNATURE_FIELD]
  assert.throws(() => verifyManifestText(YAML.stringify(mixed), [publicKey], xm), /的 XingMang-AI-Manager-0\.2\.11-Setup\.exe 签名校验不通过/)
})

test('rejects an unsigned manifest and an empty key list', () => {
  const { publicKey } = keyPair()
  assert.throws(() => verifyManifestText(manifestText().text, [publicKey], xm), /没有发布者签名/)
  assert.throws(() => verifyManifestText(manifestText().text, [], xm), /还没有内置/)
})

test('explains a missing or malformed signing secret by name', () => {
  assert.throws(() => loadSigningKey(''), /XINGMANG_UPDATE_SIGNING_KEY/)
  assert.throws(() => loadSigningKey('not a key'), /不是有效的私钥/)
  const { privateKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const encoded = rsa.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  assert.throws(() => loadSigningKey(encoded), /不是 Ed25519/)
  const { privateKey } = keyPair()
  const good = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  assert.equal(exportPublicKey(loadSigningKey(`${good}\n`)), exportPublicKey(privateKey))
})

test('builds the payloads the clients verify and refuses line breaks', () => {
  // 与 electron/update-package-signature.test.ts 的同名断言逐字一致；改一边必须改另一边。
  // 老格式是已经装在客户电脑上的 0.2.26 及更早版本在认的，一个字都不能改。
  assert.equal(
    buildPayload('0.2.11', 'a.exe', 'abc=='),
    'xingmang-update-signature/v1\nversion=0.2.11\nurl=a.exe\nsha512=abc==\n',
  )
  assert.throws(() => buildPayload('0.2.11', 'a.exe\nsha512=x', 'abc=='), UpdateSignatureError)
  assert.equal(
    buildSitePayload('api', '0.2.27', 'a.exe', 'abc=='),
    'xingmang-update-signature/v2\nsite=api\nversion=0.2.27\nurl=a.exe\nsha512=abc==\n',
  )
  assert.throws(() => buildSitePayload('xm', '0.2.27', 'a.exe\nsha512=x', 'abc=='), UpdateSignatureError)
  assert.throws(() => buildSitePayload('xm\nsite=api', '0.2.27', 'a.exe', 'abc=='), UpdateSignatureError)
})

test('reads the pinned keys from the client source, tolerating CRLF', () => {
  const source = "x\n// update-signing-keys:begin\r\nexport const k = [\r\n  'QUJD',\r\n  'REVG',\r\n]\r\n// update-signing-keys:end\n"
  assert.deepEqual(readPinnedPublicKeys(source), ['QUJD', 'REVG'])
  assert.throws(() => readPinnedPublicKeys('no markers'), /起止标记/)
  // 真实源码的标记必须一直在：发布时就是从这里读公钥的。
  assert.ok(Array.isArray(readPinnedPublicKeys()))
})

function releaseDirectory(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-release-assets-'))
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), bytes)
  return { directory, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

test('rollback re-signs a pre-signature backup only when GitHub Release has the same bytes', () => {
  const { privateKey, publicKey } = keyPair()
  const legacy = manifestText('0.2.10')
  const assets = releaseDirectory({ [legacy.file]: legacy.installer })
  try {
    const result = prepareRollbackText(legacy.text, { releaseDir: assets.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' })
    assert.equal(result.action, 'signed')
    assert.equal(verifyManifestText(result.text, [publicKey], xm), 1)
  } finally { assets.cleanup() }
})

test('rollback adds the site signature to an old-format backup and keeps its old signature as it was', () => {
  const { privateKey, publicKey } = keyPair()
  const backup = manifestText('0.2.26')
  const old = legacySigned(backup.text, privateKey, publicKey)
  const assets = releaseDirectory({ [backup.file]: backup.installer })
  try {
    // 换过钥匙以后也一样：老签名是旧钥匙签的，只认旧钥匙的老客户端照样认；分站签名用现在这把签。
    const next = keyPair()
    const result = prepareRollbackText(old, { releaseDir: assets.directory, privateKey: next.privateKey, pinnedKeys: [publicKey, next.publicKey], site: 'xm' })
    assert.equal(result.action, 'site-signed')
    assert.equal(verifyManifestText(result.text, [publicKey, next.publicKey], xm), 1)
    assert.equal(YAML.parse(result.text).files[0][SIGNATURE_FIELD], YAML.parse(old).files[0][SIGNATURE_FIELD])
  } finally { assets.cleanup() }
})

test('rollback only adds a site signature after the old signature and GitHub Release both check out', () => {
  const { privateKey, publicKey } = keyPair()
  const backup = manifestText('0.2.26')
  const old = legacySigned(backup.text, privateKey, publicKey)
  const genuine = releaseDirectory({ [backup.file]: backup.installer })
  const swapped = releaseDirectory({ [backup.file]: Buffer.from('the genuine installer') })
  const missing = releaseDirectory({})
  try {
    // 老签名是别的钥匙签的：不替它补任何东西。
    const attacker = keyPair()
    const forged = legacySigned(backup.text, attacker.privateKey, attacker.publicKey)
    assert.throws(() => prepareRollbackText(forged, { releaseDir: genuine.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' }), /签名校验不通过/)
    // 老签名不分站：桶里这份要是历史站那套的包，GitHub Release（只放星芒站那套）对不上，停下。
    assert.throws(() => prepareRollbackText(old, { releaseDir: swapped.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' }), /SHA-512 不一致/)
    // 第二个来源缺席：不补分站签名，原样退回，老客户端照样退得回去。
    assert.deepEqual(
      prepareRollbackText(old, { releaseDir: missing.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' }),
      { text: old, action: 'legacy-signed', missing: backup.file },
    )
  } finally {
    genuine.cleanup()
    swapped.cleanup()
    missing.cleanup()
  }
})

test('rollback never re-signs a history-site backup', () => {
  // 历史站那套从 0.2.27 起才有，发布时就带齐两个签名；它的包也不在 GitHub Release 上，没有第二个来源。
  const { privateKey, publicKey } = keyPair()
  const backup = manifestText('0.2.27')
  const assets = releaseDirectory({ [backup.file]: backup.installer })
  try {
    for (const text of [backup.text, legacySigned(backup.text, privateKey, publicKey, { site: 'api' })]) {
      assert.throws(() => prepareRollbackText(text, { releaseDir: assets.directory, privateKey, pinnedKeys: [publicKey], site: 'api' }), /历史站的备份 latest\.yml 没带齐两个签名/)
    }
    const signed = signManifestText(backup.text, privateKey, [publicKey], { site: 'api' })
    assert.deepEqual(prepareRollbackText(signed, { releaseDir: assets.directory, privateKey, pinnedKeys: [publicKey], site: 'api' }), { text: signed, action: 'verified' })
    // 星芒站的备份当历史站的退：分站签名对不上。
    const main = signManifestText(backup.text, privateKey, [publicKey], xm)
    assert.throws(() => prepareRollbackText(main, { releaseDir: assets.directory, privateKey, pinnedKeys: [publicKey], site: 'api' }), /签的是星芒站那套包/)
  } finally { assets.cleanup() }
})

test('rollback refuses a backup where only some signatures are present', () => {
  const { privateKey, publicKey } = keyPair()
  const backup = manifestText('0.2.27')
  const siteOnly = YAML.parseDocument(signManifestText(backup.text, privateKey, [publicKey], xm))
  for (const item of siteOnly.get('files').items) item.delete(SIGNATURE_FIELD)
  assert.throws(
    () => prepareRollbackText(siteOnly.toString(), { releaseDir: '/nonexistent', privateKey, pinnedKeys: [publicKey], site: 'xm' }),
    /只有一部分签名/,
  )
})

test('rollback refuses to vouch for a backup that does not match GitHub Release, and restores it unsigned when the asset is absent', () => {
  const { privateKey, publicKey } = keyPair()
  const legacy = manifestText('0.2.10')
  const swapped = releaseDirectory({ [legacy.file]: Buffer.from('the genuine installer') })
  const missing = releaseDirectory({})
  try {
    assert.throws(
      () => prepareRollbackText(legacy.text, { releaseDir: swapped.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' }),
      /SHA-512 不一致/,
    )
    // 第二个来源缺席时不补签也不拦回退：老客户端照样退得回去。
    assert.deepEqual(
      prepareRollbackText(legacy.text, { releaseDir: missing.directory, privateKey, pinnedKeys: [publicKey], site: 'xm' }),
      { text: legacy.text, action: 'unsigned', missing: legacy.file },
    )
  } finally {
    swapped.cleanup()
    missing.cleanup()
  }
})

test('rollback keeps an already signed backup as is and rejects a bad signature', () => {
  const { privateKey, publicKey } = keyPair()
  const signed = signManifestText(manifestText('0.2.11').text, privateKey, [publicKey], xm)
  const result = prepareRollbackText(signed, { releaseDir: '/nonexistent', privateKey, pinnedKeys: [publicKey], site: 'xm' })
  assert.deepEqual(result, { text: signed, action: 'verified' })
  const other = keyPair()
  assert.throws(
    () => prepareRollbackText(signed, { releaseDir: '/nonexistent', privateKey: other.privateKey, pinnedKeys: [other.publicKey], site: 'xm' }),
    /签名校验不通过/,
  )
})

test('requires the archived Windows 0.2.28 signatures even with the matching installer and key', (t) => {
  const { privateKey, publicKey } = keyPair()
  const { text, file, installer } = manifestText('0.2.28')
  const assets = releaseDirectory({ [file]: installer })
  t.after(assets.cleanup)
  for (const site of ['xm', 'api']) {
    const options = { site, name: 'latest.yml' }
    const signed = signManifestText(text, privateKey, [publicKey], options)
    const restore = (backup) => prepareRollbackText(backup, {
      ...options, privateKey, releaseDir: assets.directory, pinnedKeys: [publicKey],
    })
    assert.deepEqual(prepareRollbackText(signed, { site, pinnedKeys: [publicKey] }), { text: signed, action: 'verified' })
    assert.throws(() => restore(text), /没有发布者签名/)
    assert.throws(() => restore(legacySigned(text, privateKey, publicKey, options)), /没有分站签名/)
    const siteOnly = YAML.parse(signed)
    delete siteOnly.files[0][SIGNATURE_FIELD]
    assert.throws(() => restore(YAML.stringify(siteOnly)), /没有发布者签名/)
    const otherSite = site === 'xm' ? 'api' : 'xm'
    assert.throws(() => restore(signManifestText(text, privateKey, [publicKey], { site: otherSite })), /签的是.*那套包/)
  }
})

function macManifest(site) {
  const version = '0.2.28'
  const zips = {}
  // 与双架构更新目录夹具一样，主文件指向 Apple 芯片包。两站同名，安装包内容各自独立。
  const files = ['arm64', 'x64'].map((architecture) => {
    const url = releaseArtifactNames(version, architecture).zip
    const bytes = Buffer.from(`mac-${architecture}-update-fixture-${site}`)
    zips[url] = bytes
    return { url, sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length }
  })
  const text = YAML.stringify({ version, minimumSystemVersion: '22.0.0', files, path: files[0].url, sha512: files[0].sha512 })
  return { text, zips }
}

test('verifies both final macOS 0.2.28 ZIP entries and both signatures for each rollback site', () => {
  const { privateKey, publicKey } = keyPair()
  const name = 'latest-mac.yml'
  for (const site of ['xm', 'api']) {
    const { text: manifest } = macManifest(site)
    const signed = signManifestText(manifest, privateKey, [publicKey], { name, site })
    const verify = (text, target = site) => verifyManifestText(text, [publicKey], { name, site: target })
    // 预先双签的档案原样验过即可，回退时不提供私钥或补签材料。
    const restore = (text, target = site) => prepareRollbackText(text, { pinnedKeys: [publicKey], name, site: target })
    assert.equal(verify(signed), 2)
    assert.deepEqual(restore(signed), { text: signed, action: 'verified' })
    const otherSite = site === 'xm' ? 'api' : 'xm'
    assert.throws(() => verify(signed, otherSite), /签的是.*那套包/)
    assert.throws(() => restore(signed, otherSite), /签的是.*那套包/)

    for (const index of [0, 1]) {
      for (const [field, reason] of [[SIGNATURE_FIELD, /没有发布者签名/], [SITE_SIGNATURE_FIELD, /没有分站签名/]]) {
        const partial = YAML.parse(signed)
        delete partial.files[index][field]
        const text = YAML.stringify(partial)
        assert.throws(() => verify(text), reason)
        assert.throws(() => restore(text), reason)
      }
    }

    // 只碰第二项，顶层 path 和 sha512 仍然对得上，必须由逐项验签拦住。
    const altered = YAML.parse(signed)
    altered.files[1].sha512 = altered.files[0].sha512
    const text = YAML.stringify(altered)
    assert.throws(() => verify(text), /latest-mac\.yml 的 .*x64\.zip 签名校验不通过/)
    assert.throws(() => restore(text), /latest-mac\.yml 的 .*x64\.zip 签名校验不通过/)

    // Node 解码时能忽略 base64 末尾多余的字符，发布档案仍必须使用规范编码。
    const noncanonical = YAML.parse(signed)
    noncanonical.files[1][SITE_SIGNATURE_FIELD] += '!'
    assert.throws(() => verify(YAML.stringify(noncanonical)), /xingmangSiteSignature/)
  }
})

test('requires both final Mac release URLs and the classic Darwin floor before signing, verifying or restoring', () => {
  const { privateKey, publicKey } = keyPair()
  const options = { name: 'latest-mac.yml', site: 'xm' }
  const signed = signManifestText(macManifest('xm').text, privateKey, [publicKey], options)
  for (const [change, reason] of [
    [(doc) => { doc.files.pop() }, /arm64.*x64/],
    [(doc) => { doc.files[1].url = builderArtifactNames(doc.version, 'x64').zip }, /arm64.*x64/],
    [(doc) => { delete doc.minimumSystemVersion }, /minimumSystemVersion/],
    [(doc) => { doc.minimumSystemVersion = '22.5.0' }, /minimumSystemVersion/],
  ]) {
    const doc = YAML.parse(signed)
    change(doc)
    const text = YAML.stringify(doc)
    assert.throws(() => signManifestText(text, privateKey, [publicKey], options), reason)
    assert.throws(() => verifyManifestText(text, [publicKey], options), reason)
    assert.throws(() => prepareRollbackText(text, { ...options, pinnedKeys: [publicKey] }), reason)
  }
})

test('never signs a Mac rollback even with both matching ZIPs and a signing key', (t) => {
  const { privateKey, publicKey } = keyPair()
  for (const site of ['xm', 'api']) {
    const { text, zips } = macManifest(site)
    const assets = releaseDirectory(zips)
    t.after(assets.cleanup)
    const options = { name: 'latest-mac.yml', site }
    const restore = (backup) => prepareRollbackText(backup, {
      ...options, privateKey, pinnedKeys: [publicKey], releaseDir: assets.directory,
    })
    assert.throws(() => restore(text), /没有发布者签名/)
    assert.throws(() => restore(legacySigned(text, privateKey, publicKey, options)), /没有分站签名/)
  }
})

function linuxManifestText(version = '0.2.22', architecture = 'arm64') {
  const file = `xingmang-ai-manager_${version}_${architecture}.deb`
  const deb = Buffer.from(`deb ${version} ${architecture}`)
  const sha512 = createHash('sha512').update(deb).digest('base64')
  // latest-linux*.yml 和 latest.yml 同一个样子，只是没有 blockmap。
  return {
    file,
    deb,
    text: [
      `version: ${version}`,
      'files:',
      `  - url: ${file}`,
      `    sha512: ${sha512}`,
      `    size: ${deb.length}`,
      `path: ${file}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-10-27T12:00:00.000Z'",
      '',
    ].join('\n'),
  }
}

test('keeps the existing rollback path for Linux 0.2.28', (t) => {
  const { privateKey, publicKey } = keyPair()
  const { text, file, deb } = linuxManifestText('0.2.28')
  const assets = releaseDirectory({ [file]: deb })
  t.after(assets.cleanup)
  const options = { name: 'latest-linux-arm64.yml', site: 'xm' }
  const result = prepareRollbackText(text, {
    ...options, privateKey, pinnedKeys: [publicKey], releaseDir: assets.directory,
  })
  assert.equal(result.action, 'signed')
  assert.equal(verifyManifestText(result.text, [publicKey], options), 1)
})

test('signs a Linux manifest and names that manifest when a signature is missing or wrong', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = linuxManifestText()
  const name = 'latest-linux-arm64.yml'
  const signed = signManifestText(text, privateKey, [publicKey], { name, site: 'xm' })
  assert.equal(verifyManifestText(signed, [publicKey], { name, site: 'xm' }), 1)
  assert.throws(
    () => verifyManifestText(text, [publicKey], { name, site: 'xm' }),
    /latest-linux-arm64\.yml 的 xingmang-ai-manager_0\.2\.22_arm64\.deb 没有发布者签名/,
  )
  const other = keyPair()
  assert.throws(() => verifyManifestText(signed, [other.publicKey], { name, site: 'xm' }), /latest-linux-arm64\.yml 的 .* 签名校验不通过/)
})

// 真脚本照原样用，只把它读公钥的客户端源码换成一份只钉着本次临时公钥的。
function copySigningCli(workspace, publicKey, additionalScripts = []) {
  fs.mkdirSync(path.join(workspace, 'scripts'))
  fs.mkdirSync(path.join(workspace, 'electron'))
  for (const name of ['update-manifest-signature.cjs', 'update-release-utils.cjs', 'macos-artifact-names.cjs', 'linux-artifact-names.cjs', ...additionalScripts]) {
    fs.copyFileSync(path.join(__dirname, name), path.join(workspace, 'scripts', name))
  }
  fs.writeFileSync(path.join(workspace, 'electron', 'update-package-signature.ts'), `// update-signing-keys:begin\nexport const keys = [\n  '${publicKey}',\n]\n// update-signing-keys:end\n`)
  return path.join(workspace, 'scripts', 'update-manifest-signature.cjs')
}

function cliEnvironment(privateKey) {
  // 给临时副本定位本仓的 yaml，无需目录联接，也不继承宿主的签名配置。
  const env = { NODE_PATH: path.join(__dirname, '..', 'node_modules') }
  if (privateKey) env.XINGMANG_UPDATE_SIGNING_KEY = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  return env
}

test('the Windows 0.2.28 rollback command reads the original without a private key or release directory', (t) => {
  const { privateKey, publicKey } = keyPair()
  const { text, file, installer } = manifestText('0.2.28')
  const workspace = releaseDirectory({ [file]: installer })
  t.after(workspace.cleanup)
  const script = copySigningCli(workspace.directory, publicKey)
  const manifest = path.join(workspace.directory, 'latest.yml')
  const run = (site, env, ...extra) => spawnSync(process.execPath, [script, 'rollback', '--manifest', manifest, '--site', site, ...extra], { encoding: 'utf8', env })
  fs.writeFileSync(manifest, text)
  const unsigned = run('xm', cliEnvironment(privateKey), '--release-dir', workspace.directory)
  assert.notEqual(unsigned.status, 0)
  assert.match(unsigned.stderr, /没有发布者签名/)
  assert.equal(fs.readFileSync(manifest, 'utf8'), text)

  fs.unlinkSync(path.join(workspace.directory, file))
  for (const site of ['xm', 'api']) {
    const signed = signManifestText(text, privateKey, [publicKey], { site })
    fs.writeFileSync(manifest, signed)
    fs.utimesSync(manifest, 1_600_000_000, 1_600_000_000)
    const before = fs.statSync(manifest).mtimeMs
    const result = run(site, cliEnvironment())
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fs.readFileSync(manifest, 'utf8'), signed)
    assert.equal(fs.statSync(manifest).mtimeMs, before)
  }
})

test('the Mac rollback command only reads the archive and requires neither a signing key nor a release directory', (t) => {
  const { privateKey, publicKey } = keyPair()
  const { text, zips } = macManifest('xm')
  const workspace = releaseDirectory(zips)
  t.after(workspace.cleanup)
  const script = copySigningCli(workspace.directory, publicKey, ['merge-macos-free-artifacts.cjs'])
  const manifest = path.join(workspace.directory, 'latest-mac.yml')
  const packageJson = path.join(workspace.directory, 'package.json')
  const signingEnv = cliEnvironment(privateKey)
  const run = (command, env = cliEnvironment(), ...extra) => spawnSync(process.execPath, [script, command, '--manifest', manifest, '--site', 'xm', ...extra], { encoding: 'utf8', env })
  fs.writeFileSync(manifest, text)
  const unsigned = run('rollback', signingEnv, '--release-dir', workspace.directory)
  assert.notEqual(unsigned.status, 0)
  assert.match(unsigned.stderr, /没有发布者签名/)
  assert.equal(fs.readFileSync(manifest, 'utf8'), text)

  fs.writeFileSync(packageJson, JSON.stringify({ version: '0.2.28' }))
  const sign = run('sign', signingEnv)
  assert.equal(sign.status, 0, sign.stderr)
  const signed = fs.readFileSync(manifest, 'utf8')
  assert.equal(verifyManifestText(signed, [publicKey], { name: 'latest-mac.yml', site: 'xm' }), 2)
  fs.unlinkSync(packageJson)
  for (const zip of Object.keys(zips)) fs.unlinkSync(path.join(workspace.directory, zip))
  // 写回相同字节也算破坏冻结档案，固定一个过去的时间来识别这种写入。
  fs.utimesSync(manifest, 1_600_000_000, 1_600_000_000)
  const before = fs.statSync(manifest).mtimeMs
  for (const command of ['verify', 'rollback']) {
    const result = run(command)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fs.readFileSync(manifest, 'utf8'), signed)
    assert.equal(fs.statSync(manifest).mtimeMs, before)
  }
})

test('checks the release version, size and bytes of each local Mac ZIP before signing', (t) => {
  const { privateKey, publicKey } = keyPair()
  const { text, zips } = macManifest('api')
  const workspace = releaseDirectory(zips)
  t.after(workspace.cleanup)
  const script = copySigningCli(workspace.directory, publicKey, ['merge-macos-free-artifacts.cjs'])
  const manifest = path.join(workspace.directory, 'latest-mac.yml')
  const packageJson = path.join(workspace.directory, 'package.json')
  fs.writeFileSync(manifest, text)
  const expectRefused = (reason) => {
    const result = spawnSync(process.execPath, [script, 'sign', '--manifest', manifest, '--site', 'api'], {
      encoding: 'utf8', env: cliEnvironment(privateKey),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, reason)
    assert.equal(fs.readFileSync(manifest, 'utf8'), text)
  }
  fs.writeFileSync(packageJson, JSON.stringify({ version: '0.2.27' }))
  expectRefused(/package\.json 版本/)
  fs.writeFileSync(packageJson, JSON.stringify({ version: '0.2.28' }))
  for (const [zip, bytes] of Object.entries(zips)) {
    const artifact = path.join(workspace.directory, zip)
    fs.unlinkSync(artifact)
    expectRefused(/缺少.*ZIP/)
    fs.writeFileSync(artifact, bytes.subarray(1))
    expectRefused(/大小/)
    fs.writeFileSync(artifact, Buffer.alloc(bytes.length))
    expectRefused(/SHA-512/)
    fs.writeFileSync(artifact, bytes)
  }
})

test('the command line signs and verifies a Linux manifest under its own name', () => {
  const { privateKey, publicKey } = keyPair()
  const { text } = linuxManifestText('0.2.22', 'amd64')
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-linux-manifest-'))
  try {
    const script = copySigningCli(workspace, publicKey)
    const manifest = path.join(workspace, 'latest-linux.yml')
    fs.writeFileSync(manifest, text)
    const env = cliEnvironment(privateKey)
    const unsigned = spawnSync(process.execPath, [script, 'verify', '--manifest', manifest, '--site', 'xm'], { encoding: 'utf8', env })
    assert.notEqual(unsigned.status, 0)
    assert.match(unsigned.stderr, /::error::latest-linux\.yml 的 xingmang-ai-manager_0\.2\.22_amd64\.deb 没有发布者签名/)
    // 不说是哪一站的就不签：签错站，那一站的新客户端全体拒装。
    const siteless = spawnSync(process.execPath, [script, 'sign', '--manifest', manifest], { encoding: 'utf8', env })
    assert.notEqual(siteless.status, 0)
    assert.match(siteless.stderr, /::error::要说明这份清单是哪一套包的/)
    assert.equal(fs.readFileSync(manifest, 'utf8'), text)
    const signed = spawnSync(process.execPath, [script, 'sign', '--manifest', manifest, '--site', 'xm'], { encoding: 'utf8', env })
    assert.equal(signed.status, 0, signed.stderr)
    const verified = spawnSync(process.execPath, [script, 'verify', '--manifest', manifest, '--site', 'xm'], { encoding: 'utf8', env })
    assert.equal(verified.status, 0, verified.stderr)
    const otherSite = spawnSync(process.execPath, [script, 'verify', '--manifest', manifest, '--site', 'api'], { encoding: 'utf8', env })
    assert.notEqual(otherSite.status, 0)
    assert.match(otherSite.stderr, /签的是星芒站那套包，不是历史站的/)
    assert.equal(verifyManifestText(fs.readFileSync(manifest, 'utf8'), [publicKey], { name: 'latest-linux.yml', site: 'xm' }), 1)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
