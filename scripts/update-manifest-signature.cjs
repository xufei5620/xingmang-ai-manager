#!/usr/bin/env node
// 给 Windows 清单 latest.yml、Mac 双架构清单 latest-mac.yml 和 Linux 的两份清单（latest-linux.yml、
// latest-linux-arm64.yml）加发布者签名（Ed25519），给 publish-release 与
// rollback-release 两个工作流调用。每个命令都要带 --site xm|api，说的是这份清单是哪一套包的：
//
//   sign --manifest <清单> --site <站>
//     用环境变量 XINGMANG_UPDATE_SIGNING_KEY（Ed25519 私钥，PKCS8 DER 的 base64）给
//     files[] 里每一项加上两个签名字段，原地写回。签之前先确认这把私钥
//     对应的公钥就在客户端内置的名单里（electron/update-package-signature.ts）——
//     secret 里放错一把钥匙，签出来的包每一台新客户端都会拒装，这一步就是挡它的。
//     Mac 还要对过 package.json 版本和清单同目录的两份发行 ZIP。
//
//   verify --manifest <清单> --site <站>
//     用客户端内置的公钥逐项验两个签名，任何一项缺一个、错一个都失败。
//
//   rollback --manifest <备份的清单> --site <站> [--release-dir <目录>]
//     Mac 和 Windows 0.2.28 只验原件，缺签直接拒绝。其余清单要带 --release-dir，
//     备份已经带两个签名的验签即可。备份是加签名之前发的老版本、一项签名都
//     没有的：必须和 GitHub Release 上同版本的安装包逐项对上 SHA-512 才补签——
//     备份清单和 R2 上的安装包在同一个桶里，拿到上传密钥的人两个都能换；GitHub
//     Release 不在那个桶里，是独立的第二个来源。对不上就失败，绝不替桶里的东西背书。
//     备份只带老格式签名的（0.2.18～0.2.26 发的）：老签名验过，再照样对过 GitHub Release，
//     才补上分站签名。
//
// 两个签名（0.2.27 起，yoyo 2026-12-03 选「两包」以后）：
//   - xingmangSignature：签「版本号 + 文件地址 + SHA-512」，0.2.26 及更早的客户端只认它，
//     发布时一直照签，老客户端才升得上来。
//   - xingmangSiteSignature：同样几项再加上站（xm 星芒站 / api 历史站），0.2.27 起的客户端只认它，
//     而且只认签着自己那一站的。两套包版本号、文件名一样，又用同一把钥匙签：只签老格式的话，
//     能往桶里写东西的人把一个站的清单连包拷进另一个站的目录，老格式签名照样验得过，那个站的
//     客户就被升成另一套包了。
//
// 为什么签 Linux：deb 由系统安装程序以 root 装，dpkg 自己不验任何签名（Debian、Ubuntu
// 默认 no-debsig），清单又和 deb 同放一个桶，跟 Windows 是同一个缺口。
//
// Mac 从经典版 0.2.28 起为回退预先双签。两站的应用共用发布证书，Squirrel.Mac 的
// 原生验签不能区分站点。双架构 ZIP 改成发行名后才签，回退时只接受已冻结的双签清单。
//
// 签的内容与 electron/update-package-signature.ts 的 buildUpdateSignaturePayload、
// buildUpdateSiteSignaturePayload 必须逐字一致，两边由 electron/update-package-signature.test.ts 钉在一起。
const fs = require('node:fs')
const path = require('node:path')
const { createHash, createPrivateKey, createPublicKey, sign, verify } = require('node:crypto')
const { MAX_ARTIFACT_BYTES, parseLatestMetadata, sha512File } = require('./update-release-utils.cjs')

const SIGNATURE_FIELD = 'xingmangSignature'
const SITE_SIGNATURE_FIELD = 'xingmangSiteSignature'
const MAC_MANIFEST = 'latest-mac.yml'
const PAYLOAD_HEADER = 'xingmang-update-signature/v1'
const SITE_PAYLOAD_HEADER = 'xingmang-update-signature/v2'
const PACKAGE_SITES = ['xm', 'api']
const SITE_LABELS = { xm: '星芒站', api: '历史站' }
const KEY_SOURCE = path.join(__dirname, '..', 'electron', 'update-package-signature.ts')
const KEY_ENV = 'XINGMANG_UPDATE_SIGNING_KEY'

class UpdateSignatureError extends Error {}

function assertSignableFields(version, url, sha512) {
  for (const field of [version, url, sha512]) {
    if (typeof field !== 'string' || !field.trim() || /[\r\n\0]/.test(field)) {
      throw new UpdateSignatureError('更新清单里的版本号、文件地址或 SHA-512 不能签名')
    }
  }
}

function buildPayload(version, url, sha512) {
  assertSignableFields(version, url, sha512)
  return `${PAYLOAD_HEADER}\nversion=${version.trim()}\nurl=${url.trim()}\nsha512=${sha512.trim()}\n`
}

/** 这份清单是哪一套包的。只认精确的 xm 或 api，没给、拼错都不签不验：签错站，那一站的新客户端全体拒装。 */
function requireSite(site) {
  if (!PACKAGE_SITES.includes(site)) throw new UpdateSignatureError('要说明这份清单是哪一套包的：--site xm（星芒站）或 --site api（历史站）')
  return site
}

function buildSitePayload(site, version, url, sha512) {
  requireSite(site)
  assertSignableFields(version, url, sha512)
  return `${SITE_PAYLOAD_HEADER}\nsite=${site}\nversion=${version.trim()}\nurl=${url.trim()}\nsha512=${sha512.trim()}\n`
}

/** 从客户端源码里读出内置公钥名单，两个标记之间一行一把。 */
function readPinnedPublicKeys(sourceText = fs.readFileSync(KEY_SOURCE, 'utf8')) {
  const match = sourceText.match(/\/\/ update-signing-keys:begin\r?\n([\s\S]*?)\/\/ update-signing-keys:end/)
  if (!match) throw new UpdateSignatureError('electron/update-package-signature.ts 里找不到公钥名单的起止标记')
  return [...match[1].matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((item) => item[1])
}

function publicKeyObject(encoded) {
  const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') throw new UpdateSignatureError('内置公钥不是 Ed25519')
  return key
}

function exportPublicKey(key) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')
}

function loadSigningKey(encoded) {
  const text = String(encoded ?? '').trim()
  if (!text) throw new UpdateSignatureError(`release 环境缺少 secret：${KEY_ENV}（见 docs/RELEASING.md「更新包签名」）`)
  let key
  try {
    key = createPrivateKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs8' })
  } catch {
    throw new UpdateSignatureError(`${KEY_ENV} 不是有效的私钥，请照 docs/RELEASING.md「更新包签名」重新粘贴`)
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new UpdateSignatureError(`${KEY_ENV} 不是 Ed25519 私钥`)
  return key
}

function readDocument(text, name) {
  // parseLatestMetadata 做完整的结构校验；这里另外拿一份可改写的文档，改完其余内容
  // 原样保留，electron-updater 读到的除了多出的签名字段之外一个字节都不变。
  const metadata = parseLatestMetadata(text, name)
  // 用到才加载：service-status-signature.cjs 借这里的读公钥、读私钥，service-status 的预览作业不装依赖也要能跑。
  const YAML = require('yaml')
  const document = YAML.parseDocument(text, { uniqueKeys: true })
  if (document.errors.length > 0) throw new UpdateSignatureError(`${name} 不是有效的 YAML`)
  const files = document.get('files')
  if (!YAML.isSeq(files) || files.items.length !== metadata.files.length) {
    throw new UpdateSignatureError(`${name} 的 files 结构不对`)
  }
  if (name === MAC_MANIFEST) {
    // minimumSystemVersion 不在签名载荷内，签发和读回时都要独立核对。
    require('./merge-macos-free-artifacts.cjs').assertMacosReleaseManifest(document.toJS({ maxAliasCount: 0 }), { requireSignatures: false })
  }
  return { metadata, document, items: files.items }
}

function entrySignature(item, field = SIGNATURE_FIELD) {
  const value = item.get(field)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function signatureMatches(signature, payload, keys) {
  const bytes = Buffer.from(signature, 'base64')
  return bytes.length === 64 && keys.some((key) => verify(null, Buffer.from(payload, 'utf8'), key, bytes))
}

function assertSigningKeyPinned(privateKey, pinnedKeys) {
  const derived = exportPublicKey(privateKey)
  if (!pinnedKeys.includes(derived)) {
    throw new UpdateSignatureError(`${KEY_ENV} 对应的公钥不在客户端内置名单里，签出来的包客户端会拒装。公钥是：${derived}`)
  }
}

/** 给每一项签上两个签名：老客户端认的那个，和带站名的那个。 */
function signManifestText(text, privateKey, pinnedKeys, { name = 'latest.yml', site } = {}) {
  requireSite(site)
  assertSigningKeyPinned(privateKey, pinnedKeys)
  const { metadata, document, items } = readDocument(text, name)
  items.forEach((item, index) => {
    const file = metadata.files[index]
    const payload = buildPayload(metadata.version, file.rawUrl, file.sha512)
    item.set(SIGNATURE_FIELD, sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64'))
    const sitePayload = buildSitePayload(site, metadata.version, file.rawUrl, file.sha512)
    item.set(SITE_SIGNATURE_FIELD, sign(null, Buffer.from(sitePayload, 'utf8'), privateKey).toString('base64'))
  })
  const signed = document.toString()
  verifyManifestText(signed, pinnedKeys, { name, site })
  return signed
}

/**
 * 只带老格式签名的备份补上分站签名，老签名原样留着：换过钥匙以后重签老签名，只认旧钥匙的老客户端
 * 就认不出了。调用前老签名必须已经验过。
 */
function addSiteSignatures(text, privateKey, pinnedKeys, { name, site }) {
  assertSigningKeyPinned(privateKey, pinnedKeys)
  const { metadata, document, items } = readDocument(text, name)
  items.forEach((item, index) => {
    const file = metadata.files[index]
    const sitePayload = buildSitePayload(site, metadata.version, file.rawUrl, file.sha512)
    item.set(SITE_SIGNATURE_FIELD, sign(null, Buffer.from(sitePayload, 'utf8'), privateKey).toString('base64'))
  })
  const signed = document.toString()
  verifyManifestText(signed, pinnedKeys, { name, site })
  return signed
}

function pinnedKeyObjects(pinnedKeys) {
  if (pinnedKeys.length === 0) throw new UpdateSignatureError('客户端里还没有内置任何更新签名公钥')
  return pinnedKeys.map(publicKeyObject)
}

/** 只验老格式签名（0.2.26 及更早的客户端认的那个）；有一项没签或签错就抛错。 */
function verifyLegacySignatures(metadata, items, keys, name) {
  items.forEach((item, index) => {
    const file = metadata.files[index]
    const signature = entrySignature(item)
    if (!signature) throw new UpdateSignatureError(`${name} 的 ${file.relativePath} 没有发布者签名`)
    if (!signatureMatches(signature, buildPayload(metadata.version, file.rawUrl, file.sha512), keys)) {
      throw new UpdateSignatureError(`${name} 的 ${file.relativePath} 签名校验不通过`)
    }
  })
}

/** 逐项验两个签名，分站签名必须签的是 site 这一站；返回验过的项数。有一项缺一个或签错就抛错。 */
function verifyManifestText(text, pinnedKeys, { name = 'latest.yml', site } = {}) {
  requireSite(site)
  const keys = pinnedKeyObjects(pinnedKeys)
  const { metadata, document, items } = readDocument(text, name)
  verifyLegacySignatures(metadata, items, keys, name)
  const otherSite = site === 'api' ? 'xm' : 'api'
  items.forEach((item, index) => {
    const file = metadata.files[index]
    const signature = entrySignature(item, SITE_SIGNATURE_FIELD)
    if (!signature) throw new UpdateSignatureError(`${name} 的 ${file.relativePath} 没有分站签名，0.2.27 起的客户端会拒装`)
    if (signatureMatches(signature, buildSitePayload(site, metadata.version, file.rawUrl, file.sha512), keys)) return
    if (signatureMatches(signature, buildSitePayload(otherSite, metadata.version, file.rawUrl, file.sha512), keys)) {
      throw new UpdateSignatureError(`${name} 的 ${file.relativePath} 签的是${SITE_LABELS[otherSite]}那套包，不是${SITE_LABELS[site]}的`)
    }
    throw new UpdateSignatureError(`${name} 的 ${file.relativePath} 分站签名校验不通过`)
  })
  if (name === MAC_MANIFEST) {
    // 先按项验签，缺签、错站仍能说清具体文件和原因；最后核对交付格式。
    require('./merge-macos-free-artifacts.cjs').assertMacosReleaseManifest(document.toJS({ maxAliasCount: 0 }), { requireSignatures: true })
  }
  return items.length
}

function sha512Base64(file) {
  return createHash('sha512').update(fs.readFileSync(file)).digest('base64')
}

/**
 * 备份引用的每个文件都要和 GitHub Release 上的同名文件逐字节对上：返回缺的那个文件名，全在返回 null，
 * 有一个对不上直接抛错。GitHub Release 只放星芒站那套的包，对上了也就说明这是星芒站那套。
 */
function missingReleaseAsset(metadata, releaseDir) {
  for (const file of metadata.files) {
    const name = path.basename(file.relativePath)
    const local = path.join(releaseDir, name)
    if (!fs.existsSync(local)) return name
    if (sha512Base64(local) !== file.sha512) {
      throw new UpdateSignatureError(`${name} 和 GitHub Release 上同名文件的 SHA-512 不一致，备份可能被换过，不能补签`)
    }
  }
  return null
}

// 事故时只能验预先双签的回退档案。按档案自身版本判断，执行回退的代码可能早已升级。
function isReadOnlyRollback(name, text) {
  return name === MAC_MANIFEST
    || (name === 'latest.yml' && parseLatestMetadata(text, name).version === '0.2.28')
}

/**
 * 回退时处理备份清单。返回 { text, action }：action 为 'verified'（本来就带两个签名）、
 * 'signed'（加签名之前的老版本，对过 GitHub Release 后补签两个）、'site-signed'（只带老格式签名的
 * 老版本，老签名验过、对过 GitHub Release 后补上分站签名）、'unsigned' 或 'legacy-signed'
 * （这两种老版本在 GitHub Release 上找不到同名安装包，原样退回，missing 是缺的文件名）。
 * 对不上、只签了一部分、签名不对都直接失败：那是备份被动过的迹象。
 *
 * 只有星芒站的 Windows 和 Linux 旧备份能补签：历史站那套从 0.2.27 起才有，发布时就带两个签名；它的包也不在 GitHub Release 上，
 * 拿不到第二个来源。
 */
function prepareRollbackText(text, { releaseDir, privateKey, pinnedKeys, name = 'latest.yml', site }) {
  requireSite(site)
  if (isReadOnlyRollback(name, text)) {
    verifyManifestText(text, pinnedKeys, { name, site })
    return { text, action: 'verified' }
  }
  const { metadata, items } = readDocument(text, name)
  const legacySigned = items.filter((item) => entrySignature(item) !== null).length
  const siteSigned = items.filter((item) => entrySignature(item, SITE_SIGNATURE_FIELD) !== null).length
  if (legacySigned === items.length && siteSigned === items.length) {
    verifyManifestText(text, pinnedKeys, { name, site })
    return { text, action: 'verified' }
  }
  if (siteSigned > 0 || (legacySigned > 0 && legacySigned < items.length)) {
    throw new UpdateSignatureError(`备份的 ${name} 只有一部分签名，可能被改过，不能用来回退`)
  }
  if (site !== 'xm') {
    throw new UpdateSignatureError(`${SITE_LABELS[site]}的备份 ${name} 没带齐两个签名，可能被改过，不能用来回退`)
  }
  if (legacySigned === items.length) {
    // 老签名不说是哪一站的：先确认它确实是发布者签的，再拿 GitHub Release 证明这是星芒站那套。
    verifyLegacySignatures(metadata, items, pinnedKeyObjects(pinnedKeys), name)
    const missing = missingReleaseAsset(metadata, releaseDir)
    // 拿不到第二个来源就不补分站签名，但回退照做：老客户端照样能退回去，只有 0.2.27 起的客户端会
    // 停在被撤回的版本上并看到「这个版本有已知问题」。
    if (missing) return { text, action: 'legacy-signed', missing }
    return { text: addSiteSignatures(text, privateKey, pinnedKeys, { name, site }), action: 'site-signed' }
  }
  const missing = missingReleaseAsset(metadata, releaseDir)
  // 拿不到第二个来源就不补签，但回退照做：老客户端照样能退回去，只有认签名的
  // 新客户端会停在被撤回的版本上并看到「这个版本有已知问题」。为这个把整次回退
  // 卡住，等于让所有人都退不回去。
  if (missing) return { text, action: 'unsigned', missing }
  return { text: signManifestText(text, privateKey, pinnedKeys, { name, site }), action: 'signed' }
}

function parseArguments(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]
    if (!flag.startsWith('--') || rest[index + 1] === undefined) throw new UpdateSignatureError(`参数不对：${flag}`)
    options[flag.slice(2)] = rest[index + 1]
  }
  return { command, options }
}

// 只在签发候选时要求安装包在场。回退和独立验签面对的可以是另一版的只读清单。
async function verifyMacosSigningFiles(text, manifestPath) {
  const { metadata } = readDocument(text, MAC_MANIFEST)
  const expected = require('../package.json').version
  if (metadata.version !== expected) {
    throw new UpdateSignatureError(`${MAC_MANIFEST} 版本 ${metadata.version} 与当前 package.json 版本 ${expected} 不一致`)
  }
  for (const file of metadata.files) {
    // readDocument 已逐项核对原始 URL 就是最终 ZIP 文件名。
    const artifact = path.join(path.dirname(manifestPath), file.rawUrl)
    const stat = fs.lstatSync(artifact, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1) {
      throw new UpdateSignatureError(`缺少单链接普通 ZIP 文件：${file.rawUrl}`)
    }
    if (stat.size !== file.size || stat.size > MAX_ARTIFACT_BYTES) {
      throw new UpdateSignatureError(`发行 ZIP 大小与 ${MAC_MANIFEST} 不一致或超过上限：${file.rawUrl}`)
    }
    if (await sha512File(artifact) !== file.sha512) {
      throw new UpdateSignatureError(`发行 ZIP 的 SHA-512 与 ${MAC_MANIFEST} 不一致：${file.rawUrl}`)
    }
  }
}

async function main(argv, env = process.env) {
  const { command, options } = parseArguments(argv)
  if (!options.manifest) throw new UpdateSignatureError('用法：update-manifest-signature.cjs sign|verify|rollback --manifest <清单> --site xm|api [--release-dir <目录>]')
  const site = requireSite(options.site)
  const text = fs.readFileSync(options.manifest, 'utf8')
  // 工作流把清单原名放在各自的目录里（release-artifacts/、restore/），报错时说的是哪一份。
  const name = path.basename(options.manifest)
  const pinnedKeys = readPinnedPublicKeys()
  if (command === 'sign') {
    if (name === MAC_MANIFEST) await verifyMacosSigningFiles(text, options.manifest)
    fs.writeFileSync(options.manifest, signManifestText(text, loadSigningKey(env[KEY_ENV]), pinnedKeys, { name, site }))
    console.log(`已给${SITE_LABELS[site]}的 ${options.manifest} 签名`)
    return
  }
  // 只读归档不取私钥，不查补签来源，也不把相同内容写回一次。
  if (command === 'verify' || (command === 'rollback' && isReadOnlyRollback(name, text))) {
    console.log(`${SITE_LABELS[site]}的 ${options.manifest}：${verifyManifestText(text, pinnedKeys, { name, site })} 个文件签名校验通过`)
    return
  }
  if (command === 'rollback') {
    if (!options['release-dir']) throw new UpdateSignatureError('rollback 需要 --release-dir')
    const result = prepareRollbackText(text, {
      releaseDir: options['release-dir'],
      privateKey: loadSigningKey(env[KEY_ENV]),
      pinnedKeys,
      name,
      site,
    })
    fs.writeFileSync(options.manifest, result.text)
    if (result.action === 'unsigned') {
      console.log(`::warning::GitHub Release 上找不到 ${result.missing}，这份老版本备份没法补签，原样退回。认签名的客户端（Windows 0.2.18 起、Linux 全部）只装带签名的包，它们会停在被撤回的版本上，并看到「这个版本有已知问题」`)
      return
    }
    if (result.action === 'legacy-signed') {
      console.log(`::warning::GitHub Release 上找不到 ${result.missing}，这份只带老格式签名的备份没法补上分站签名，原样退回。0.2.26 及更早的客户端照样能退回去；0.2.27 起的客户端只装带分站签名的包，会停在被撤回的版本上，并看到「这个版本有已知问题」`)
      return
    }
    const messages = {
      signed: '老版本备份已核对 GitHub Release 并补签',
      'site-signed': '老版本备份的老格式签名校验通过，已核对 GitHub Release 并补上分站签名',
      verified: '备份本来就带签名，校验通过',
    }
    console.log(messages[result.action])
    return
  }
  throw new UpdateSignatureError(`不认识的命令：${command}`)
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}

module.exports = {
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
}
