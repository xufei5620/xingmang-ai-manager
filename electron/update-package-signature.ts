import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { PackageSite } from './package-site'
import { uiPageNames } from './ui-page-names'

// Why this exists: the Windows installer carries no Authenticode signature, and
// latest.yml sits in the same R2 bucket as the installer it describes. Anyone who
// obtains the bucket's upload credential can replace both and the SHA-512 check
// still passes. The publisher's Ed25519 key never touches the bucket: it lives only
// in the GitHub `release` environment and signs each manifest entry at publish
// time, so a forged installer cannot carry a signature these keys accept.
//
// Each entry is the base64 of an Ed25519 public key in SPKI DER form (60 chars).
// More than one key is allowed so a replacement key can ship one release before the
// old one is retired; removing a key strands every client that only trusts it.
// scripts/update-manifest-signature.cjs reads this list from the source text, so
// keep one quoted key per line between the two markers.
// update-signing-keys:begin
export const updateSigningPublicKeys: readonly string[] = [
  // 2026-10-08 yoyo 生成，私钥只在 release 环境的 XINGMANG_UPDATE_SIGNING_KEY 里。
  'MCowBQYDK2VwAyEAoPgUK8oEbKhzPMGpEAOmkOBaIjgSGazK/p0np8+nI5s=',
]
// update-signing-keys:end

/**
 * Field that publish-release adds to every `files[]` entry of latest.yml and the two Linux manifests,
 * signed over the v1 text below. Clients up to 0.2.26 check only this one, so publishing keeps adding it.
 */
export const UPDATE_SIGNATURE_FIELD = 'xingmangSignature'

/**
 * Field signed over the v2 text, which also names the package site. This is the one the client checks
 * (0.2.27 on). publish-release adds it next to UPDATE_SIGNATURE_FIELD on every entry.
 */
export const UPDATE_SITE_SIGNATURE_FIELD = 'xingmangSiteSignature'

/**
 * Which platforms' unsigned-channel updates must carry the publisher signature.
 * Windows has no Authenticode signature; a Linux .deb is opened as root by the
 * system installer and dpkg checks no signature of its own (Debian and Ubuntu
 * ship `no-debsig`). Both manifests sit in the bucket next to the package, so
 * without this a leaked upload credential reaches every client's next update.
 * macOS is left out: Squirrel.Mac already checks the Apple signature against
 * the publisher certificate the installed app pins.
 */
export function shouldVerifyUpdateSignature(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'linux'
}

// The signed text binds the version as well as the file: without it an old,
// genuinely signed installer could be re-announced under a higher version number.
// scripts/update-manifest-signature.cjs builds the same text; the two are pinned
// together by update-package-signature.test.ts.
const PAYLOAD_HEADER = 'xingmang-update-signature/v1'

// Since 0.2.27 every release ships as two sets of packages, one per site
// (package-site.ts), with the same app identity, the same file names and the
// same publisher key. v1 text binds neither set, so a v1 signature from one
// site's manifest verifies just as well in the other site's feed: whoever can
// write to the bucket could move one site's customers onto the other site's
// build. v2 text carries the site, and the client only accepts its own.
const SITE_PAYLOAD_HEADER = 'xingmang-update-signature/v2'

export interface SignedUpdateEntry {
  url: string
  sha512: string
}

export type UpdateSignatureVerdict =
  | { ok: true }
  | { ok: false, code: 'UPDATE_SIGNATURE_MISSING' | 'UPDATE_SIGNATURE_INVALID' | 'UPDATE_SIGNATURE_OTHER_SITE' | 'UPDATE_SIGNATURE_UNCONFIGURED', message: string }

function hasLineBreak(value: string): boolean {
  return /[\r\n\0]/.test(value)
}

function usableFields(fields: readonly unknown[]): boolean {
  return fields.every((field) => typeof field === 'string' && field.trim() !== '' && !hasLineBreak(field))
}

/**
 * The v1 text: what clients up to 0.2.26 verify and what publish still signs for
 * them. This build never accepts it on its own (see verifyUpdateEntrySignature).
 */
export function buildUpdateSignaturePayload(version: string, entry: SignedUpdateEntry): string | null {
  const fields = [version, entry.url, entry.sha512]
  if (!usableFields(fields)) return null
  return `${PAYLOAD_HEADER}\nversion=${version.trim()}\nurl=${entry.url.trim()}\nsha512=${entry.sha512.trim()}\n`
}

/** The v2 text: the v1 fields plus the site whose customers the entry is for. */
export function buildUpdateSiteSignaturePayload(site: PackageSite, version: string, entry: SignedUpdateEntry): string | null {
  if (site !== 'xm' && site !== 'api') return null
  const fields = [version, entry.url, entry.sha512]
  if (!usableFields(fields)) return null
  return `${SITE_PAYLOAD_HEADER}\nsite=${site}\nversion=${version.trim()}\nurl=${entry.url.trim()}\nsha512=${entry.sha512.trim()}\n`
}

function parsePublicKey(encoded: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519' ? key : null
  } catch {
    return null
  }
}

function decodeSignature(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.trim())) return null
  const bytes = Buffer.from(value.trim(), 'base64')
  return bytes.length === 64 ? bytes : null
}

/**
 * Checks a publisher signature over text another publisher-signed file builds
 * (acceleration-online-nodes.ts). The caller's text must start with its own
 * header, so a signature made for one kind of file never verifies as another.
 * Never throws; a build with no configured key accepts nothing.
 */
export function verifyPublisherSignature(
  payload: string,
  signature: unknown,
  publicKeys: readonly string[] = updateSigningPublicKeys,
): boolean {
  const keys = publicKeys.map(parsePublicKey).filter((key): key is KeyObject => key !== null)
  const signatureBytes = decodeSignature(signature)
  if (keys.length === 0 || !signatureBytes || typeof payload !== 'string' || !payload) return false
  const data = Buffer.from(payload, 'utf8')
  return keys.some((key) => {
    try {
      return verify(null, data, key, signatureBytes)
    } catch {
      return false
    }
  })
}

function verifiedByAnyKey(payload: string, signatureBytes: Buffer, keys: readonly KeyObject[]): boolean {
  const data = Buffer.from(payload, 'utf8')
  return keys.some((key) => {
    try {
      return verify(null, data, key, signatureBytes)
    } catch {
      return false
    }
  })
}

function otherPackageSite(site: PackageSite): PackageSite {
  return site === 'api' ? 'xm' : 'api'
}

/**
 * Checks the publisher signature on the manifest entry the downloaded package was
 * matched to, for this build's own site. Never throws: every way the check can
 * fail is a rejection, and a build with no configured key rejects too rather
 * than quietly skipping.
 *
 * Only the site signature counts. An entry carrying just the v1 signature is
 * refused like an unsigned one: v1 names no site, and stripping the v2 field
 * from the other site's manifest must not turn it back into something this
 * client installs. Backups published before the site signature existed get it
 * added when they are rolled back to (scripts/update-manifest-signature.cjs).
 */
export function verifyUpdateEntrySignature(
  version: string,
  // Takes the manifest entry as electron-updater parsed it: nothing in it is
  // trusted to have the declared shape until checked here.
  entry: Readonly<Record<string, unknown>>,
  site: PackageSite,
  publicKeys: readonly string[] = updateSigningPublicKeys,
): UpdateSignatureVerdict {
  const keys = publicKeys.map(parsePublicKey).filter((key): key is KeyObject => key !== null)
  if (keys.length === 0) {
    return { ok: false, code: 'UPDATE_SIGNATURE_UNCONFIGURED', message: `当前版本未配置更新包签名公钥，已阻止安装，${uiPageNames().updateRejected}。` }
  }
  const signature = entry[UPDATE_SITE_SIGNATURE_FIELD]
  if (signature === undefined || signature === null || signature === '') {
    return { ok: false, code: 'UPDATE_SIGNATURE_MISSING', message: '更新清单中缺少发布者签名，已阻止安装。请稍后重试，如持续出现请联系客服。' }
  }
  const signatureBytes = decodeSignature(signature)
  const target = typeof entry.url === 'string' && typeof entry.sha512 === 'string'
    ? { url: entry.url, sha512: entry.sha512 }
    : null
  const payload = target ? buildUpdateSiteSignaturePayload(site, version, target) : null
  if (!signatureBytes || !target || payload === null) {
    return { ok: false, code: 'UPDATE_SIGNATURE_INVALID', message: '更新包的发布者签名格式不对，已阻止安装。请联系客服。' }
  }
  if (verifiedByAnyKey(payload, signatureBytes, keys)) return { ok: true }
  // Same wording as any other bad signature: the customer can do nothing
  // different about it. The separate code tells support (and the log) that the
  // package is genuine but was published for the other set.
  const otherSitePayload = buildUpdateSiteSignaturePayload(otherPackageSite(site), version, target)
  const message = '更新包的发布者签名校验没通过，可能被人替换过，已阻止安装。请联系客服。'
  if (otherSitePayload !== null && verifiedByAnyKey(otherSitePayload, signatureBytes, keys)) {
    return { ok: false, code: 'UPDATE_SIGNATURE_OTHER_SITE', message }
  }
  return { ok: false, code: 'UPDATE_SIGNATURE_INVALID', message }
}
