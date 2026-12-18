import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  createProgramFilesAclCache,
  deriveWindowsSystemRoot,
  inspectProgramFilesAclAsync,
  isTrustedWindowsMachinePath,
  pathWithinWindowsRoot,
  primeTrustedWindowsMachinePath,
  programFilesAclCacheTtlMs,
  resolveWindowsKnownFolders,
  resolveWindowsMachinePaths,
  validateWindowsMachineAclSnapshot,
} from './windows-machine-paths'

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}))

const sharedObjects = [
  'D:\\Windows\\SYSTEM32\\ntdll.dll',
  'D:\\Windows\\System32\\KERNEL32.DLL',
]

describe('Windows machine paths', () => {
  it('uses complete trusted registry roots without starting PowerShell', () => {
    const folders = resolveWindowsKnownFolders('D:\\Windows', {
      readRegistryValue: (_systemRoot, _key, name) => ({
        ProgramFilesDir: 'D:\\Program Files',
        'ProgramFilesDir (x86)': 'D:\\Program Files (x86)',
        'Common AppData': 'D:\\ProgramData',
      })[name] ?? null,
      resolveWithPowerShell: () => {
        throw new Error('PowerShell known-folder lookup must not run')
      },
    })

    expect(folders).toEqual({
      programFiles: 'D:\\Program Files',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    })
  })

  it('falls back when trusted registry folders are not absolute expanded paths', () => {
    let powerShellCalls = 0
    const folders = resolveWindowsKnownFolders('D:\\Windows', {
      readRegistryValue: (_systemRoot, _key, name) => ({
        ProgramFilesDir: '%SystemDrive%\\Program Files',
        'ProgramFilesDir (x86)': '%SystemDrive%\\Program Files (x86)',
        'Common AppData': '%SystemDrive%\\ProgramData',
      })[name] ?? null,
      resolveWithPowerShell: () => {
        powerShellCalls += 1
        return {
          programFiles: 'D:\\Program Files',
          programFilesX86: 'D:\\Program Files (x86)',
          programData: 'D:\\ProgramData',
        }
      },
    })

    expect(powerShellCalls).toBe(1)
    expect(folders).toEqual({
      programFiles: 'D:\\Program Files',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    })
  })

  it('preserves valid registry folders while filling missing values with PowerShell', () => {
    const folders = resolveWindowsKnownFolders('D:\\Windows', {
      readRegistryValue: (_systemRoot, _key, name) => ({
        ProgramFilesDir: 'E:\\Protected Programs',
        'ProgramFilesDir (x86)': null,
        'Common AppData': null,
      })[name] ?? null,
      resolveWithPowerShell: () => ({
        programFiles: 'D:\\Program Files',
        programFilesX86: 'D:\\Program Files (x86)',
        programData: 'D:\\ProgramData',
      }),
    })

    expect(folders).toEqual({
      programFiles: 'E:\\Protected Programs',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    })
  })

  it('fills a missing x86 Program Files registry value before caching known folders', () => {
    let powerShellCalls = 0
    const folders = resolveWindowsKnownFolders('D:\\Windows', {
      readRegistryValue: (_systemRoot, _key, name) => ({
        ProgramFilesDir: 'D:\\Program Files',
        'ProgramFilesDir (x86)': null,
        'Common AppData': 'D:\\ProgramData',
      })[name] ?? null,
      resolveWithPowerShell: () => {
        powerShellCalls += 1
        return { programFilesX86: 'D:\\Program Files (x86)' }
      },
    })

    expect(powerShellCalls).toBe(1)
    expect(folders.programFilesX86).toBe('D:\\Program Files (x86)')
  })

  it('derives the real system root from loaded kernel modules', () => {
    expect(deriveWindowsSystemRoot({ platform: 'win32', sharedObjects })).toBe('D:\\Windows')
    expect(resolveWindowsMachinePaths({
      platform: 'win32',
      resolveSystemRoot: () => 'D:\\Windows',
      resolveKnownFolders: () => ({
        programFiles: 'D:\\Program Files',
        programFilesX86: 'D:\\Program Files (x86)',
        programData: 'D:\\ProgramData',
      }),
    })).toEqual({
      systemRoot: 'D:\\Windows',
      system32: 'D:\\Windows\\System32',
      programFiles: 'D:\\Program Files',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    })
  })

  it('fails closed when no loaded system module proves the system root', () => {
    expect(() => deriveWindowsSystemRoot({
      platform: 'win32',
      sharedObjects: ['C:\\Users\\tester\\kernel32.dll'],
    })).toThrow('真实系统目录')
  })

  it('allows only Windows-protected machine roots, never ProgramData by prefix alone', () => {
    const roots = resolveWindowsMachinePaths({
      platform: 'win32',
      resolveSystemRoot: () => 'D:\\Windows',
      resolveKnownFolders: () => ({
        programFiles: 'D:\\Program Files',
        programFilesX86: 'D:\\Program Files (x86)',
        programData: 'D:\\ProgramData',
      }),
    })
    const trustedAcl = {
      tokenSids: ['S-1-5-21-1-2-3-1001', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-544'],
      entries: [
        { ownerSid: 'S-1-5-32-544', reparsePoint: false, allowWriteSids: ['S-1-5-32-544'] },
        { ownerSid: 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', reparsePoint: false, allowWriteSids: ['S-1-5-18'] },
      ],
    }
    const trustOptions = {
      realpath: (candidate: string) => candidate,
      inspectProgramFilesAcl: () => trustedAcl,
    }
    expect(isTrustedWindowsMachinePath('D:\\Windows\\System32\\cmd.exe', roots, trustOptions)).toBe(true)
    expect(isTrustedWindowsMachinePath('D:\\Program Files\\nodejs\\node.exe', roots, trustOptions)).toBe(true)
    expect(isTrustedWindowsMachinePath('D:\\ProgramData\\XingMangAI\\Cli\\npm\\node.exe', roots)).toBe(false)
    expect(isTrustedWindowsMachinePath('D:\\ProgramData\\chocolatey\\bin\\node.exe', roots)).toBe(false)
    expect(isTrustedWindowsMachinePath('E:\\portable\\node.exe', roots)).toBe(false)
    expect(isTrustedWindowsMachinePath('D:\\Users\\tester\\tool.exe', roots)).toBe(false)
    expect(pathWithinWindowsRoot('D:\\Windows.old\\tool.exe', roots.systemRoot)).toBe(false)
  })

  it('rejects Program Files paths writable by the current user or a low-privilege group', () => {
    const base = {
      tokenSids: ['S-1-5-21-1-2-3-1001', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-544'],
      entries: [{ ownerSid: 'S-1-5-32-544', reparsePoint: false, allowWriteSids: ['S-1-5-32-544'] }],
    }
    expect(validateWindowsMachineAclSnapshot(base)).toBe(true)
    for (const sid of [
      'S-1-5-32-545',
      'S-1-5-32-546',
      'S-1-15-2-1',
      'S-1-15-2-2',
    ]) {
      expect(validateWindowsMachineAclSnapshot({
        ...base,
        entries: [{ ...base.entries[0], allowWriteSids: [sid] }],
      })).toBe(false)
    }
    expect(validateWindowsMachineAclSnapshot({
      ...base,
      entries: [{ ...base.entries[0], allowWriteSids: ['S-1-5-21-1-2-3-1001'] }],
    })).toBe(false)
    expect(validateWindowsMachineAclSnapshot({
      ...base,
      entries: [{ ...base.entries[0], allowWriteSids: ['S-1-5-21-999-888-777-1002'] }],
    })).toBe(false)
    expect(validateWindowsMachineAclSnapshot({
      ...base,
      entries: [{ ...base.entries[0], ownerSid: 'S-1-5-21-1-2-3-1001' }],
    })).toBe(false)
    expect(validateWindowsMachineAclSnapshot({
      ...base,
      entries: [{ ...base.entries[0], reparsePoint: true }],
    })).toBe(false)
    expect(validateWindowsMachineAclSnapshot({
      ...base,
      tokenSids: ['not-a-sid'],
    })).toBe(false)
  })

  it('fails closed when Program Files ACL inspection fails', () => {
    const roots = resolveWindowsMachinePaths({
      platform: 'win32',
      resolveSystemRoot: () => 'D:\\Windows',
      resolveKnownFolders: () => ({
        programFiles: 'D:\\Program Files',
        programFilesX86: 'D:\\Program Files (x86)',
        programData: 'D:\\ProgramData',
      }),
    })
    expect(isTrustedWindowsMachinePath('D:\\Program Files\\Vendor\\tool.exe', roots, {
      realpath: (candidate) => candidate,
      inspectProgramFilesAcl: () => { throw new Error('ACL unavailable') },
    })).toBe(false)
  })
})

describe('Program Files ACL cache', () => {
  it('reuses a verdict only inside the configured lifetime', () => {
    const cache = createProgramFilesAclCache(60_000)

    cache.write('D:\\Program Files\\Vendor', true, 1_000)

    expect(cache.read('D:\\Program Files\\Vendor', 1_000)).toBe(true)
    expect(cache.read('D:\\Program Files\\Vendor', 60_999)).toBe(true)
    // 过期后必须回到「不知道」，让调用方重新探测 ACL：ACL 可能在这之后被放宽，
    // 而放宽不会通知本进程。
    expect(cache.read('D:\\Program Files\\Vendor', 61_000)).toBeNull()
    expect(cache.read('D:\\Program Files\\Vendor', 61_001)).toBeNull()
  })

  it('remembers a rejection as well as a pass', () => {
    const cache = createProgramFilesAclCache(60_000)

    cache.write('D:\\Program Files\\Vendor', false, 0)

    expect(cache.read('D:\\Program Files\\Vendor', 10)).toBe(false)
  })

  it('evicts the least recently used verdict without renewing the trust lifetime', () => {
    const cache = createProgramFilesAclCache(60_000)
    for (let index = 0; index < 512; index++) cache.write(String(index), true, 0)
    expect(cache.read('0', 59_990)).toBe(true)
    cache.write('512', false, 59_991)
    expect(cache.read('1', 59_992)).toBeNull()
    expect(cache.read('0', 59_993)).toBe(true)
    expect(cache.read('512', 59_994)).toBe(false)
    expect(cache.read('0', 60_000)).toBeNull()
  })

  it('closes the probe output pipe when the ACL response is too large', async () => {
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, kill: vi.fn() })
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>)
    const roots = resolveWindowsMachinePaths({ platform: 'win32', sharedObjects, resolveKnownFolders: () => ({}) })
    const result = inspectProgramFilesAclAsync(roots.programFiles, roots.programFiles, roots)
    stdout.write(Buffer.alloc(512 * 1024 + 1))

    await expect(result).rejects.toThrow('output exceeded its bound')
    expect(child.kill).toHaveBeenCalledOnce()
    expect(stdout.destroyed).toBe(true)
  })

  it('returns nothing for a key that was never probed', () => {
    expect(createProgramFilesAclCache(60_000).read('D:\\Program Files\\Vendor', 0)).toBeNull()
  })

  it('expires an entry when the wall clock moves backwards', () => {
    const cache = createProgramFilesAclCache(60_000)

    cache.write('D:\\Program Files\\Vendor', true, 10_000)

    // 时钟回拨（NTP 校正或用户改日期）不能把条目的寿命延长到 TTL 之外。
    expect(cache.read('D:\\Program Files\\Vendor', 9_999)).toBeNull()
  })

  it('defaults to a bounded lifetime instead of caching forever', () => {
    expect(programFilesAclCacheTtlMs).toBe(5 * 60_000)
    const cache = createProgramFilesAclCache()

    cache.write('D:\\Program Files\\Vendor', true, 0)

    expect(cache.read('D:\\Program Files\\Vendor', programFilesAclCacheTtlMs - 1)).toBe(true)
    expect(cache.read('D:\\Program Files\\Vendor', programFilesAclCacheTtlMs)).toBeNull()
  })
})

describe('priming Program Files verdicts off the main thread', () => {
  const roots = resolveWindowsMachinePaths({
    platform: 'win32',
    resolveSystemRoot: () => 'D:\\Windows',
    resolveKnownFolders: () => ({
      programFiles: 'D:\\Program Files',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    }),
  })
  const trustedAcl = {
    tokenSids: ['S-1-5-21-1-2-3-1001', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-544'],
    entries: [{ ownerSid: 'S-1-5-32-544', reparsePoint: false, allowWriteSids: ['S-1-5-32-544'] }],
  }
  const identity = (candidate: string) => candidate
  function refusingSyncProbe(): never {
    throw new Error('the synchronous probe must not run once the verdict is primed')
  }

  it('leaves the verdict where the synchronous check reads it without starting its own probe', async () => {
    const aclCache = createProgramFilesAclCache()
    await primeTrustedWindowsMachinePath('D:\\Program Files\\nodejs\\node.exe', roots, {
      realpath: identity, aclCache, inspectProgramFilesAcl: async () => trustedAcl,
    })
    expect(isTrustedWindowsMachinePath('D:\\Program Files\\nodejs\\node.exe', roots, {
      realpath: identity, aclCache, inspectProgramFilesAcl: refusingSyncProbe,
    })).toBe(true)
  })

  it('caches a failed or untrusted probe as untrusted, exactly like the synchronous path', async () => {
    const aclCache = createProgramFilesAclCache()
    await primeTrustedWindowsMachinePath('D:\\Program Files\\Vendor\\a.exe', roots, {
      realpath: identity, aclCache, inspectProgramFilesAcl: async () => { throw new Error('ACL unavailable') },
    })
    await primeTrustedWindowsMachinePath('D:\\Program Files (x86)\\Vendor\\b.exe', roots, {
      realpath: identity, aclCache,
      inspectProgramFilesAcl: async () => ({ ...trustedAcl, entries: [{ ...trustedAcl.entries[0], allowWriteSids: ['S-1-5-32-545'] }] }),
    })
    for (const candidate of ['D:\\Program Files\\Vendor\\a.exe', 'D:\\Program Files (x86)\\Vendor\\b.exe']) {
      expect(isTrustedWindowsMachinePath(candidate, roots, {
        realpath: identity, aclCache, inspectProgramFilesAcl: refusingSyncProbe,
      })).toBe(false)
    }
  })

  it('probes nothing outside Program Files and shares one probe between concurrent callers', async () => {
    const aclCache = createProgramFilesAclCache()
    const probed: string[] = []
    const probe = async (candidate: string) => { probed.push(candidate); return trustedAcl }
    await Promise.all([
      primeTrustedWindowsMachinePath('D:\\Windows\\System32\\cmd.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe }),
      primeTrustedWindowsMachinePath('D:\\ProgramData\\tool.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe }),
      primeTrustedWindowsMachinePath('relative\\tool.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe }),
      primeTrustedWindowsMachinePath('D:\\Program Files\\Git\\cmd\\git.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe }),
      primeTrustedWindowsMachinePath('D:\\Program Files\\Git\\cmd\\git.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe }),
    ])
    expect(probed).toEqual(['D:\\Program Files\\Git\\cmd\\git.exe'])
    await primeTrustedWindowsMachinePath('D:\\Program Files\\Git\\cmd\\git.exe', roots, { realpath: identity, aclCache, inspectProgramFilesAcl: probe })
    expect(probed).toHaveLength(1)
  })
})
