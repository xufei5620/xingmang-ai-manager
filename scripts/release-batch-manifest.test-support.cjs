// 仅用于离线演练。一次演练两站共用临时公钥，错站只能靠 v2 的站名发现。
const { createHash, generateKeyPairSync } = require('node:crypto')
const { gzipSync } = require('node:zlib')
const YAML = require('yaml')
const { debFileName, manifestArchitecture } = require('./linux-artifact-names.cjs')
const { ARCHITECTURES, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { signManifestText } = require('./update-manifest-signature.cjs')

function installerNames(name, version) {
  if (name === 'latest.yml') return [`XingMang-AI-Manager-${version}-Setup.exe`]
  if (name === 'latest-mac.yml') return ARCHITECTURES.map((arch) => releaseArtifactNames(version, arch).zip)
  return [debFileName(version, manifestArchitecture(name))]
}

function createBatchManifestFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pinnedKeys = [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')]

  function build({ site, name, version, minimumSystemVersion, marker = '', contentSite = site }) {
    const artifacts = new Map()
    const files = installerNames(name, version).map((url) => {
      const payload = Buffer.from(`${contentSite}/${url}/${marker}`)
      const sha512 = createHash('sha512').update(payload).digest('base64')
      artifacts.set(url, payload)
      if (!url.endsWith('.deb')) {
        artifacts.set(`${url}.blockmap`, gzipSync(JSON.stringify({
          version: '2',
          files: [{ name: 'file', offset: 0, sizes: [payload.length], checksums: [sha512] }],
        })))
      }
      return { url, size: payload.length, sha512 }
    })
    const document = { version, files, path: files[0].url, sha512: files[0].sha512 }
    if (name === 'latest-mac.yml') {
      // 各版本的下限仅为实验值，不能当成正式发布阈值。
      document.minimumSystemVersion = minimumSystemVersion ?? (version.startsWith('0.') ? '22.0.0' : '22.5.0')
    }
    const text = signManifestText(YAML.stringify(document), privateKey, pinnedKeys, { name, site })
    return { bytes: Buffer.from(text), artifacts }
  }

  return { pinnedKeys, build }
}

module.exports = { createBatchManifestFixture }
