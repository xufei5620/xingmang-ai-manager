#!/usr/bin/env node
// 存档作业只接受两个站的 Windows 和 Mac 成品。对象名从版本和架构推导，
// 不从出包目录枚举，根清单和放量文件没有写入口。
const { spawnSync } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { ARCHITECTURES, PRODUCT_PREFIX, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { buildReleasePlan } = require('./release-sites.cjs')
const { requirePlainVersion } = require('./rollback-release.cjs')
const { readPinnedPublicKeys, verifyManifestText } = require('./update-manifest-signature.cjs')
const {
  MAX_ARTIFACT_BYTES, MAX_BLOCKMAP_BYTES, MAX_METADATA_BYTES, assertBlockmap,
  parseLatestMetadata, resolveUpdateUrlForVersion, sha512File,
} = require('./update-release-utils.cjs')

function fileSize(file, limit) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > limit) {
    throw new Error(`存档文件类型或大小不符合要求：${path.basename(file)}`)
  }
  return stat.size
}

// 两条线路的 DMG 同名。正式版必须与核准清单里的构建记录相同，
// 和存档读回用的 SHA-512 一起算，避免把每个安装包再读一遍。
async function verifiedImageSha512(file, size, record) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of fs.createReadStream(file)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  if (record?.size !== size || record.sha256 !== sha256.digest('hex')) {
    throw new Error(`正式版 ${path.basename(file)} 与清单不一致`)
  }
  return sha512.digest('base64')
}

async function planArchive({ directory, version, pinnedKeys, env }) {
  if (requirePlainVersion(version, '存档版本') !== version) throw new Error('请使用正式版本号存档')
  const packages = []
  const manifests = []
  const feeds = [
    { site: 'xm', folder: 'release-artifacts', macDigest: 'XM_MAC_SHA256' },
    { site: 'api', folder: 'release-artifacts-api', macDigest: 'API_MAC_SHA256' },
  ]
  if (buildReleasePlan(version, 'both', true).developer_id) {
    feeds.push({ site: 'xm', folder: 'release-artifacts-developer-id', macDigest: 'XM_DEVELOPER_ID_SHA256', developerId: true })
  }
  for (const { site, folder, macDigest, developerId = false } of feeds) {
    const dir = path.join(directory, folder)
    const base = new URL(resolveUpdateUrlForVersion(version, site))
    if (developerId) base.pathname += 'developer-id/'
    function target(relative) {
      return { key: base.pathname.slice(1) + relative, url: new URL(relative, base).href }
    }
    const installer = `${PRODUCT_PREFIX}-${version}-Setup.exe`
    const names = developerId ? developerIdArtifactNames : releaseArtifactNames
    const mac = ARCHITECTURES.map(arch => names(version, arch))
    let images
    for (const name of developerId ? ['latest-mac.yml'] : ['latest.yml', 'latest-mac.yml']) {
      const file = path.join(dir, name)
      const size = fileSize(file, MAX_METADATA_BYTES)
      const bytes = fs.readFileSync(file)
      const text = bytes.toString('utf8')
      const metadata = parseLatestMetadata(text, name)
      verifyManifestText(text, pinnedKeys, { name, site })
      const windows = name === 'latest.yml'
      const expected = windows ? [installer] : mac.map(item => item.zip)
      if (metadata.version !== version || metadata.files.length !== expected.length
        || !expected.every(url => metadata.files.some(entry => entry.rawUrl === url))) {
        throw new Error(`${site} 的 ${name} 与 ${version} 版本的安装包不一致`)
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (!windows && digest !== env[macDigest]) {
        throw new Error(`${developerId ? 'xm 正式版' : site} 的 Mac 清单与签发时不一致`)
      }
      if (developerId) {
        images = metadata.xingmangDeveloperIdDmgs
        if (!images || Object.keys(images).length !== mac.length) throw new Error('正式版清单缺少两种架构的 DMG 记录')
      }
      const relative = `manifests/${version}/${name}`
      manifests.push({
        ...target(relative), file, size, type: 'text/yaml', sha512: createHash('sha512').update(bytes).digest('base64'),
        digest, digestKey: windows ? site + '_windows_sha256' : macDigest.toLowerCase(),
      })
      for (const entry of metadata.files) {
        const payload = path.join(dir, entry.rawUrl)
        const length = fileSize(payload, MAX_ARTIFACT_BYTES)
        if ((entry.size !== null && entry.size !== length) || await sha512File(payload) !== entry.sha512) {
          throw new Error(`${site} 的 ${entry.rawUrl} 与清单不一致`)
        }
        const map = entry.rawUrl + '.blockmap'
        const mapFile = path.join(dir, map)
        const mapSize = fileSize(mapFile, MAX_BLOCKMAP_BYTES)
        const mapBytes = fs.readFileSync(mapFile)
        assertBlockmap(mapBytes, map, 'ARCHIVE_BLOCKMAP_INVALID')
        packages.push({
          ...target(entry.rawUrl), file: payload, size: length, sha512: entry.sha512,
          type: windows ? 'application/vnd.microsoft.portable-executable' : 'application/zip',
        }, {
          ...target(map), file: mapFile, size: mapSize, type: 'application/octet-stream',
          sha512: createHash('sha512').update(mapBytes).digest('base64'),
        })
      }
    }
    for (const { dmg } of mac) {
      const file = path.join(dir, dmg)
      const size = fileSize(file, MAX_ARTIFACT_BYTES)
      packages.push({
        ...target(dmg), file, size, type: 'application/x-apple-diskimage',
        sha512: developerId ? await verifiedImageSha512(file, size, images[dmg]) : await sha512File(file),
      })
    }
  }
  return { packages, manifests }
}

async function archiveRelease({ directory, version, pinnedKeys, env, run = spawnSync }) {
  const { packages, manifests } = await planArchive({ directory, version, pinnedKeys, env })
  const temp = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'release-archive-'))
  const copy = path.join(temp, 'readback')
  const options = { encoding: 'utf8', timeout: 910_000 }
  function storage(operation, item, args) {
    return run('aws', ['s3api', operation, '--bucket', env.R2_BUCKET, '--key', item.key,
      '--endpoint-url', `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, ...args], options)
  }

  async function compare(item) {
    if (fs.statSync(copy).size !== item.size || await sha512File(copy) !== item.sha512) {
      throw new Error(`${item.key} 与本次产物不一致，已停止存档`)
    }
    fs.unlinkSync(copy)
  }

  // 多读一个字节，既能识别尾部追加，也不会把任意大的对象拉回发布机。
  async function exists(item) {
    const read = storage('get-object', item, ['--range', `bytes=0-${item.size}`, copy])
    if (read.status !== 0) {
      if (!read.error && /\(NoSuchKey\) when calling the GetObject operation/.test(read.stderr)) return false
      throw new Error(`不能读取 ${item.key}，无法确认是否已存档`)
    }
    await compare(item)
    if (item.digest) {
      const id = JSON.parse(read.stdout || '{}').Metadata?.['object-id']
      if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || (item.id && id !== item.id)) {
        throw new Error(`${item.key} 归档对象身份缺失或与写入时不符`)
      }
      item.id = id
    }
    return true
  }

  try {
    // 两站全部预检，再补缺件。预检和写入之间出现的对象也不得覆盖。
    const missing = new Set()
    for (const item of [...manifests, ...packages]) {
      if (!await exists(item)) missing.add(item)
    }
    for (const item of [...packages, ...manifests]) {
      if (missing.has(item)) {
        const args = ['--if-none-match', '*', '--body', item.file, '--content-type', item.type]
        if (item.digest) {
          item.id = randomUUID()
          args.push('--cache-control', 'no-cache', '--metadata', 'object-id=' + item.id)
        }
        const write = storage('put-object', item, args)
        // 冲突或结果未知，只回读，不退回普通覆盖写。
        if ((item.digest || write.status !== 0) && !await exists(item)) throw new Error(`未能存档 ${item.key}`)
      }
      const read = run('curl', ['--fail', '--silent', '--show-error', '--proto', '=https',
        '--max-time', '900', '--max-filesize', String(item.size), '--output', copy,
        '--write-out', '%{http_code}', item.url], options)
      if (read.status !== 0 || read.stdout !== '200') throw new Error(`不能从更新目录读回 ${item.key}`)
      await compare(item)
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  const lines = [`### ${version} 已存档，未推送`, `${env.GITHUB_SHA} · ${env.GITHUB_RUN_ID}/${env.GITHUB_RUN_ATTEMPT}`, '']
  for (const item of manifests) {
    lines.push(`- ${item.url} · ${item.size} 字节 · ${item.digestKey}=${item.digest}`)
  }
  // 后续发布用这次获批作业的原件核对，不能把桶里现有的内容当作批准依据。
  const evidence = Object.fromEntries(manifests.map(item => [item.key, { id: item.id, sha256: item.digest }]))
  lines.push('', '将下列等号右侧原文保留在 release 环境的同名变量中。', '', '```', 'ROLLBACK_ARCHIVES=' + JSON.stringify(evidence), '```')
  lines.push('', '安装包和差分文件', '')
  for (const item of packages) lines.push(`- ${item.url} · ${item.size} 字节 · SHA-512 \`${item.sha512}\``)
  return lines.join('\n') + '\n'
}

async function main() {
  const env = process.env
  const version = require('../package.json').version
  if (version !== env.PACKAGE_VERSION) throw new Error('存档版本与检出版本不一致')
  const summary = await archiveRelease({ directory: process.cwd(), version, pinnedKeys: readPinnedPublicKeys(), env })
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary)
}

if (require.main === module) {
  main().catch(error => {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { archiveRelease }
