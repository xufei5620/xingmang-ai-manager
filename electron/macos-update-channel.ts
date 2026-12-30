import { createHash } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { readDirectoryEntries } from './bounded-directory'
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

const options = {
  env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  trustedOnly: false, maxOutputBytes: 64 * 1024,
}

// --strict=symlinks skips the sideband check for the entire bundle. Limit
// that exception to Finder's bundle flag and its top-level custom icon.
// Compare the full output, including byte counts before log sanitization.
async function hasOnlyFinderDecoration(bundle: string): Promise<boolean> {
  const list = async (attribute: string) => {
    const result = await runCommand({
      executable: '/usr/bin/find', argv: ['-P', '.', '-xattrname', attribute, '-print'],
    }, { ...options, cwd: bundle, timeoutMs: 10_000 })
    return result.outputBytes === Buffer.byteLength(result.stdout) && !result.stderr ? result.stdout : null
  }
  const info = await list('com.apple.FinderInfo')
  if (info !== '.\n' && info !== '.\n./Icon\r\n') return false
  const forks = await list('com.apple.ResourceFork')
  return forks === '' || forks === './Icon\r\n'
}

export async function verifyMacUpdateSignature(bundle: string, requirement: string): Promise<void> {
  // The Finder-compatible check must not admit other unsealed files.
  // Dirent checks reject links without following them.
  const entries = await readDirectoryEntries(bundle, 2, 'Mac 应用顶层')
  const contents = entries.find(entry => entry.name === 'Contents')
  const icon = entries.find(entry => entry.name === 'Icon\r')
  if (!contents?.isDirectory() || (entries.length === 2 && !icon?.isFile())) {
    throw new Error('Mac 应用顶层目录结构异常')
  }

  const verify = (strict: string) => runCommand({
    executable: '/usr/bin/codesign', argv: ['--verify', strict, '--all-architectures', `-R=${requirement}`, bundle],
  }, { ...options, timeoutMs: darwinDeepVerificationTimeoutMs })
  try {
    await verify('--strict')
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EXIT_NON_ZERO'
      || !await hasOnlyFinderDecoration(bundle)) throw error
    await verify('--strict=symlinks')
  }
}

// codesign's printed Authority and TeamIdentifier are not a trust decision.
// Pin the extracted leaf in the verification itself. A missing, ad-hoc, foreign
// self-signed or damaged signature must never fall through to the free feed.
export async function inspectMacUpdateChannel(executable: string): Promise<MacUpdateChannel | null> {
  const bundle = path.posix.dirname(path.posix.dirname(path.posix.dirname(executable)))
  if (!path.posix.isAbsolute(executable) || !bundle.endsWith('.app')
    || path.posix.dirname(executable) !== `${bundle}/Contents/MacOS`) return null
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
      await verifyMacUpdateSignature(bundle, requirement)
      return channel
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  } catch {
    return null
  }
}
