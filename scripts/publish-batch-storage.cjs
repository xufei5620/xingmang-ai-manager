// 发布和回退共用对象读写、身份与读回规则。只允许发布端首次创建对象。
const path = require('node:path')
const { resolveUpdateUrlForVersion, verifyManifestArtifacts } = require('./update-release-utils.cjs')
const { readPinnedPublicKeys, verifyManifestText } = require('./update-manifest-signature.cjs')
const { inspectStatusSignature } = require('./service-status-signature.cjs')
const { createOrigin, verifyFeedBytes } = require('./rollback-release.cjs')

function createPublishStorage(env, run) {
  const pinned = readPinnedPublicKeys()
  const base = site => resolveUpdateUrlForVersion(env.PACKAGE_VERSION, site)
  for (const [site, prefix] of [['xm', env.OBJECT_PREFIX], ['api', env.API_OBJECT_PREFIX]]) {
    if (new URL(base(site)).pathname !== '/' + prefix + '/') throw new Error('更新目录和存储前缀不一致')
  }
  const origin = createOrigin(env, run)
  return {
    close: origin.close,
    read: origin.read,
    write(key, body, id, previous) {
      if (!key.startsWith('xm/') || key.includes('/manifests/0.2.28/')) throw new Error('此对象只允许读取')
      if (previous === null) origin.create(key, body, id)
      else origin.write(key, body, id, previous)
    },
    verifyStatus(status) {
      if (inspectStatusSignature(status, pinned) !== 'signed') throw new Error('发布状态验签未通过')
    },
    verifyManifest(site, name, body) {
      verifyManifestText(body.toString('utf8'), pinned, { site, name })
    },
    verifyArchive(site, relative, body) {
      const baseUrl = new URL('./', new URL(relative, base(site))).href
      return verifyManifestArtifacts({
        baseUrl, metadataText: body.toString('utf8'), metadataFile: path.basename(relative), timeoutMs: 900_000,
      })
    },
    async verifyFeed(key, expected) {
      const [site, ...parts] = key.split('/')
      const name = parts.pop()
      const folder = parts.length ? new URL(parts.join('/') + '/', base(site)).href : base(site)
      await verifyFeedBytes(site + '/' + name, expected, folder)
      if (key === 'xm/service-status.json' || key === 'xm/latest.yml') {
        await verifyFeedBytes(key, expected, 'https://xm-direct.solov.cc/xingmang-manager/')
      }
    },
  }
}

module.exports = { createPublishStorage }
