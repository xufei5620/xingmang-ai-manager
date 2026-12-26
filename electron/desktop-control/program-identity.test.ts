import { describe, expect, it } from 'vitest'
import { buildProgramIdentity, matchProgramGrant, normalizeWindowsProgramPath, type ProgramFacts } from './program-identity'

const signed: ProgramFacts = { platform: 'win32', executablePath: 'D:\\Inventory\\inventory.exe', bundleId: null, signer: 'CN=Sample', digest: null }
const digest = 'a'.repeat(64)

function identify(change: Partial<ProgramFacts> = {}) {
  const identity = buildProgramIdentity({ ...signed, ...change })
  if (!identity) throw new Error('expected an identity')
  return identity
}

describe('normalizeWindowsProgramPath', () => {
  it('treats spellings of one local file the same', () => {
    for (const path of ['D:\\Inventory\\App.exe', 'd:/inventory/app.EXE', '\\\\?\\D:\\Inventory\\App.exe']) {
      expect(normalizeWindowsProgramPath(path), path).toBe('d:\\inventory\\app.exe')
    }
  })

  it('refuses shares, devices, relative paths and ambiguous spellings', () => {
    for (const path of ['\\\\server\\share\\app.exe', '\\\\?\\UNC\\server\\share\\app.exe', '\\\\.\\C:\\app.exe', 'app.exe', 'D:app.exe', 'D:\\a\\..\\b.exe', 'D:\\a\\b.exe.', 'D:\\a \\b.exe', 'D:\\a.exe:hidden', 'D:\\a\\\\b.exe', '']) {
      expect(normalizeWindowsProgramPath(path), path).toBeNull()
    }
  })
})

describe('buildProgramIdentity', () => {
  it('does not expose where the program is', () => {
    expect(identify().id).toMatch(/^app-[a-f0-9]{32}$/)
  })

  it('separates programs by place and by signer', () => {
    const ids = [identify(), identify({ executablePath: 'E:\\Inventory\\inventory.exe' }), identify({ signer: 'CN=Someone Else' }), identify({ signer: null, digest })].map(({ id }) => id)
    expect(new Set(ids).size).toBe(4)
  })

  it('keeps a signed store or self-updating app the same across updates', () => {
    expect(identify({ executablePath: 'C:\\Program Files\\WindowsApps\\Vendor.Notes_1.2.3.0_x64__abc123\\Notes.exe' }).id)
      .toBe(identify({ executablePath: 'C:\\Program Files\\WindowsApps\\Vendor.Notes_2.0.0.0_x64__abc123\\Notes.exe' }).id)
    expect(identify({ executablePath: 'D:\\Chat\\app-1.0.9\\chat.exe' }).id).toBe(identify({ executablePath: 'D:\\Chat\\app-1.1.0\\chat.exe' }).id)
  })

  it('ties an unsigned program to its exact file', () => {
    const before = identify({ signer: null, digest, executablePath: 'D:\\Chat\\app-1.0.9\\chat.exe' })
    expect(before.id).not.toBe(identify({ signer: null, digest: 'b'.repeat(64), executablePath: 'D:\\Chat\\app-1.0.9\\chat.exe' }).id)
    expect(before.program).toContain('app-1.0.9')
    expect(buildProgramIdentity({ ...signed, signer: null })).toBeNull()
    expect(buildProgramIdentity({ ...signed, signer: '  ', digest: 'nope' })).toBeNull()
  })

  it('needs both the bundle id and the signature on a Mac', () => {
    const mac: ProgramFacts = { platform: 'darwin', executablePath: '/Applications/Stock.app', bundleId: 'com.sample.Stock', signer: 'TEAM123', digest: null }
    expect(buildProgramIdentity(mac)?.program).toBe('com.sample.stock')
    expect(buildProgramIdentity({ ...mac, signer: 'OTHER' })?.id).not.toBe(buildProgramIdentity(mac)?.id)
    expect(buildProgramIdentity({ ...mac, bundleId: null })).toBeNull()
    expect(buildProgramIdentity({ ...mac, signer: null })).toBeNull()
  })
})

describe('matchProgramGrant', () => {
  it('asks again when the program was replaced, even if it was always allowed', () => {
    const grants = [{ identity: identify(), always: true }, { identity: identify({ executablePath: 'D:\\Other\\other.exe' }), always: false }]
    expect(matchProgramGrant(grants, identify())).toBe('always')
    expect(matchProgramGrant(grants, identify({ executablePath: 'D:\\Other\\other.exe' }))).toBe('ask')
    expect(matchProgramGrant(grants, identify({ signer: 'CN=Someone Else' }))).toBe('changed')
    expect(matchProgramGrant(grants, identify({ signer: null, digest }))).toBe('changed')
    expect(matchProgramGrant(grants, identify({ executablePath: 'D:\\New\\new.exe' }))).toBe('none')
  })
})
