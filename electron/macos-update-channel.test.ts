import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandSpec } from './command-runner'
import { inspectMacUpdateChannel, macUpdateSigningRequirement } from './macos-update-channel'

const mock = vi.hoisted(() => ({ run: vi.fn(), temporary: vi.fn() }))
vi.mock('./command-runner', () => ({ runCommand: mock.run }))
vi.mock('./trusted-temp', () => ({ createTrustedTemporaryDirectory: mock.temporary }))

const app = '/Applications/星芒 AI.app'
const executable = app + '/Contents/MacOS/星芒 AI'
const publicCertificate = Buffer.from('test certificate bytes')
const sha1 = createHash('sha1').update(publicCertificate).digest('hex').toUpperCase()
const load = createRequire(path.join(process.cwd(), 'package.json'))
const { publishedSigningCertificateSha256 } = load('./scripts/macos-published-signing-identity.cjs')

describe('Mac release signature identification', () => {
  afterEach(() => { vi.resetAllMocks() })

  it('recognizes only the published free leaf and pins the bundle and actual certificate', () => {
    const free = macUpdateSigningRequirement(sha1, publishedSigningCertificateSha256())
    expect(free).toEqual({
      channel: { kind: 'free' },
      requirement: `identifier "com.xingmang.ai.manager" and certificate leaf = H"${sha1}"`,
    })
  })

  it('never embeds extra text in the certificate requirement', () => {
    const published = publishedSigningCertificateSha256()
    fc.assert(fc.property(fc.string({ minLength: 1 }), (extra) => {
      expect(() => macUpdateSigningRequirement(sha1 + extra, published)).toThrow()
      expect(() => macUpdateSigningRequirement(sha1, extra + published)).toThrow()
    }))
  })

  it.each([true, false])('trusts Developer ID only on successful system verification (%s)', async (verified) => {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-test-update-identity-')))
    mock.temporary.mockResolvedValue(directory)
    mock.run.mockImplementation(async ({ argv }: CommandSpec) => {
      if (argv[0] === '--display') {
        fs.writeFileSync(argv[1].slice('--extract-certificates='.length) + '0', publicCertificate)
      } else if (!verified) throw new Error('untrusted certificate')
      return { exitCode: 0, stdout: '', stderr: 'Authority=Developer ID Application: not trusted' }
    })
    expect(await inspectMacUpdateChannel(executable)).toEqual(verified ? { kind: 'developer-id', certificateSha1: sha1 } : null)
    const [extract, verify] = mock.run.mock.calls
    expect(extract[0]).toMatchObject({ executable: '/usr/bin/codesign', argv: ['--display', expect.stringMatching(/^--extract-certificates=/), app] })
    expect(verify[0]).toMatchObject({
      executable: '/usr/bin/codesign', argv: ['--verify', '--strict', '--all-architectures', expect.stringContaining('anchor apple generic'), app],
    })
    for (const part of [`certificate leaf = H"${sha1}"`, 'identifier "com.xingmang.ai.manager"',
      'certificate 1[field.1.2.840.113635.100.6.2.6] exists', 'certificate leaf[field.1.2.840.113635.100.6.1.13] exists']) {
      expect(verify[0].argv[3]).toContain(part)
    }
    expect(fs.existsSync(directory)).toBe(false)
  })

  it('never treats a missing certificate or an unexpected executable path as the free release', async () => {
    for (const bad of ['bin', '/tmp/fake', '/tmp/Id.app/Contents/Other/tool']) {
      expect(await inspectMacUpdateChannel(bad)).toBeNull()
    }
    expect(mock.run).not.toHaveBeenCalled()
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-test-update-identity-')))
    mock.temporary.mockResolvedValue(directory)
    mock.run.mockResolvedValue({ exitCode: 0, stderr: 'TeamIdentifier=not set' })
    expect(await inspectMacUpdateChannel(executable)).toBeNull()
    expect(fs.existsSync(directory)).toBe(false)
  })
})
