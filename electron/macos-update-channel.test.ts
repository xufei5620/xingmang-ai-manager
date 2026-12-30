import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandSpec } from './command-runner'
import { inspectMacUpdateChannel, macUpdateSigningRequirement, verifyMacUpdateSignature } from './macos-update-channel'

const mock = vi.hoisted(() => ({ run: vi.fn(), temporary: vi.fn(), entries: vi.fn() }))
vi.mock('./bounded-directory', () => ({ readDirectoryEntries: mock.entries }))
vi.mock('./command-runner', () => ({ runCommand: mock.run }))
vi.mock('./trusted-temp', () => ({ createTrustedTemporaryDirectory: mock.temporary }))

const app = '/Applications/星芒 AI.app'
const executable = app + '/Contents/MacOS/星芒 AI'
const publicCertificate = Buffer.from('test certificate bytes')
const sha1 = createHash('sha1').update(publicCertificate).digest('hex').toUpperCase()
const load = createRequire(path.join(process.cwd(), 'package.json'))
const { publishedSigningCertificateSha256 } = load('./scripts/macos-published-signing-identity.cjs')
const contents = { name: 'Contents', isDirectory: () => true }
const icon = { name: 'Icon\r', isFile: () => true }

describe('Mac release signature identification', () => {
  beforeEach(() => { mock.entries.mockResolvedValue([contents]) })
  afterEach(() => { vi.resetAllMocks() })

  it('recognizes only the published free leaf and pins the bundle and actual certificate', () => {
    const free = macUpdateSigningRequirement(sha1, publishedSigningCertificateSha256())
    expect(free).toEqual({
      channel: { kind: 'free' },
      requirement: `identifier "com.xingmang.ai.manager" and certificate leaf = H"${sha1}"`,
    })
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

  it.each([
    ['a Finder label', '.\n', '', true],
    ['a custom Finder icon', '.\n./Icon\r\n', './Icon\r\n', true],
    ['an attribute on the binary', '.\n./Contents/MacOS/tool\n', '', false],
    ['a resource fork in the bundle', '.\n', './Contents/Resources/data\n', false],
    ['a resource fork on the app', '.\n', '.\n', false],
    ['no Finder metadata', '', '', false],
    ['an incomplete scan', '.', '', false],
  ] as const)('limits signature compatibility to Finder decoration: %s', async (_, info, forks, allowed) => {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-test-update-identity-')))
    mock.temporary.mockResolvedValue(directory)
    if (forks === './Icon\r\n') mock.entries.mockResolvedValue([icon, contents])
    mock.run.mockImplementation(async ({ executable: tool, argv }: CommandSpec) => {
      if (argv[0] === '--display') fs.writeFileSync(argv[1].slice('--extract-certificates='.length) + '0', publicCertificate)
      if (argv.includes('--strict')) throw Object.assign(new Error('verification failed'), { code: 'EXIT_NON_ZERO', exitCode: 1 })
      if (tool === '/usr/bin/find') {
        const stdout = argv.includes('com.apple.FinderInfo') ? info : forks
        return { stdout, stderr: '', outputBytes: Buffer.byteLength(stdout) }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    })
    const result = await inspectMacUpdateChannel(executable)
    expect(result).toEqual(allowed ? { kind: 'developer-id', certificateSha1: sha1 } : null)
    const checks = mock.run.mock.calls.filter(([spec]) => spec.argv[0] === '--verify')
    expect(checks).toHaveLength(allowed ? 2 : 1)
    if (allowed) {
      const [strict, finder] = checks
      expect(finder[0]).toEqual({ executable: '/usr/bin/codesign',
        argv: ['--verify', '--strict=symlinks', '--all-architectures', strict[0].argv[3], app] })
      for (const [spec, options] of mock.run.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/find')) {
        expect(options.cwd).toBe(app)
        expect(spec.argv).toEqual(['-P', '.', '-xattrname', expect.any(String), '-print'])
      }
    }
    expect(fs.existsSync(directory)).toBe(false)
  })

  it('rejects unexpected top-level entries even when the signature verifier accepts the bundle', async () => {
    mock.run.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    for (const entries of [[], [icon], [{ ...contents, isDirectory: () => false }], [contents, { ...icon, isFile: () => false }]]) {
      mock.entries.mockResolvedValue(entries)
      await expect(verifyMacUpdateSignature(app, 'test')).rejects.toThrow()
    }
    await fc.assert(fc.asyncProperty(fc.string().filter(name => name !== 'Contents' && name !== 'Icon\r'), async name => {
      mock.entries.mockResolvedValue([contents, { ...icon, name }])
      await expect(verifyMacUpdateSignature(app, 'test')).rejects.toThrow()
    }))
  })

  it('rejects an extra file alongside Contents before accepting a Finder label', async () => {
    const { readDirectoryEntries } = await vi.importActual<typeof import('./bounded-directory')>('./bounded-directory')
    mock.entries.mockImplementation(readDirectoryEntries)
    const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-test-bundle-'))
    mock.run.mockImplementation(async ({ executable: tool, argv }: CommandSpec) => {
      if (argv.includes('--strict')) throw Object.assign(new Error('strict'), { code: 'EXIT_NON_ZERO' })
      const stdout = tool === '/usr/bin/find' && argv.includes('com.apple.FinderInfo') ? '.\n' : ''
      return { stdout, stderr: '', outputBytes: stdout.length }
    })
    try {
      fs.mkdirSync(path.join(bundle, 'Contents'))
      await verifyMacUpdateSignature(bundle, 'test')
      fs.writeFileSync(path.join(bundle, 'extra'), 'extra')
      await expect(verifyMacUpdateSignature(bundle, 'test')).rejects.toThrow()
    } finally {
      fs.rmSync(bundle, { recursive: true, force: true })
    }
  })

  it.each(['timeout', 'unreadable', 'sanitized output', 'invalid signature'])('fails closed with Finder metadata and %s', async failure => {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-test-update-identity-')))
    mock.temporary.mockResolvedValue(directory)
    mock.run.mockImplementation(async ({ executable: tool, argv }: CommandSpec) => {
      if (argv[0] === '--display') fs.writeFileSync(argv[1].slice('--extract-certificates='.length) + '0', publicCertificate)
      if (argv.includes('--strict')) {
        throw Object.assign(new Error('strict'), { code: failure === 'timeout' ? 'TIMEOUT' : 'EXIT_NON_ZERO' })
      }
      if (tool === '/usr/bin/find') {
        if (failure === 'unreadable') throw new Error('cannot read metadata')
        const stdout = argv.includes('com.apple.FinderInfo') ? '.\n' : ''
        return { stdout, outputBytes: failure === 'sanitized output' ? 20 : stdout.length, stderr: '' }
      }
      if (argv.includes('--strict=symlinks') && failure === 'invalid signature') throw new Error('damaged')
      return { exitCode: 0, stdout: '', stderr: '' }
    })
    expect(await inspectMacUpdateChannel(executable)).toBeNull()
    const retried = mock.run.mock.calls.some(([spec]) => spec.argv.includes('--strict=symlinks'))
    expect(retried).toBe(failure === 'invalid signature')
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
