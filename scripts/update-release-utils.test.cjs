const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')
const { gzipSync } = require('node:zlib')
const { test } = require('node:test')
const fc = require('fast-check')
const YAML = require('yaml')
const { BUILD_MODE_ENVIRONMENT_NAMES } = require('./run-macos-free-build.cjs')
const {
  API_SITE_UPDATE_URL,
  DEFAULT_UPDATE_URL,
  LEGACY_UPDATE_URL,
  NEW_UPDATE_URL,
  UPDATE_MIGRATION_VERSION,
  MAX_ARTIFACT_BYTES,
  MAX_BLOCKMAP_BYTES,
  MAX_METADATA_BYTES,
  UPDATE_MANIFEST_NAMES,
  assertLinuxUpdateArchitectureInventory,
  assertRemoteReleaseIsOlder,
  compareReleaseVersions,
  normalizeUpdateBaseUrl,
  parseLatestMetadata,
  readRemoteManifest,
  resolveEmptyReleaseOutputDirectory,
  safeRelativeArtifactPath,
  resolvePackageSite,
  resolvePackageUpdateUrl,
  resolveUpdateUrlForVersion,
  validateLocalLinuxRelease,
  validateLocalRelease,
  validateReleaseEnvironment,
  verifyManifestArtifacts,
  verifyRemoteFeed,
} = require('./update-release-utils.cjs')
const { buildReleaseCopyright } = require('./release-copyright.cjs')

function fixtureMetadata(fileName, contents, version = '1.2.3') {
  return fixtureMetadataFiles([{ fileName, contents }], version)
}

function fixtureMetadataFiles(files, version = '1.2.3') {
  const entries = files.map(({ fileName, contents }) => ({
    url: fileName,
    sha512: createHash('sha512').update(contents).digest('base64'),
    size: contents.length,
  }))
  return YAML.stringify({
    version,
    files: entries,
    path: entries[0].url,
    sha512: entries[0].sha512,
    releaseDate: '2026-07-24T00:00:00.000Z',
  })
}

function fixtureBlockmap() {
  return gzipSync(Buffer.from(JSON.stringify({
    version: '2',
    files: [{
      name: 'file',
      offset: 0,
      checksums: ['YWJjZA=='],
      sizes: [4],
    }],
  })))
}

async function createReleaseFixture(t) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-update-test-'))
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  await fs.promises.writeFile(path.join(directory, fileName), contents)
  await fs.promises.writeFile(path.join(directory, `${fileName}.blockmap`), fixtureBlockmap())
  await fs.promises.writeFile(path.join(directory, 'latest.yml'), fixtureMetadata(fileName, contents))
  const macFiles = [
    {
      fileName: 'XingMang-AI-Manager-1.2.3-Apple-Silicon-arm64.zip',
      contents: Buffer.from('mac-arm64-update-fixture'),
    },
    {
      fileName: 'XingMang-AI-Manager-1.2.3-Intel-x64.zip',
      contents: Buffer.from('mac-x64-update-fixture'),
    },
  ]
  for (const file of macFiles) {
    await fs.promises.writeFile(path.join(directory, file.fileName), file.contents)
    await fs.promises.writeFile(path.join(directory, `${file.fileName}.blockmap`), fixtureBlockmap())
  }
  await fs.promises.writeFile(
    path.join(directory, 'latest-mac.yml'),
    fixtureMetadataFiles(macFiles),
  )
  return { directory, fileName, contents, macFiles }
}

async function writeVersionedMacFixture(directory, files, version) {
  const versionedFiles = files.map((file) => ({
    ...file,
    fileName: file.fileName.replace('1.2.3', version),
  }))
  for (const file of versionedFiles) {
    await fs.promises.writeFile(path.join(directory, file.fileName), file.contents)
    await fs.promises.writeFile(path.join(directory, `${file.fileName}.blockmap`), fixtureBlockmap())
  }
  await fs.promises.writeFile(
    path.join(directory, 'latest-mac.yml'),
    fixtureMetadataFiles(versionedFiles, version),
  )
  return versionedFiles
}

async function serveFixtureDirectory(t, directory, intercept = null) {
  const server = http.createServer(async (request, response) => {
    if (intercept?.(request, response) === true) return
    const relativePath = decodeURIComponent((request.url || '/').replace(/^\/+/, ''))
    const target = path.join(directory, relativePath)
    try {
      const stat = await fs.promises.stat(target)
      response.writeHead(200, {
        'Content-Type': target.endsWith('.yml') ? 'application/yaml' : 'application/octet-stream',
        'Content-Length': stat.size,
      })
      if (request.method === 'HEAD') response.end()
      else fs.createReadStream(target).pipe(response)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  return `http://127.0.0.1:${address.port}/`
}

function runNodeScript(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: path.resolve('.'),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (status) => resolve({ status, stdout, stderr }))
  })
}

// 与 macos-build-config.test.cjs 同一份理由：下面几处 spawn 出来的子进程会加载
// electron-builder.config.cjs，构建模式必须由用例自己决定。摊开 process.env 会让
// 结果取决于谁在跑——`release:build:unsigned` 的门禁带着 XINGMANG_UNSIGNED_RELEASE=1
// 跑 npm test，配置于是先抛「两种发布模式不能同时启用」，断言还没轮到就红了。
function cleanBuildEnvironment() {
  const environment = { ...process.env }
  for (const name of BUILD_MODE_ENVIRONMENT_NAMES) delete environment[name]
  return environment
}

test('normalizes production URLs and only permits loopback HTTP for development', () => {
  assert.equal(
    normalizeUpdateBaseUrl('https://updates.example.test/releases'),
    'https://updates.example.test/releases/',
  )
  assert.equal(
    normalizeUpdateBaseUrl('http://127.0.0.1:8123', { allowLocalHttp: true }),
    'http://127.0.0.1:8123/',
  )
  assert.throws(() => normalizeUpdateBaseUrl('http://updates.example.test/'), { code: 'UPDATE_URL_INSECURE' })
  assert.throws(() => normalizeUpdateBaseUrl('https://user:secret@updates.example.test/'), { code: 'UPDATE_URL_CREDENTIALS' })
  assert.throws(() => normalizeUpdateBaseUrl('https://updates.example.test/?token=secret'), { code: 'UPDATE_URL_SUFFIX' })
})

test('compares release versions and blocks remote downgrade or same-version overwrite', () => {
  assert.equal(compareReleaseVersions('0.1.5', '0.1.4'), 1)
  assert.equal(compareReleaseVersions('0.1.4-beta.2', '0.1.4-beta.10'), -1)
  assert.equal(compareReleaseVersions('0.1.4+build.2', '0.1.4+build.1'), 0)
  assert.equal(compareReleaseVersions('0.1.4', '0.1.4-beta.9'), 1)
  assert.doesNotThrow(() => assertRemoteReleaseIsOlder('0.1.3', '0.1.4'))
  assert.throws(() => assertRemoteReleaseIsOlder('0.1.4', '0.1.4'), {
    code: 'REMOTE_VERSION_ALREADY_PUBLISHED',
  })
  assert.throws(() => assertRemoteReleaseIsOlder('0.1.5', '0.1.4'), {
    code: 'REMOTE_VERSION_NEWER_THAN_LOCAL',
  })
})

test('rejects website HTML and unsafe artifact paths as latest.yml metadata', () => {
  assert.throws(() => parseLatestMetadata('<!doctype html><html><head></head></html>'), {
    code: 'METADATA_IS_HTML',
  })
  const contents = Buffer.from('fixture')
  const metadata = fixtureMetadata('../outside.exe', contents)
  assert.throws(() => parseLatestMetadata(metadata), { code: 'METADATA_FILE_TRAVERSAL' })
  assert.throws(() => parseLatestMetadata(fixtureMetadata('app%3Fname.exe', contents)), {
    code: 'METADATA_FILE_UNSAFE',
  })
})

test('preserves the raw metadata URL and primary path spelling alongside normalized paths', () => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Apple-Silicon-arm64.zip'
  const contents = Buffer.from('fixture')
  const value = YAML.parse(fixtureMetadata(fileName, contents))
  value.files[0].url = ` ${fileName} `
  value.path = '%58ingMang-AI-Manager-1.2.3-Apple-Silicon-arm64.zip'
  const metadata = parseLatestMetadata(YAML.stringify(value), 'latest-mac.yml')

  assert.equal(metadata.files[0].relativePath, fileName)
  assert.equal(metadata.files[0].rawUrl, ` ${fileName} `)
  assert.equal(metadata.rawPrimaryPath, '%58ingMang-AI-Manager-1.2.3-Apple-Silicon-arm64.zip')
  assert.equal(metadata.primaryPath, fileName)
})

test('refuses control characters in the update base URL before parsing it', () => {
  for (const raw of [
    'https://updates.example.test/xingmang\t-manager/',
    'https://updates.example.test\n/xingmang-manager/',
    'https://updates.example.test/xingmang-manager/\u007F',
  ]) {
    assert.throws(() => normalizeUpdateBaseUrl(raw), { code: 'UPDATE_URL_INVALID' }, JSON.stringify(raw))
  }
})

test('refuses artifact paths whose resolved address would leave the update directory', () => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('fixture')
  for (const url of [
    `h\tttps://other.example.test/${fileName}`,
    `.\t./.\t./${fileName}`,
    `XingMang-AI-Manager-1.2.3\n-Setup.exe`,
    `${fileName}\u007F`,
  ]) {
    assert.throws(() => parseLatestMetadata(fixtureMetadata(url, contents)), {
      code: 'METADATA_FILE_UNSAFE',
    }, JSON.stringify(url))
    assert.throws(() => safeRelativeArtifactPath(url, 'path'), { code: 'METADATA_FILE_UNSAFE' }, JSON.stringify(url))
  }
})

test('validates local installer hashes and requires the blockmap', async (t) => {
  const fixture = await createReleaseFixture(t)
  const result = await validateLocalRelease(fixture.directory)
  assert.equal(result.metadata.version, '1.2.3')

  await fs.promises.writeFile(
    path.join(fixture.directory, fixture.fileName),
    Buffer.alloc(fixture.contents.length, 0x78),
  )
  await assert.rejects(validateLocalRelease(fixture.directory), { code: 'LOCAL_ARTIFACT_HASH_MISMATCH' })

  await fs.promises.writeFile(path.join(fixture.directory, fixture.fileName), fixture.contents)
  await fs.promises.rm(path.join(fixture.directory, `${fixture.fileName}.blockmap`))
  await assert.rejects(validateLocalRelease(fixture.directory), { code: 'LOCAL_BLOCKMAP_MISSING' })
})

test('requires a safe empty versioned directory for every formal release', async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-release-output-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))

  assert.equal(
    resolveEmptyReleaseOutputDirectory(root, '1.2.3'),
    path.join(root, 'release-1.2.3'),
  )
  const output = path.join(root, 'release-1.2.3')
  await fs.promises.mkdir(output)
  assert.equal(resolveEmptyReleaseOutputDirectory(root, '1.2.3'), output)

  const existingArtifact = path.join(output, 'old-installer.exe')
  await fs.promises.writeFile(existingArtifact, 'preserve-me')
  assert.throws(() => resolveEmptyReleaseOutputDirectory(root, '1.2.3'), {
    code: 'RELEASE_OUTPUT_NOT_EMPTY',
  })
  assert.equal(await fs.promises.readFile(existingArtifact, 'utf8'), 'preserve-me')
  assert.throws(() => resolveEmptyReleaseOutputDirectory(root, '1.2.3', path.join('..', 'outside')), {
    code: 'RELEASE_OUTPUT_UNSAFE',
  })
  assert.throws(() => resolveEmptyReleaseOutputDirectory(root, '../invalid'), {
    code: 'RELEASE_VERSION_INVALID',
  })
})

test('rejects a local release whose metadata or installer filename has a different version', async (t) => {
  const fixture = await createReleaseFixture(t)
  await assert.rejects(
    validateLocalRelease(fixture.directory, { expectedVersion: '9.9.9' }),
    { code: 'LOCAL_VERSION_MISMATCH' },
  )

  const mismatchedName = 'XingMang-AI-Manager-9.9.9-Setup.exe'
  const metadata = fixtureMetadata(mismatchedName, fixture.contents, '1.2.3')
  await fs.promises.rename(
    path.join(fixture.directory, fixture.fileName),
    path.join(fixture.directory, mismatchedName),
  )
  await fs.promises.rename(
    path.join(fixture.directory, `${fixture.fileName}.blockmap`),
    path.join(fixture.directory, `${mismatchedName}.blockmap`),
  )
  await fs.promises.writeFile(path.join(fixture.directory, 'latest.yml'), metadata)
  await assert.rejects(
    validateLocalRelease(fixture.directory),
    { code: 'LOCAL_ARTIFACT_VERSION_MISMATCH' },
  )
})

test('accepts a prerelease installer whose filename carries the full version', async (t) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-update-test-'))
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
  const fileName = 'XingMang-AI-Manager-1.2.4-beta.1-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  await fs.promises.writeFile(path.join(directory, fileName), contents)
  await fs.promises.writeFile(path.join(directory, `${fileName}.blockmap`), fixtureBlockmap())
  await fs.promises.writeFile(
    path.join(directory, 'latest.yml'),
    fixtureMetadata(fileName, contents, '1.2.4-beta.1'),
  )

  const result = await validateLocalRelease(directory)
  assert.equal(result.metadata.version, '1.2.4-beta.1')
})

test('validates local release configuration without requiring signing secrets', () => {
  assert.deepEqual(validateReleaseEnvironment({}), {
    updateUrl: DEFAULT_UPDATE_URL,
    signing: {
      releaseMode: false,
      unsignedReleaseMode: false,
      publicReleaseMode: false,
      allowUnsigned: false,
      certificateConfigured: false,
      expectedPublisher: null,
    },
  })
  assert.deepEqual(validateReleaseEnvironment({
    XINGMANG_UPDATE_URL: 'https://updates.example.test/app/',
  }), {
    updateUrl: 'https://updates.example.test/app/',
    signing: {
      releaseMode: false,
      unsignedReleaseMode: false,
      publicReleaseMode: false,
      allowUnsigned: false,
      certificateConfigured: false,
      expectedPublisher: null,
    },
  })
})

test('keeps legacy clients on the old bucket and sends 0.1.3+ builds to the new R2 feed', () => {
  assert.equal(UPDATE_MIGRATION_VERSION, '0.1.3')
  assert.equal(resolveUpdateUrlForVersion('0.1.2'), LEGACY_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.1.3-beta.1'), LEGACY_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.1.3'), NEW_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.1.13'), NEW_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.1.3+build.1'), NEW_UPDATE_URL)
  assert.equal(validateReleaseEnvironment({}, '0.1.2').updateUrl, LEGACY_UPDATE_URL)
  assert.equal(validateReleaseEnvironment({}, '0.1.3').updateUrl, NEW_UPDATE_URL)
  assert.equal(validateReleaseEnvironment({
    XINGMANG_UPDATE_URL: 'https://updates.example.test/beta',
  }, '0.1.13').updateUrl, 'https://updates.example.test/beta/')
  assert.throws(() => resolveUpdateUrlForVersion('not-a-version'), { code: 'RELEASE_VERSION_INVALID' })
})

test('reads the package site strictly and treats an unset switch as the main site', () => {
  for (const value of [undefined, '', 'xm']) assert.equal(resolvePackageSite({ XINGMANG_PACKAGE_SITE: value }), 'xm')
  assert.equal(resolvePackageSite({}), 'xm')
  assert.equal(resolvePackageSite({ XINGMANG_PACKAGE_SITE: 'api' }), 'api')
  for (const value of ['API', ' api', 'api ', 'sub2api', 'solov-api', '1', 'true']) {
    assert.throws(() => resolvePackageSite({ XINGMANG_PACKAGE_SITE: value }), { code: 'PACKAGE_SITE_INVALID' })
  }
})

test('the history-site package gets its own update directory next to the main one', () => {
  assert.equal(API_SITE_UPDATE_URL, 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/')
  assert.equal(new URL(API_SITE_UPDATE_URL).origin, new URL(NEW_UPDATE_URL).origin)
  assert.equal(normalizeUpdateBaseUrl(API_SITE_UPDATE_URL), API_SITE_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.2.26', 'api'), API_SITE_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.2.26', 'xm'), NEW_UPDATE_URL)
  assert.equal(resolveUpdateUrlForVersion('0.2.26'), NEW_UPDATE_URL)
  assert.throws(() => resolveUpdateUrlForVersion('0.2.26', 'sub2api'), { code: 'PACKAGE_SITE_INVALID' })
  assert.throws(() => resolveUpdateUrlForVersion('not-a-version', 'api'), { code: 'RELEASE_VERSION_INVALID' })

  assert.equal(resolvePackageUpdateUrl({}, '0.2.26'), NEW_UPDATE_URL)
  assert.equal(resolvePackageUpdateUrl({ XINGMANG_PACKAGE_SITE: 'api' }, '0.2.26'), API_SITE_UPDATE_URL)
  assert.equal(resolvePackageUpdateUrl({ XINGMANG_PACKAGE_SITE: 'api', XINGMANG_UPDATE_URL: 'https://updates.example.test/beta' }, '0.2.26'), 'https://updates.example.test/beta/')
  assert.equal(resolvePackageUpdateUrl({ XINGMANG_PACKAGE_SITE: 'api', XINGMANG_UPDATE_URL: 'http://127.0.0.1:8123' }, '0.2.26', { allowLocalHttp: true }), 'http://127.0.0.1:8123/')

  assert.equal(validateReleaseEnvironment({ XINGMANG_PACKAGE_SITE: 'api' }, '0.2.26').updateUrl, API_SITE_UPDATE_URL)
  assert.equal(validateReleaseEnvironment({ XINGMANG_PACKAGE_SITE: 'api' }).updateUrl, API_SITE_UPDATE_URL)
  assert.equal(validateReleaseEnvironment({ XINGMANG_PACKAGE_SITE: 'xm' }, '0.2.26').updateUrl, NEW_UPDATE_URL)
  assert.throws(() => validateReleaseEnvironment({ XINGMANG_PACKAGE_SITE: 'sub2api' }, '0.2.26'), { code: 'PACKAGE_SITE_INVALID' })
})

test('neither package can be pointed at the other site\'s update directory', () => {
  for (const updateUrl of [NEW_UPDATE_URL, LEGACY_UPDATE_URL, NEW_UPDATE_URL.replace(/\/$/, ''), 'https://UPDATESNEW.shenfengwl.fun/xingmang-manager/']) {
    assert.throws(() => resolvePackageUpdateUrl({ XINGMANG_PACKAGE_SITE: 'api', XINGMANG_UPDATE_URL: updateUrl }, '0.2.26'), { code: 'PACKAGE_SITE_UPDATE_URL_MISMATCH' })
    assert.throws(() => validateReleaseEnvironment({ XINGMANG_PACKAGE_SITE: 'api', XINGMANG_UPDATE_URL: updateUrl }, '0.2.26'), { code: 'PACKAGE_SITE_UPDATE_URL_MISMATCH' })
  }
  for (const env of [{ XINGMANG_UPDATE_URL: API_SITE_UPDATE_URL }, { XINGMANG_PACKAGE_SITE: 'xm', XINGMANG_UPDATE_URL: API_SITE_UPDATE_URL.replace(/\/$/, '') }]) {
    assert.throws(() => resolvePackageUpdateUrl(env, '0.2.26'), { code: 'PACKAGE_SITE_UPDATE_URL_MISMATCH' })
    assert.throws(() => validateReleaseEnvironment(env, '0.2.26'), { code: 'PACKAGE_SITE_UPDATE_URL_MISMATCH' })
  }
})

test('fails formal release preflight without a certificate and fixed publisher', () => {
  assert.throws(() => validateReleaseEnvironment({ XINGMANG_RELEASE: '1' }), {
    code: 'SIGNING_CERTIFICATE_MISSING',
  })
  assert.throws(() => validateReleaseEnvironment({
    XINGMANG_RELEASE: '1',
    CSC_LINK: 'C:\\signing\\xingmang.p12',
  }), { code: 'SIGNING_PUBLISHER_MISSING' })
  assert.throws(() => validateReleaseEnvironment({
    XINGMANG_RELEASE: '1',
    CSC_LINK: 'C:\\signing\\xingmang.p12',
    XINGMANG_SIGNING_PUBLISHER: '绍兴星芒文化传媒有限责任公司',
    XINGMANG_ALLOW_UNSIGNED_RELEASE: '1',
  }), { code: 'UNSIGNED_RELEASE_OVERRIDE_FORBIDDEN' })
})

test('the unsigned release mode is a public release without a certificate requirement', () => {
  // M-01: 产品决定 Windows 暂时无签名发布。无签名仍然是对外发布,所以
  // publicReleaseMode 必须为真——verify-release-environment.cjs 用它决定要不要
  // 执行「远端版本必须低于本地」。它只免掉证书和固定发布者这两项前置。
  const unsigned = validateReleaseEnvironment({ XINGMANG_UNSIGNED_RELEASE: '1' }, '0.2.6').signing

  assert.equal(unsigned.releaseMode, false)
  assert.equal(unsigned.unsignedReleaseMode, true)
  assert.equal(unsigned.publicReleaseMode, true)
  assert.equal(unsigned.expectedPublisher, null)

  const localBuild = validateReleaseEnvironment({}, '0.2.6').signing
  assert.equal(localBuild.unsignedReleaseMode, false)
  assert.equal(localBuild.publicReleaseMode, false)

  const signed = validateReleaseEnvironment({
    XINGMANG_RELEASE: '1',
    CSC_LINK: 'C:\\signing\\xingmang.p12',
    XINGMANG_SIGNING_PUBLISHER: '绍兴星芒文化传媒有限责任公司',
  }, '0.2.6').signing
  assert.equal(signed.unsignedReleaseMode, false)
  assert.equal(signed.publicReleaseMode, true)
})

test('the two release modes and the unsigned debug override stay mutually exclusive', () => {
  assert.throws(() => validateReleaseEnvironment({
    XINGMANG_RELEASE: '1',
    XINGMANG_UNSIGNED_RELEASE: '1',
    CSC_LINK: 'C:\\signing\\xingmang.p12',
    XINGMANG_SIGNING_PUBLISHER: '绍兴星芒文化传媒有限责任公司',
  }), { code: 'UNSIGNED_RELEASE_MODE_CONFLICT' })
  assert.throws(() => validateReleaseEnvironment({
    XINGMANG_UNSIGNED_RELEASE: '1',
    XINGMANG_ALLOW_UNSIGNED_RELEASE: '1',
  }), { code: 'UNSIGNED_RELEASE_OVERRIDE_FORBIDDEN' })
})

test('electron-builder production config requires signing and stays hardened', () => {
  const configPath = path.resolve('electron-builder.config.cjs')
  const packagePath = path.resolve('package.json')
  const script = `const c=require(${JSON.stringify(configPath)}); const p=require(${JSON.stringify(packagePath)}); process.stdout.write(JSON.stringify({appId:c.appId,asar:c.asar,copyright:c.copyright,electronFuses:c.electronFuses,forceCodeSigning:c.forceCodeSigning,nsis:c.nsis,productName:c.productName,package:p,win:c.win,publish:c.publish}))`
  const copyrightBefore = buildReleaseCopyright(new Date())
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '1',
      XINGMANG_MAC_FREE_RELEASE: '',
      XINGMANG_ALLOW_UNSIGNED_RELEASE: '1',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  const copyrightAfter = buildReleaseCopyright(new Date())
  const config = JSON.parse(result.stdout)
  assert.equal(config.package.name, 'xingmang-ai-manager')
  assert.equal(config.package.author, '星芒文化')
  assert.equal(config.package.description, '星芒AI管理工具')
  assert.equal(config.appId, 'com.xingmang.ai.manager')
  assert.equal(config.productName, '星芒AI管理工具')
  // D103: the year is the build's own, so the child may have read the clock on
  // either side of a Beijing new year's midnight.
  assert.ok([copyrightBefore, copyrightAfter].includes(config.copyright), config.copyright)
  assert.match(config.copyright, /^Copyright © \d{4} 星芒文化$/)
  assert.equal(config.forceCodeSigning, true)
  assert.equal(config.win.requestedExecutionLevel, 'asInvoker')
  // electron-builder 26 起 publisherName 属于 publish 配置；只有它写进
  // app-update.yml，electron-updater 才会校验下载到的安装程序。
  assert.deepEqual(config.publish.publisherName, ['绍兴星芒文化传媒有限责任公司'])
  assert.equal(config.win.verifyUpdateCodeSignature, true)
  assert.equal(config.win.legalTrademarks, '星芒AI')
  assert.equal(config.win.artifactName, 'XingMang-AI-Manager-${version}-Setup.${ext}')
  assert.equal(config.nsis.shortcutName, '星芒AI管理工具')
  assert.equal(config.nsis.uninstallDisplayName, '星芒AI管理工具')
  assert.equal(config.nsis.perMachine, true)
  assert.equal(config.nsis.allowToChangeInstallationDirectory, true)
  assert.equal(config.asar, true)
  assert.deepEqual(config.electronFuses, {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    grantFileProtocolExtraPrivileges: false,
  })
})

test('unsigned local builds must not advertise a publisher name', () => {
  // 带 publisherName 的未签名包会让客户端从此只接受签名更新，而当前尚无证书，
  // 那些用户将再也收不到任何更新，只能手工重装才能脱困。
  const configPath = path.resolve('electron-builder.config.cjs')
  const script = `const c=require(${JSON.stringify(configPath)}); process.stdout.write(JSON.stringify({publish:c.publish,forceCodeSigning:c.forceCodeSigning}))`
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    env: {
      ...cleanBuildEnvironment(),
      XINGMANG_RELEASE: '',
      XINGMANG_MAC_FREE_RELEASE: '',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  const config = JSON.parse(result.stdout)
  assert.equal(config.forceCodeSigning, false)
  assert.equal(config.publish.publisherName, undefined)
})

test('remote feed verification rejects SPA fallback and validates served assets', async (t) => {
  const fixture = await createReleaseFixture(t)
  let htmlMode = true
  const acceptedEncodings = []
  const server = http.createServer(async (request, response) => {
    acceptedEncodings.push(request.headers['accept-encoding'])
    if (htmlMode && request.url === '/latest.yml') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><html></html>')
      return
    }
    const relativePath = decodeURIComponent((request.url || '/').replace(/^\//, ''))
    const target = path.join(fixture.directory, relativePath)
    try {
      const stat = await fs.promises.stat(target)
      response.writeHead(200, {
        'Content-Type': target.endsWith('.yml') ? 'application/yaml' : 'application/octet-stream',
        'Content-Length': stat.size,
      })
      if (request.method === 'HEAD') response.end()
      else fs.createReadStream(target).pipe(response)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}/`

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
  }), { code: 'REMOTE_METADATA_HTML' })

  htmlMode = false
  const result = await verifyRemoteFeed({ baseUrl, allowLocalHttp: true, verifyAssets: true })
  assert.equal(result.metadata.version, '1.2.3')
  assert.equal(result.mac.metadata.version, '1.2.3')
  assert.deepEqual([...new Set(acceptedEncodings)], ['identity'])
})

test('verify-update-feed reports both platform versions and the verified scope', async (t) => {
  const fixture = await createReleaseFixture(t)
  await writeVersionedMacFixture(fixture.directory, fixture.macFiles, '2.3.4')
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)
  const metadataResult = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
    baseUrl,
    '--allow-local',
    '--metadata-only',
  ])

  assert.equal(metadataResult.status, 0, metadataResult.stderr)
  assert.match(metadataResult.stdout, /Windows v1\.2\.3；macOS v2\.3\.4（双平台元数据）/)

  const fullResult = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
    baseUrl,
    '--allow-local',
  ])
  assert.equal(fullResult.status, 0, fullResult.stderr)
  assert.match(
    fullResult.stdout,
    /Windows v1\.2\.3；macOS v2\.3\.4（双平台元数据与引用文件、Windows blockmap、macOS 双架构 ZIP blockmap）/,
  )
})

// 0.2.27 起两个站各有一个更新目录，发版复核时带 --site 说清复核的是哪一个，留在环境里的地址不算数。
test('verify-update-feed labels the site it verified and ignores a leftover update URL for a site', async (t) => {
  const fixture = await createReleaseFixture(t)
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)
  const history = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
    baseUrl,
    '--allow-local',
    '--metadata-only',
    '--platform=windows',
    '--site=api',
  ])
  assert.equal(history.status, 0, history.stderr)
  assert.match(history.stdout, /更新源校验通过：历史站：Windows v1\.2\.3（Windows 元数据）/)

  const typo = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [baseUrl, '--allow-local', '--site=API'])
  assert.equal(typo.status, 1)
  assert.match(typo.stderr, /更新源校验失败 \[PACKAGE_SITE_INVALID\]：不认识的站：API/)

  // 环境里留着一个地址：带 --site 时不用它，复核的是那个站自己的目录（只算地址，不发请求）。
  const { resolveVerifyTarget } = require('./verify-update-feed.cjs')
  const leftover = { XINGMANG_UPDATE_URL: 'https://updatesnew.shenfengwl.fun/xingmang-manager/' }
  assert.deepEqual(resolveVerifyTarget(['--site=api'], leftover, '0.2.26'), { site: 'api', baseUrl: 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/' })
  assert.deepEqual(resolveVerifyTarget(['--site=xm'], { XINGMANG_UPDATE_URL: 'https://example.test/feed/' }, '0.2.26'), { site: 'xm', baseUrl: 'https://updatesnew.shenfengwl.fun/xingmang-manager/' })
  // 不带 --site 时和以前一样：环境里的地址优先。
  assert.deepEqual(resolveVerifyTarget([], { XINGMANG_UPDATE_URL: 'https://example.test/feed/' }, '0.2.26'), { site: null, baseUrl: 'https://example.test/feed/' })
  assert.deepEqual(resolveVerifyTarget(['https://example.test/explicit/', '--site=api'], leftover, '0.2.26'), { site: 'api', baseUrl: 'https://example.test/explicit/' })
})

test('remote feed verification requires latest-mac.yml even without asset verification', async (t) => {
  const fixture = await createReleaseFixture(t)
  await fs.promises.rm(path.join(fixture.directory, 'latest-mac.yml'))
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
  }), (error) => error.code === 'REMOTE_METADATA_STATUS' && /latest-mac\.yml/.test(error.message))
})

test('platform-specific verification does not require the other update channel', async (t) => {
  const fixture = await createReleaseFixture(t)
  await fs.promises.rm(path.join(fixture.directory, 'latest-mac.yml'))
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  const windows = await verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
    platform: 'windows',
  })
  assert.equal(windows.metadata.version, '1.2.3')
  assert.deepEqual(windows.mac, { skipped: true, missing: true, metadata: null })

  await writeVersionedMacFixture(fixture.directory, fixture.macFiles, '2.3.4')
  await fs.promises.rm(path.join(fixture.directory, 'latest.yml'))

  const macos = await verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
    platform: 'macos',
  })
  assert.equal(macos.skipped, true)
  assert.equal(macos.metadata, null)
  assert.equal(macos.mac.metadata.version, '2.3.4')
})

test('macOS feed verification requires a version-matched ZIP for both architectures', async (t) => {
  const fixture = await createReleaseFixture(t)
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  for (const missingArchitecture of ['arm64', 'x64']) {
    const presentFiles = fixture.macFiles.filter((file) => !file.fileName.endsWith(`-${missingArchitecture}.zip`))
    await fs.promises.writeFile(
      path.join(fixture.directory, 'latest-mac.yml'),
      fixtureMetadataFiles(presentFiles),
    )

    await assert.rejects(verifyRemoteFeed({
      baseUrl,
      allowLocalHttp: true,
      verifyAssets: false,
      platform: 'macos',
    }), (error) => (
      error.code === 'MACOS_UPDATE_ARCHITECTURE_INCOMPLETE'
        && error.message.includes(missingArchitecture)
    ))
  }
})

test('macOS feed verification rejects additional or ambiguously named ZIP candidates', async (t) => {
  const fixture = await createReleaseFixture(t)
  const extraZip = {
    fileName: 'XingMang-AI-Manager-1.2.3-Apple-Silicon-arm64-copy.zip',
    contents: Buffer.from('ambiguous-arm64-update-fixture'),
  }
  await fs.promises.writeFile(
    path.join(fixture.directory, 'latest-mac.yml'),
    fixtureMetadataFiles([...fixture.macFiles, extraZip]),
  )
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
    platform: 'macos',
  }), { code: 'MACOS_UPDATE_ZIP_INVENTORY_INVALID' })
})

test('macOS feed verification requires the primary update to be an architecture ZIP', async (t) => {
  const fixture = await createReleaseFixture(t)
  const primaryDmg = {
    fileName: 'XingMang-AI-Manager-1.2.3-Apple-Silicon-arm64.dmg',
    contents: Buffer.from('mac-arm64-dmg-fixture'),
  }
  await fs.promises.writeFile(
    path.join(fixture.directory, 'latest-mac.yml'),
    fixtureMetadataFiles([primaryDmg, ...fixture.macFiles]),
  )
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
    platform: 'macos',
  }), { code: 'MACOS_UPDATE_PRIMARY_INVALID' })
})

test('verify-update-feed exposes an explicit Windows-only mode', async (t) => {
  const fixture = await createReleaseFixture(t)
  await fs.promises.rm(path.join(fixture.directory, 'latest-mac.yml'))
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)
  const result = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
    baseUrl,
    '--allow-local',
    '--metadata-only',
    '--platform=windows',
  ])

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Windows v1\.2\.3（Windows 元数据）/)
  assert.doesNotMatch(result.stdout, /macOS/)
})

test('remote feed verification names malformed macOS metadata correctly', async (t) => {
  const fixture = await createReleaseFixture(t)
  await fs.promises.writeFile(path.join(fixture.directory, 'latest-mac.yml'), 'version: [\n')
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
  }), (error) => (
    error.code === 'METADATA_YAML_INVALID'
      && /latest-mac\.yml/.test(error.message)
      && !/(^|[^-])latest\.yml/.test(error.message)
  ))
})

test('remote feed verification validates hashes for every macOS artifact', async (t) => {
  const fixture = await createReleaseFixture(t)
  const corrupted = fixture.macFiles[1]
  await fs.promises.writeFile(
    path.join(fixture.directory, corrupted.fileName),
    Buffer.alloc(corrupted.contents.length, 0x78),
  )
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), (error) => (
    error.code === 'REMOTE_ARTIFACT_HASH_MISMATCH'
      && error.message.includes(corrupted.fileName)
  ))
})

test('remote macOS feed verification requires blockmaps for both architecture ZIPs', async (t) => {
  const fixture = await createReleaseFixture(t)
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  for (const file of fixture.macFiles) {
    const blockmapPath = path.join(fixture.directory, `${file.fileName}.blockmap`)
    await fs.promises.rm(blockmapPath)
    await assert.rejects(verifyRemoteFeed({
      baseUrl,
      allowLocalHttp: true,
      verifyAssets: true,
      platform: 'macos',
    }), (error) => (
      error.code === 'REMOTE_BLOCKMAP_STATUS'
        && error.message.includes(`${file.fileName}.blockmap`)
    ))
    await fs.promises.writeFile(blockmapPath, fixtureBlockmap())
  }
})

test('remote feed verification rejects macOS artifact redirects before contacting their target', async (t) => {
  const fixture = await createReleaseFixture(t)
  let redirectedRequests = 0
  const redirectTarget = http.createServer((_request, response) => {
    redirectedRequests += 1
    response.writeHead(200).end('unexpected redirect target')
  })
  await new Promise((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => redirectTarget.close(resolve)))
  const redirectAddress = redirectTarget.address()
  const redirectedFile = fixture.macFiles[0].fileName
  const baseUrl = await serveFixtureDirectory(t, fixture.directory, (request, response) => {
    if (request.url !== `/${redirectedFile}`) return false
    response.writeHead(302, {
      Location: `http://127.0.0.1:${redirectAddress.port}/outside`,
    }).end()
    return true
  })

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_REDIRECT_FORBIDDEN' })
  assert.equal(redirectedRequests, 0)
})

test('remote feed verification reports independently missing platform metadata when allowed', async (t) => {
  const fixture = await createReleaseFixture(t)
  await fs.promises.rm(path.join(fixture.directory, 'latest-mac.yml'))
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)

  const result = await verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    allowMissing: true,
    verifyAssets: false,
  })
  assert.equal(result.missing, false)
  assert.equal(result.metadata.version, '1.2.3')
  assert.deepEqual(result.mac, { missing: true, metadata: null })

  await fs.promises.writeFile(
    path.join(fixture.directory, 'latest-mac.yml'),
    fixtureMetadataFiles(fixture.macFiles),
  )
  await fs.promises.rm(path.join(fixture.directory, 'latest.yml'))

  const windowsMissing = await verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    allowMissing: true,
    verifyAssets: false,
  })
  assert.equal(windowsMissing.missing, true)
  assert.equal(windowsMissing.metadata, null)
  assert.equal(windowsMissing.mac.missing, false)
  assert.equal(windowsMissing.mac.metadata.version, '1.2.3')
})

test('remote feed verification never follows cross-origin or out-of-directory redirects', async (t) => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  const metadata = fixtureMetadata(fileName, contents)
  let mode = 'metadata-cross-origin'
  let redirectedRequests = 0

  const redirectTarget = http.createServer((_request, response) => {
    redirectedRequests += 1
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(contents)
  })
  await new Promise((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => redirectTarget.close(resolve)))
  const redirectAddress = redirectTarget.address()
  const crossOriginUrl = `http://127.0.0.1:${redirectAddress.port}/stolen`

  const feed = http.createServer((request, response) => {
    if (request.url === '/feed/latest.yml') {
      if (mode === 'metadata-cross-origin') {
        response.writeHead(302, { Location: crossOriginUrl }).end()
        return
      }
      response.writeHead(200, {
        'Content-Type': 'application/yaml',
        'Content-Length': Buffer.byteLength(metadata),
      }).end(metadata)
      return
    }
    if (request.url === `/feed/${fileName}`) {
      if (mode === 'artifact-path-escape') {
        response.writeHead(302, { Location: `/outside/${fileName}` }).end()
        return
      }
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': contents.length,
      }).end(contents)
      return
    }
    if (request.url === `/feed/${fileName}.blockmap`) {
      if (mode === 'blockmap-cross-origin') {
        response.writeHead(307, { Location: crossOriginUrl }).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(fixtureBlockmap())
      return
    }
    if (request.url?.startsWith('/outside/')) redirectedRequests += 1
    response.writeHead(404).end()
  })
  await new Promise((resolve) => feed.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => feed.close(resolve)))
  const feedAddress = feed.address()
  const baseUrl = `http://127.0.0.1:${feedAddress.port}/feed/`

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
  }), { code: 'REMOTE_REDIRECT_FORBIDDEN' })

  mode = 'artifact-path-escape'
  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_REDIRECT_FORBIDDEN' })

  mode = 'blockmap-cross-origin'
  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_REDIRECT_FORBIDDEN' })
  assert.equal(redirectedRequests, 0)
})

test('remote feed verification sends no request for an artifact address outside the update directory', async (t) => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  let outsideRequests = 0
  let metadata = ''
  const feedRequests = []

  const elsewhere = http.createServer((_request, response) => {
    outsideRequests += 1
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': contents.length,
    }).end(contents)
  })
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => elsewhere.close(resolve)))
  const elsewhereHost = `127.0.0.1:${elsewhere.address().port}`

  const feed = http.createServer((request, response) => {
    feedRequests.push(request.url)
    if (request.url === '/feed/latest.yml') {
      response.writeHead(200, {
        'Content-Type': 'application/yaml',
        'Content-Length': Buffer.byteLength(metadata),
      }).end(metadata)
      return
    }
    if (!request.url?.startsWith('/feed/')) outsideRequests += 1
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': contents.length,
    }).end(contents)
  })
  await new Promise((resolve) => feed.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => feed.close(resolve)))
  const baseUrl = `http://127.0.0.1:${feed.address().port}/feed/`

  for (const url of [`h\ttp://${elsewhereHost}/${fileName}`, `.\t./${fileName}`]) {
    metadata = fixtureMetadata(url, contents)
    feedRequests.length = 0
    await assert.rejects(verifyRemoteFeed({
      baseUrl,
      allowLocalHttp: true,
      platform: 'windows',
    }), { code: 'METADATA_FILE_UNSAFE' }, JSON.stringify(url))
    assert.deepEqual(feedRequests, ['/feed/latest.yml'])
  }
  assert.equal(outsideRequests, 0)
})

test('remote feed verification rejects oversized metadata before reading its body', async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'application/yaml',
      'Content-Length': MAX_METADATA_BYTES + 1,
    })
    response.flushHeaders()
    setImmediate(() => {
      if (response.destroyed) return
      response.end('not-read')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()

  await assert.rejects(verifyRemoteFeed({
    baseUrl: `http://127.0.0.1:${address.port}/`,
    allowLocalHttp: true,
    verifyAssets: false,
  }), { code: 'REMOTE_BODY_TOO_LARGE' })
})

test('remote feed verification stops chunked metadata and installer bodies at their limits', async (t) => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  const metadata = fixtureMetadata(fileName, contents)
  let mode = 'metadata'

  const server = http.createServer((request, response) => {
    if (request.url === '/latest.yml' && mode === 'metadata') {
      response.writeHead(200, { 'Content-Type': 'application/yaml' })
      response.write(Buffer.alloc(MAX_METADATA_BYTES, 0x61))
      response.end('b')
      return
    }
    if (request.url === '/latest.yml') {
      response.writeHead(200, {
        'Content-Type': 'application/yaml',
        'Content-Length': Buffer.byteLength(metadata),
      }).end(metadata)
      return
    }
    if (request.url === `/${fileName}`) {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      response.write(contents)
      response.end('extra')
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}/`

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: false,
  }), { code: 'REMOTE_BODY_TOO_LARGE' })

  mode = 'artifact'
  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_ARTIFACT_SIZE_MISMATCH' })
})

test('remote feed verification rejects oversized installer declarations and blockmaps early', async (t) => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  const sha512 = createHash('sha512').update(contents).digest('base64')
  const oversizedMetadata = YAML.stringify({
    version: '1.2.3',
    files: [{ url: fileName, sha512, size: MAX_ARTIFACT_BYTES + 1 }],
    path: fileName,
    sha512,
  })
  const normalMetadata = fixtureMetadata(fileName, contents)
  let mode = 'installer-declaration'
  let installerRequests = 0

  const server = http.createServer((request, response) => {
    if (request.url === '/latest.yml') {
      const body = mode === 'installer-declaration' ? oversizedMetadata : normalMetadata
      response.writeHead(200, {
        'Content-Type': 'application/yaml',
        'Content-Length': Buffer.byteLength(body),
      }).end(body)
      return
    }
    if (request.url === `/${fileName}`) {
      installerRequests += 1
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': contents.length,
      }).end(contents)
      return
    }
    if (request.url === `/${fileName}.blockmap`) {
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': MAX_BLOCKMAP_BYTES + 1,
      })
      response.flushHeaders()
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}/`

  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_ARTIFACT_TOO_LARGE' })
  assert.equal(installerRequests, 0)

  mode = 'blockmap'
  await assert.rejects(verifyRemoteFeed({
    baseUrl,
    allowLocalHttp: true,
    verifyAssets: true,
  }), { code: 'REMOTE_BLOCKMAP_TOO_LARGE' })
  assert.equal(installerRequests, 1)
})

test('remote feed verification rejects HTML, non-gzip and malformed blockmaps', async (t) => {
  const fileName = 'XingMang-AI-Manager-1.2.3-Setup.exe'
  const contents = Buffer.from('signed-installer-fixture')
  const metadata = fixtureMetadata(fileName, contents)
  let mode = 'html'
  const server = http.createServer((request, response) => {
    if (request.url === '/latest.yml') {
      response.writeHead(200, { 'Content-Type': 'application/yaml' }).end(metadata)
      return
    }
    if (request.url === `/${fileName}`) {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(contents)
      return
    }
    if (request.url === `/${fileName}.blockmap`) {
      if (mode === 'html') {
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><html></html>')
      } else if (mode === 'plain') {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('not-gzip')
      } else {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          .end(gzipSync(Buffer.from('not-json')))
      }
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const options = {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    allowLocalHttp: true,
    verifyAssets: true,
  }

  await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_BLOCKMAP_INVALID' })
  mode = 'plain'
  await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_BLOCKMAP_INVALID' })
  mode = 'malformed'
  await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_BLOCKMAP_INVALID' })
})

test('remote feed verification rejects unexpected content encoding and cancels error bodies', async (t) => {
  const compressedMetadata = gzipSync(Buffer.from(fixtureMetadata(
    'XingMang-AI-Manager-1.2.3-Setup.exe',
    Buffer.from('signed-installer-fixture'),
  )))
  let mode = 'compressed'
  let closeResponse
  const responseClosed = new Promise((resolve) => { closeResponse = resolve })
  const server = http.createServer((_request, response) => {
    if (mode === 'compressed') {
      response.writeHead(200, {
        'Content-Type': 'application/yaml',
        'Content-Encoding': 'gzip',
        'Content-Length': compressedMetadata.length,
      }).end(compressedMetadata)
      return
    }
    response.on('close', closeResponse)
    response.writeHead(503, { 'Content-Type': 'text/plain' })
    response.write('unbounded error body')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const options = {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    allowLocalHttp: true,
    verifyAssets: false,
  }

  await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_CONTENT_ENCODING_UNSUPPORTED' })
  mode = 'error'
  await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_METADATA_STATUS' })
  await Promise.race([
    responseClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('错误响应正文未被及时取消')), 1_000)),
  ])
})

// Linux：每个架构一份清单（electron-updater 按 process.arch 找），只列它自己那个 deb，
// 没有 blockmap。下面的 deb 都是几个字节的假内容，只在本机回环地址上提供。
async function writeLinuxFixture(directory, version = '1.2.3') {
  const debs = {}
  for (const [arch, debArch, manifest] of [['x64', 'amd64', 'latest-linux.yml'], ['arm64', 'arm64', 'latest-linux-arm64.yml']]) {
    const fileName = `xingmang-ai-manager_${version}_${debArch}.deb`
    const contents = Buffer.from(`linux-${arch}-deb-fixture`)
    await fs.promises.writeFile(path.join(directory, fileName), contents)
    await fs.promises.writeFile(path.join(directory, manifest), fixtureMetadata(fileName, contents, version))
    debs[arch] = { fileName, contents, manifest }
  }
  return debs
}

async function createLinuxFixtureDirectory(t) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-linux-update-test-'))
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
  return { directory, debs: await writeLinuxFixture(directory) }
}

test('every platform registers its update manifests in one place, Linux once per architecture', () => {
  // 发布前检查、备份、回滚、发布后复核都按这张表认清单；Linux 漏一个架构，那个架构的
  // 清单就会被当成「不认识」挡掉，或者干脆没人备份。
  assert.deepEqual(UPDATE_MANIFEST_NAMES, ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml'])
})

test('a Linux manifest may only list this version\'s deb for its own architecture', () => {
  const contents = Buffer.from('deb')
  function inventory(fileNames, version, manifest) {
    const text = fixtureMetadataFiles(fileNames.map((fileName) => ({ fileName, contents })), version)
    return () => assertLinuxUpdateArchitectureInventory(parseLatestMetadata(text, manifest), manifest)
  }
  assert.doesNotThrow(inventory(['xingmang-ai-manager_1.2.3_amd64.deb'], '1.2.3', 'latest-linux.yml'))
  assert.doesNotThrow(inventory(['xingmang-ai-manager_1.2.3_arm64.deb'], '1.2.3', 'latest-linux-arm64.yml'))
  // 预发布版本：文件名照抄原版本号（electron-builder 只把控制字段里的「-」换成「~」），
  // 清单里写的也是这个名字。
  assert.doesNotThrow(inventory(['xingmang-ai-manager_1.2.3-beta.1_amd64.deb'], '1.2.3-beta.1', 'latest-linux.yml'))
  assert.throws(inventory(['xingmang-ai-manager_1.2.3~beta.1_amd64.deb'], '1.2.3-beta.1', 'latest-linux.yml'), (error) => error.code === 'LINUX_UPDATE_INVENTORY_INVALID')
  const invalid = (error) => error.code === 'LINUX_UPDATE_INVENTORY_INVALID'
  // x64 的清单指向 arm64 的包：每个 x64 客户都会下到一个 dpkg 拒装的文件。
  assert.throws(inventory(['xingmang-ai-manager_1.2.3_arm64.deb'], '1.2.3', 'latest-linux.yml'), invalid)
  assert.throws(inventory(['xingmang-ai-manager_1.2.3_amd64.deb'], '1.2.3', 'latest-linux-arm64.yml'), invalid)
  assert.throws(inventory(['xingmang-ai-manager_1.2.2_amd64.deb'], '1.2.3', 'latest-linux.yml'), invalid)
  assert.throws(inventory(['xingmang-ai-manager_1.2.3_amd64.deb', 'xingmang-ai-manager_1.2.3_arm64.deb'], '1.2.3', 'latest-linux.yml'), invalid)
  assert.throws(inventory(['XingMang-AI-Manager-1.2.3-Setup.exe'], '1.2.3', 'latest-linux.yml'), invalid)
  assert.throws(
    inventory(['xingmang-ai-manager_1.2.3_amd64.deb'], '1.2.3', 'latest-linux-ia32.yml'),
    (error) => error.code === 'VERIFY_PLATFORM_INVALID',
  )

  const sha512 = createHash('sha512').update(contents).digest('base64')
  const withoutSize = YAML.stringify({
    version: '1.2.3',
    files: [{ url: 'xingmang-ai-manager_1.2.3_amd64.deb', sha512 }],
    path: 'xingmang-ai-manager_1.2.3_amd64.deb',
    sha512,
  })
  assert.throws(
    () => assertLinuxUpdateArchitectureInventory(parseLatestMetadata(withoutSize, 'latest-linux.yml'), 'latest-linux.yml'),
    (error) => error.code === 'LINUX_UPDATE_SIZE_MISSING',
  )
})

test('a local Linux release must match the deb next to its manifest, for either architecture', async (t) => {
  const { directory, debs } = await createLinuxFixtureDirectory(t)

  // 两个架构出在同一个目录里（npm run build:linux 的默认做法）也各自核得过。
  for (const arch of ['x64', 'arm64']) {
    const result = await validateLocalLinuxRelease(directory, { arch, expectedVersion: '1.2.3' })
    assert.equal(result.metadata.version, '1.2.3')
    assert.equal(result.debPath, path.join(directory, debs[arch].fileName))
    assert.equal(result.metadataPath, path.join(directory, debs[arch].manifest))
  }
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'x64', expectedVersion: '1.2.4' }),
    (error) => error.code === 'LOCAL_VERSION_MISMATCH',
  )

  const debPath = path.join(directory, debs.x64.fileName)
  await fs.promises.writeFile(debPath, Buffer.from('linux-x64-deb-fixturX'))
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'x64' }),
    (error) => error.code === 'LOCAL_ARTIFACT_HASH_MISMATCH',
  )
  await fs.promises.writeFile(debPath, Buffer.from('short'))
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'x64' }),
    (error) => error.code === 'LOCAL_ARTIFACT_SIZE_MISMATCH',
  )
  await fs.promises.rm(debPath)
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'x64' }),
    (error) => error.code === 'LOCAL_ARTIFACT_MISSING',
  )
  await fs.promises.rm(path.join(directory, debs.arm64.manifest))
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'arm64' }),
    (error) => error.code === 'LOCAL_METADATA_MISSING',
  )
  await assert.rejects(validateLocalLinuxRelease(directory, { arch: 'ia32' }), /只接受 x64 或 arm64/)
})

test('a local Linux deb that is a symbolic link is refused', { skip: process.platform === 'win32' && '建符号链接要管理员权限' }, async (t) => {
  const { directory, debs } = await createLinuxFixtureDirectory(t)
  const debPath = path.join(directory, debs.x64.fileName)
  const elsewhere = path.join(directory, 'elsewhere.deb')
  await fs.promises.rename(debPath, elsewhere)
  await fs.promises.symlink(elsewhere, debPath)

  // 上传的是链接指向的东西，核的却是链接本身的名字，两者对不上就不该放行。
  await assert.rejects(
    validateLocalLinuxRelease(directory, { arch: 'x64' }),
    (error) => error.code === 'LOCAL_ARTIFACT_EMPTY',
  )
})

test('Linux feed verification checks both architectures and downloads each deb', async (t) => {
  const { directory, debs } = await createLinuxFixtureDirectory(t)
  const baseUrl = await serveFixtureDirectory(t, directory)

  const result = await verifyRemoteFeed({ baseUrl, allowLocalHttp: true, platform: 'linux' })
  assert.equal(result.linux.x64.metadata.version, '1.2.3')
  assert.equal(result.linux.arm64.metadata.version, '1.2.3')
  assert.equal(result.linux.arm64.metadata.files[0].relativePath, debs.arm64.fileName)

  await fs.promises.writeFile(path.join(directory, debs.arm64.fileName), Buffer.from('linux-arm64-deb-fixturX'))
  await assert.rejects(
    verifyRemoteFeed({ baseUrl, allowLocalHttp: true, platform: 'linux' }),
    (error) => error.code === 'REMOTE_ARTIFACT_HASH_MISMATCH' && error.message.includes(debs.arm64.fileName),
  )

  // 只发了一个架构：另一个架构的客户永远等不到这一版，复核必须报红。
  await fs.promises.rm(path.join(directory, debs.arm64.manifest))
  await assert.rejects(
    verifyRemoteFeed({ baseUrl, allowLocalHttp: true, verifyAssets: false, platform: 'linux' }),
    (error) => error.code === 'REMOTE_METADATA_STATUS' && /latest-linux-arm64\.yml/.test(error.message),
  )
})

test('the default feed verification still means Windows and macOS only', async (t) => {
  // Linux 开关没打开时线上没有 Linux 清单；不带参数的复核（发布后、回滚后）不能因此报红。
  const fixture = await createReleaseFixture(t)
  const baseUrl = await serveFixtureDirectory(t, fixture.directory)
  const result = await verifyRemoteFeed({ baseUrl, allowLocalHttp: true, verifyAssets: false })
  assert.equal(result.metadata.version, '1.2.3')
  assert.equal(result.linux, undefined)
})

test('verify-update-feed exposes a Linux mode that names both architectures', async (t) => {
  const { directory } = await createLinuxFixtureDirectory(t)
  const baseUrl = await serveFixtureDirectory(t, directory)
  const result = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
    baseUrl,
    '--allow-local',
    '--metadata-only',
    '--platform=linux',
  ])

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Linux x64 v1\.2\.3；arm64 v1\.2\.3（Linux x64 与 arm64 元数据）/)
  assert.doesNotMatch(result.stdout, /Windows|macOS/)
})

for (const arch of ['x64', 'arm64']) {
  test(`verify-update-feed checks only the selected Linux ${arch} manifest and deb after rollback`, async (t) => {
    const { directory, debs } = await createLinuxFixtureDirectory(t)
    const { manifest, fileName, contents } = debs[arch]
    const requested = []
    const baseUrl = await serveFixtureDirectory(t, directory, (request) => {
      requested.push(request.url)
      return false
    })
    const platform = `linux-${arch}`
    const result = await runNodeScript(path.join(__dirname, 'verify-update-feed.cjs'), [
      baseUrl, '--allow-local', '--site=xm', `--platform=${platform}`,
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `更新源校验通过：星芒站：Linux ${arch} v1.2.3（Linux ${arch} 元数据、deb 安装包）`)
    assert.deepEqual(requested, [`/${manifest}`, `/${fileName}`])

    await fs.promises.writeFile(path.join(directory, fileName), Buffer.alloc(contents.length))
    const options = { baseUrl, allowLocalHttp: true, platform }
    await assert.rejects(verifyRemoteFeed(options), { code: 'REMOTE_ARTIFACT_HASH_MISMATCH' })
    requested.length = 0
    const metadataOnly = await verifyRemoteFeed({ ...options, verifyAssets: false })
    assert.deepEqual(Object.keys(metadataOnly.linux), [arch])
    assert.deepEqual(requested, [`/${manifest}`])
  })
}

test('Linux feed verification rejects unknown architecture selectors before requesting a manifest', async (t) => {
  const { directory } = await createLinuxFixtureDirectory(t)
  const requested = []
  const baseUrl = await serveFixtureDirectory(t, directory, (request) => {
    requested.push(request.url)
    return false
  })
  for (const platform of ['linux-', 'linux-ia32', 'linux-amd64', 'linux-x64-extra']) {
    await assert.rejects(verifyRemoteFeed({ baseUrl, allowLocalHttp: true, platform }), { code: 'VERIFY_PLATFORM_INVALID' })
  }
  assert.deepEqual(requested, [])
})

test('a Linux manifest backup is verified by downloading its deb, with no blockmap to ask for', async (t) => {
  const { directory, debs } = await createLinuxFixtureDirectory(t)
  const baseUrl = await serveFixtureDirectory(t, directory)
  const metadataText = await fs.promises.readFile(path.join(directory, debs.x64.manifest), 'utf8')

  const metadata = await verifyManifestArtifacts({ baseUrl, metadataText, metadataFile: 'latest-linux.yml', allowLocalHttp: true })
  assert.equal(metadata.files[0].relativePath, debs.x64.fileName)
  // 同一份 x64 清单冒充 arm64 的备份：退回去就会把 x64 的包推给 arm64 的客户。
  await assert.rejects(
    verifyManifestArtifacts({ baseUrl, metadataText, metadataFile: 'latest-linux-arm64.yml', allowLocalHttp: true }),
    (error) => error.code === 'LINUX_UPDATE_INVENTORY_INVALID',
  )
  await assert.rejects(
    verifyManifestArtifacts({ baseUrl, metadataText, metadataFile: 'latest-linux-ia32.yml', allowLocalHttp: true }),
    (error) => error.code === 'VERIFY_PLATFORM_INVALID',
  )
})

test('the release preflight reads a single manifest, allows a first release and downloads nothing', async (t) => {
  const { directory, debs } = await createLinuxFixtureDirectory(t)
  const requested = []
  const baseUrl = await serveFixtureDirectory(t, directory, (request) => {
    requested.push(request.url)
    return false
  })

  await fs.promises.rm(path.join(directory, debs.x64.fileName))
  const present = await readRemoteManifest({ baseUrl, metadataFile: 'latest-linux.yml', allowLocalHttp: true })
  assert.equal(present.metadata.version, '1.2.3')
  assert.deepEqual(requested, ['/latest-linux.yml'])

  await fs.promises.rm(path.join(directory, debs.arm64.manifest))
  const missing = await readRemoteManifest({ baseUrl, metadataFile: 'latest-linux-arm64.yml', allowLocalHttp: true, allowMissing: true })
  assert.deepEqual(missing, { missing: true, metadata: null })
  await assert.rejects(
    readRemoteManifest({ baseUrl, metadataFile: 'latest-linux-arm64.yml', allowLocalHttp: true }),
    (error) => error.code === 'REMOTE_METADATA_STATUS',
  )
  await assert.rejects(
    readRemoteManifest({ baseUrl, metadataFile: 'latest-linux-ia32.yml', allowLocalHttp: true }),
    (error) => error.code === 'VERIFY_PLATFORM_INVALID',
  )
})

test('every artifact path the parser accepts resolves inside the update directory, with random inputs', () => {
  // Pieces the URL parser treats specially, mixed with ordinary file-name text.
  const pieces = [
    'a', 'B', '1', '-', '_', '~', 'exe', 'zip', '.', '..', '/', '//', '\\', ':', '@', '?', '#', '%',
    '%25', '%2e', '%2E', '%2f', '%5c', '%09', '%00', 'h', 'ttp', 'ttps', 'http:', 'https:', '127.0.0.1',
    ' ', '\t', '\n', '\r', '\u0000', '\u001F', '\u007F', '\u00A0', '\u3002', '\uFF0E', '\uFF0F', '|',
  ]
  const candidate = fc.array(fc.constantFrom(...pieces), { minLength: 1, maxLength: 12 })
    .map((parts) => parts.join(''))
  const bases = [
    'https://updates.example.test/',
    'https://updates.example.test/xingmang-manager/',
    'https://updates.example.test/a/b/c/',
    'http://127.0.0.1:8123/feed/',
  ]
  fc.assert(fc.property(candidate, fc.constantFrom(...bases), (raw, base) => {
    try {
      safeRelativeArtifactPath(raw)
    } catch (error) {
      if (typeof error?.code !== 'string') throw error
      return
    }
    const target = new URL(raw.trim(), base)
    const root = new URL(base)
    assert.equal(target.origin, root.origin, `${JSON.stringify(raw)} -> ${target.href}`)
    assert.ok(target.pathname.startsWith(root.pathname), `${JSON.stringify(raw)} -> ${target.href}`)
    assert.equal(target.search + target.hash, '', `${JSON.stringify(raw)} -> ${target.href}`)
  }), { numRuns: 3000 })
})
