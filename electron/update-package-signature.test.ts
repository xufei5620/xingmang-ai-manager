import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { readMainWiringSource } from './bootstrap/main-source.test-support'
import type { PackageSite } from './package-site'
import {
  UPDATE_SIGNATURE_FIELD,
  UPDATE_SITE_SIGNATURE_FIELD,
  buildUpdateSignaturePayload,
  buildUpdateSiteSignaturePayload,
  shouldVerifyUpdateSignature,
  updateSigningPublicKeys,
  verifyUpdateEntrySignature,
} from './update-package-signature'

function keyPair(): { privateKey: KeyObject, publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }
}

const entry = { url: 'XingMang-AI-Manager-0.2.11-Setup.exe', sha512: `${'A'.repeat(86)}==` }

function signature(privateKey: KeyObject, payload: string | null): string {
  if (payload === null) throw new Error('payload')
  return sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
}

/** An entry as publish-release writes it from 0.2.27 on: the v1 signature for old clients and the site signature. */
function signed(privateKey: KeyObject, version = '0.2.11', target = entry, site: PackageSite = 'xm'): Record<string, unknown> {
  return {
    ...target,
    [UPDATE_SIGNATURE_FIELD]: signature(privateKey, buildUpdateSignaturePayload(version, target)),
    [UPDATE_SITE_SIGNATURE_FIELD]: signature(privateKey, buildUpdateSiteSignaturePayload(site, version, target)),
  }
}

describe('update package signature', () => {
  it('builds exactly the text scripts/update-manifest-signature.cjs signs', () => {
    // 与 scripts/update-manifest-signature.test.cjs 的同名断言逐字一致；改一边必须改另一边。
    // v1 是 0.2.26 及更早的客户端在认的，已经装在客户电脑上，一个字都不能改。
    expect(buildUpdateSignaturePayload('0.2.11', { url: 'a.exe', sha512: 'abc==' }))
      .toBe('xingmang-update-signature/v1\nversion=0.2.11\nurl=a.exe\nsha512=abc==\n')
    expect(buildUpdateSignaturePayload('0.2.11', { url: 'a.exe\nsha512=x', sha512: 'abc==' })).toBeNull()
    expect(buildUpdateSiteSignaturePayload('api', '0.2.27', { url: 'a.exe', sha512: 'abc==' }))
      .toBe('xingmang-update-signature/v2\nsite=api\nversion=0.2.27\nurl=a.exe\nsha512=abc==\n')
    expect(buildUpdateSiteSignaturePayload('xm', '0.2.27', { url: 'a.exe\nsha512=x', sha512: 'abc==' })).toBeNull()
  })

  it('builds the same site text the publish script signs', () => {
    const load = createRequire(__filename)
    const script = load(path.join(__dirname, '..', 'scripts', 'update-manifest-signature.cjs')) as {
      buildPayload: (version: string, url: string, sha512: string) => string
      buildSitePayload: (site: string, version: string, url: string, sha512: string) => string
    }
    for (const site of ['xm', 'api'] as const) {
      expect(buildUpdateSiteSignaturePayload(site, ' 0.2.27 ', { url: ' a.exe', sha512: 'abc== ' })).toBe(script.buildSitePayload(site, ' 0.2.27 ', ' a.exe', 'abc== '))
    }
    expect(buildUpdateSignaturePayload(' 0.2.27 ', { url: ' a.exe', sha512: 'abc== ' })).toBe(script.buildPayload(' 0.2.27 ', ' a.exe', 'abc== '))
  })

  it('accepts an entry signed by a pinned key for this site', () => {
    const { privateKey, publicKey } = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey), 'xm', [publicKey])).toEqual({ ok: true })
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey, '0.2.11', entry, 'api'), 'api', [publicKey])).toEqual({ ok: true })
  })

  it('refuses the other site\'s genuinely signed package', () => {
    // 两套包同版本、同文件名、同一把钥匙：历史站的清单和包整份拷进星芒站目录，SHA-512、老格式签名都对得上。
    const { privateKey, publicKey } = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey, '0.2.11', entry, 'api'), 'xm', [publicKey]))
      .toEqual({ ok: false, code: 'UPDATE_SIGNATURE_OTHER_SITE', message: '更新包的发布者签名校验没通过，可能被人替换过，已阻止安装。请联系客服。' })
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey, '0.2.11', entry, 'xm'), 'api', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_OTHER_SITE' })
  })

  it('refuses an entry that carries only the old-format signature', () => {
    // 老格式不分站。把另一站清单里的分站签名删掉，剩下的老签名照样是真的：认它就等于没分站。
    const { privateKey, publicKey } = keyPair()
    const { [UPDATE_SITE_SIGNATURE_FIELD]: _site, ...legacy } = signed(privateKey)
    expect(verifyUpdateEntrySignature('0.2.11', legacy, 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_MISSING' })
    // 老签名挪进分站签名那一格也不行：签的不是同一段字。
    expect(verifyUpdateEntrySignature('0.2.11', { ...legacy, [UPDATE_SITE_SIGNATURE_FIELD]: legacy[UPDATE_SIGNATURE_FIELD] }, 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })

  it('accepts a signature from any pinned key so a replacement key can be rolled in', () => {
    const current = keyPair()
    const next = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', signed(next.privateKey), 'xm', [current.publicKey, next.publicKey])).toEqual({ ok: true })
  })

  it('rejects a missing signature instead of letting it through', () => {
    const { publicKey } = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', { ...entry }, 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_MISSING' })
  })

  it('rejects a signature from a key the client does not pin', () => {
    const attacker = keyPair()
    const { publicKey } = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', signed(attacker.privateKey), 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
    // 拿别的钥匙签成另一站的，也只是签错，不报成「另一站的包」。
    expect(verifyUpdateEntrySignature('0.2.11', signed(attacker.privateKey, '0.2.11', entry, 'api'), 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })

  it('rejects a genuine signature moved onto another package or version', () => {
    const { privateKey, publicKey } = keyPair()
    const genuine = signed(privateKey)
    expect(verifyUpdateEntrySignature('0.2.11', { ...genuine, sha512: `${'B'.repeat(86)}==` }, 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
    expect(verifyUpdateEntrySignature('0.2.12', genuine, 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })

  it('rejects a malformed signature value', () => {
    const { publicKey } = keyPair()
    expect(verifyUpdateEntrySignature('0.2.11', { ...entry, [UPDATE_SITE_SIGNATURE_FIELD]: 'not-base64' }, 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
    expect(verifyUpdateEntrySignature('0.2.11', { ...entry, [UPDATE_SITE_SIGNATURE_FIELD]: 42 }, 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })

  it('refuses everything when no usable key is configured', () => {
    const { privateKey } = keyPair()
    const { privateKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaPublic = rsa.export({ format: 'der', type: 'pkcs8' }).toString('base64')
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey), 'xm', [])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_UNCONFIGURED' })
    expect(verifyUpdateEntrySignature('0.2.11', signed(privateKey), 'xm', ['garbage', rsaPublic])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_UNCONFIGURED' })
  })

  it('requires the site signature even on the natively signed Mac channel', () => {
    expect(shouldVerifyUpdateSignature('darwin')).toBe(true)
    expect(shouldVerifyUpdateSignature('darwin', false)).toBe(true)
    expect(shouldVerifyUpdateSignature('darwin', true)).toBe(true)
  })

  it('keeps the unsigned-channel requirement on Windows and Linux', () => {
    expect(shouldVerifyUpdateSignature('win32')).toBe(true)
    // Linux 的 deb 交给系统安装程序以 root 装，dpkg 自己不验签：只剩这道。
    expect(shouldVerifyUpdateSignature('linux')).toBe(true)
    expect(shouldVerifyUpdateSignature('win32', false)).toBe(false)
    expect(shouldVerifyUpdateSignature('linux', false)).toBe(false)
  })

  it('uses the platform and channel rule for this package\'s own site', () => {
    const main = readMainWiringSource()
    expect(main).toContain('...(shouldVerifyUpdateSignature(process.platform, unsignedChannel)\n'
      + '        ? { verifyPackageSignature: (version: string, entry: Readonly<Record<string, unknown>>) => verifyUpdateEntrySignature(version, entry, packageSite) }\n'
      + '        : {}),')
    expect(main.match(/verifyPackageSignature:/g)).toHaveLength(1)
    // 站就是 main.ts 从包里读出来的那一个，跟登录、更新目录、撤回记录用的同一个。
    expect(main).toContain('const packageSite = resolvePackageSite(applicationPackage.xingmangPackageSite)')
    expect(main).toContain('      setToolRouteRewriteMode: (mode) => { toolRouteRewriteMode = mode },\n      packageSite,\n    })')
  })

  it('pins only well-formed Ed25519 keys', () => {
    // 名单空了，Windows 和 Linux 客户端会拒装所有更新，发布时的签名那一步也会失败。
    expect(updateSigningPublicKeys.length).toBeGreaterThan(0)
    for (const key of updateSigningPublicKeys) {
      // Every Ed25519 SPKI DER key starts with the same 12-byte header.
      expect(key).toMatch(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/)
    }
  })
})

describe('update package signature from publish to client', () => {
  const load = createRequire(__filename)
  const { signManifestText } = load(path.join(__dirname, '..', 'scripts', 'update-manifest-signature.cjs')) as {
    signManifestText: (text: string, privateKey: KeyObject, pinnedKeys: readonly string[], options: { name?: string, site: PackageSite }) => string
  }
  // electron-updater 读清单用的就是这一个（js-yaml），发布脚本改写清单用的是 yaml：
  // 两边对同一份文字解析出的版本号、地址和摘要必须一致，签名才验得过。
  const { parseUpdateInfo } = load('electron-updater/out/providers/Provider') as {
    parseUpdateInfo: (rawData: string, channelFile: string, channelFileUrl: URL) => { version: string, files: Record<string, unknown>[] }
  }

  // electron-builder 写出来的样子：顶层 path/sha512 与 files[0] 重复，releaseDate 带引号。
  function windowsManifest(version: string): string {
    const file = `XingMang-AI-Manager-${version}-Setup.exe`
    const sha512 = createHash('sha512').update(`installer ${version}`).digest('base64')
    return [
      `version: ${version}`,
      'files:',
      `  - url: ${file}`,
      `    sha512: ${sha512}`,
      '    size: 123456789',
      `path: ${file}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-10-08T12:00:00.000Z'",
      '',
    ].join('\n')
  }

  it('accepts the manifest publish-release signs once electron-updater has parsed it', () => {
    const { privateKey, publicKey } = keyPair()
    const info = parseUpdateInfo(signManifestText(windowsManifest('0.2.18'), privateKey, [publicKey], { site: 'xm' }), 'latest.yml', new URL('https://updates.example.test/latest.yml'))
    expect(info.files).toHaveLength(1)
    expect(verifyUpdateEntrySignature(info.version, info.files[0], 'xm', [publicKey])).toEqual({ ok: true })
    expect(verifyUpdateEntrySignature('0.2.19', info.files[0], 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })

  it('keeps the old-format signature old clients check next to the site signature', () => {
    // 0.2.26 及更早的客户端只认 xingmangSignature（v1）：发布签出来的清单里它必须照旧对得上，老客户端才升得上来。
    const { privateKey, publicKey } = keyPair()
    const info = parseUpdateInfo(signManifestText(windowsManifest('0.2.27'), privateKey, [publicKey], { site: 'xm' }), 'latest.yml', new URL('https://updates.example.test/latest.yml'))
    const target = { url: String(info.files[0].url), sha512: String(info.files[0].sha512) }
    const v1 = buildUpdateSignaturePayload(info.version, target)
    expect(v1).not.toBeNull()
    expect(info.files[0][UPDATE_SIGNATURE_FIELD]).toBe(signature(privateKey, v1))
  })

  it('refuses the other site\'s manifest copied into this site\'s feed', () => {
    const { privateKey, publicKey } = keyPair()
    const history = parseUpdateInfo(signManifestText(windowsManifest('0.2.27'), privateKey, [publicKey], { site: 'api' }), 'latest.yml', new URL('https://updates.example.test/latest.yml'))
    expect(verifyUpdateEntrySignature(history.version, history.files[0], 'api', [publicKey])).toEqual({ ok: true })
    expect(verifyUpdateEntrySignature(history.version, history.files[0], 'xm', [publicKey])).toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_OTHER_SITE' })
  })

  it('accepts a signed Linux manifest the same way', () => {
    const { privateKey, publicKey } = keyPair()
    const file = 'xingmang-ai-manager_0.2.22_amd64.deb'
    const sha512 = createHash('sha512').update('deb 0.2.22').digest('base64')
    // latest-linux.yml 和 latest.yml 同一个样子，只是没有 blockmap。
    const manifest = [
      'version: 0.2.22',
      'files:',
      `  - url: ${file}`,
      `    sha512: ${sha512}`,
      '    size: 104857600',
      `path: ${file}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-10-27T12:00:00.000Z'",
      '',
    ].join('\n')
    const info = parseUpdateInfo(signManifestText(manifest, privateKey, [publicKey], { name: 'latest-linux.yml', site: 'xm' }), 'latest-linux.yml', new URL('https://updates.example.test/latest-linux.yml'))
    expect(verifyUpdateEntrySignature(info.version, info.files[0], 'xm', [publicKey])).toEqual({ ok: true })
    // 把签过名的 x64 那一项挪给 arm64 的包也不行：签的是地址。
    expect(verifyUpdateEntrySignature(info.version, { ...info.files[0], url: 'xingmang-ai-manager_0.2.22_arm64.deb' }, 'xm', [publicKey]))
      .toMatchObject({ ok: false, code: 'UPDATE_SIGNATURE_INVALID' })
  })
})
