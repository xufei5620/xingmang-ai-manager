import { createHash } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { readBoundedFile } from './bounded-file'
import { runCommand } from './command-runner'
import { darwinDeepVerificationTimeoutMs } from './macos-code-signing'
import { createTrustedTemporaryDirectory } from './trusted-temp'

export type MacUpdateChannel = { kind: 'free' } | { kind: 'developer-id'; certificateSha1: string }

// scripts/macos-published-signing-identity.cjs is not shipped. A test checks this
// public fingerprint against the release ledger so a rotation cannot drift.
const publishedFreeCertificateSha256 = 'E42381A8DFC717865E9ECDDF26EB548AEED76C5FBE7FBFB5806FCF2EDD2ADB08'

export function macUpdateSigningRequirement(sha1: string, sha256: string): { channel: MacUpdateChannel; requirement: string } {
  if (!/^[A-F0-9]{40}$/.test(sha1) || !/^[A-F0-9]{64}$/.test(sha256)) throw new Error('签名证书指纹无效')
  const requirement = `identifier "com.xingmang.ai.manager" and certificate leaf = H"${sha1}"`
  if (sha256 === publishedFreeCertificateSha256) return { channel: { kind: 'free' }, requirement }
  return {
    channel: { kind: 'developer-id', certificateSha1: sha1 },
    requirement: requirement + ' and anchor apple generic'
      + ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
      + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
  }
}

// codesign's printed Authority and TeamIdentifier are not a trust decision.
// Pin the extracted leaf in the verification itself. A missing, ad-hoc, foreign
// self-signed or damaged signature must never fall through to the free feed.
export async function inspectMacUpdateChannel(executable: string): Promise<MacUpdateChannel | null> {
  const bundle = path.posix.dirname(path.posix.dirname(path.posix.dirname(executable)))
  if (!path.posix.isAbsolute(executable) || !bundle.endsWith('.app')
    || path.posix.dirname(executable) !== `${bundle}/Contents/MacOS`) return null
  const options = {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
    trustedOnly: false, maxOutputBytes: 64 * 1024,
  }
  try {
    const directory = await createTrustedTemporaryDirectory('mac-update-identity')
    try {
      // macOS may expose TMPDIR under /var; bounded reads need /private/var.
      const prefix = path.join(await realpath(directory), 'leaf-')
      await runCommand({
        executable: '/usr/bin/codesign', argv: ['--display', `--extract-certificates=${prefix}`, bundle],
      }, { ...options, timeoutMs: 10_000 })
      const leaf = await readBoundedFile(prefix + '0', 64 * 1024, '应用签名证书')
      const { requirement, channel } = macUpdateSigningRequirement(
        createHash('sha1').update(leaf).digest('hex').toUpperCase(),
        createHash('sha256').update(leaf).digest('hex').toUpperCase(),
      )
      await runCommand({
        executable: '/usr/bin/codesign', argv: ['--verify', '--strict', '--all-architectures', `-R=${requirement}`, bundle],
      }, { ...options, timeoutMs: darwinDeepVerificationTimeoutMs })
      return channel
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  } catch {
    return null
  }
}
