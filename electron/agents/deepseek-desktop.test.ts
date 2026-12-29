import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { runCommand } from '../command-runner'
import { createDeepSeekDesktop } from './deepseek-desktop'

const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const explorer = 'C:\\Windows\\explorer.exe'
const signed = {
  tool: 'deepseekDesktop', path: 'D:\\应用 & Tools\\DeepSeek Harness.exe', version: '0.4.0-rc.2',
  signatureSubject: 'CN="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", O="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", C=CN',
  signatureStatus: 'Valid',
}

function fixture(overrides: Partial<Parameters<typeof createDeepSeekDesktop>[0]> = {}) {
  let records: object[] = [signed]
  let plist = { CFBundleIdentifier: 'com.deepseek.dsh', CFBundleExecutable: 'DeepSeek Harness', CFBundleShortVersionString: '0.4.0-rc.2' }
  const execute = vi.fn<typeof runCommand>(async spec => {
    const stdout = spec.executable === powershell ? JSON.stringify({ clients: records, errors: {} })
      : spec.executable === '/usr/bin/plutil' ? JSON.stringify(plist) : ''
    return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
  })
  const enqueue = vi.fn(async (run: () => Promise<void>) => run())
  const launch = vi.fn(async () => {})
  const verifyPath = vi.fn(async (candidate: string) => candidate)
  const service = createDeepSeekDesktop({
    platform: 'win32', architecture: 'x64', windowsProcessor: async () => 'x64', userHome: '/Users/test', getuid: () => 501,
    runCommand: execute, resolvePowerShellExecutable: () => powershell, resolveExplorerExecutable: () => explorer,
    resolveMachinePaths: () => ({
      systemRoot: 'C:\\Windows', system32: 'C:\\Windows\\System32', programFiles: 'C:\\Program Files',
      programFilesX86: 'C:\\Program Files (x86)', programData: 'C:\\ProgramData',
    }),
    env: { NODE_OPTIONS: 'untrusted' }, verifyPath, launchProcess: launch, enqueue,
    lstatPath: async () => ({ dev: 1, ino: 2, mtimeMs: 0, size: 140, isFile: () => true }),
    ...overrides,
  })
  return {
    service, execute, launch, enqueue, verifyPath,
    inventory(values: object[]) { records = values },
    updatePlist(values: Partial<typeof plist>) { plist = { ...plist, ...values } },
  }
}

describe('DeepSeek desktop', () => {
  it('reports only the signed version and delegates one absolute program path to Explorer', async () => {
    const f = fixture()
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: true, version: signed.version })
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ executable: powershell }), expect.objectContaining({ trustedOnly: true, windowsHide: true }))
    expect(f.launch).not.toHaveBeenCalled()
    await f.service.launch(() => true)
    expect(f.enqueue).toHaveBeenCalledOnce()
    expect(f.verifyPath).toHaveBeenCalledTimes(2)
    expect(f.verifyPath).toHaveBeenCalledWith(signed.path, 'file')
    expect(f.launch).toHaveBeenCalledWith(expect.objectContaining({ executable: explorer, argv: [signed.path], windowsHide: false }))
    expect(JSON.stringify(f.launch.mock.calls)).not.toContain('untrusted')
    f.inventory([])
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: false })
    await expect(f.service.launch(() => true)).rejects.toThrow('未找到')
    expect(f.launch).toHaveBeenCalledOnce()
  })

  it.each([
    { signatureStatus: 'NotSigned' }, { signatureSubject: 'CN="Another Company", C=CN' },
    { path: 'D:\\Tools\\Something Else.exe' }, { path: '\\\\server\\app\\DeepSeek Harness.exe' },
    { family: 'Unknown' }, { tool: 'workbuddy' },
  ])('refuses an unverified replacement between display and launch (%j)', async change => {
    const f = fixture()
    await f.service.inspect()
    f.inventory([{ ...signed, ...change }])
    await expect(f.service.launch(() => true)).rejects.toThrow()
    await expect(f.service.inspect()).rejects.toThrow()
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('never accepts a different company with a shared name prefix', async () => {
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z]{1,12}$/), async suffix => {
      const f = fixture()
      f.inventory([{ ...signed, signatureSubject: signed.signatureSubject.replace('Ltd.', 'Ltd. ' + suffix) }])
      await expect(f.service.launch(() => true)).rejects.toThrow('签名')
      expect(f.launch).not.toHaveBeenCalled()
    }))
  })

  it('checks the canonical path and current account immediately before opening', async () => {
    const f = fixture()
    f.verifyPath.mockResolvedValueOnce('C:\\Other\\DeepSeek Harness.exe')
    await expect(f.service.launch(() => true)).rejects.toThrow('安装信息')
    await expect(f.service.launch(vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toThrow('账号')
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('explains when Windows refused the handoff without forwarding the local path', async () => {
    const f = fixture({ launchProcess: async () => { throw new Error('spawn error ' + signed.path) } })
    await expect(f.service.launch(() => true)).rejects.toThrow(/^Windows 未能打开 DeepSeek 桌面版，请在开始菜单中确认它能否打开。$/)
  })


  it.each([
    { platform: 'linux', architecture: 'x64' }, { platform: 'darwin', architecture: 'x64' },
    { platform: 'win32', architecture: 'arm64' }, { platform: 'win32', architecture: 'x64', windowsProcessor: async () => 'arm64' as const },
  ] as const)('offers the CLI without a desktop scan on %j', async platform => {
    const f = fixture(platform)
    await expect(f.service.inspect()).resolves.toEqual({ supported: false })
    await expect(f.service.launch(() => true)).rejects.toThrow('命令行版')
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('distinguishes an unknown processor from an unsupported one', async () => {
    const f = fixture({ windowsProcessor: async () => null })
    await expect(f.service.inspect()).rejects.toThrow('处理器')
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each(['arm64', 'x64'] as const)('checks both the Apple team and bundle identifier before each launch on Apple Silicon (%s)', async architecture => {
    const f = fixture({ platform: 'darwin', architecture, macTranslated: architecture === 'x64' })
    const bundle = '/Applications/DeepSeek Harness.app'
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: true, version: signed.version })
    await f.service.launch(() => true)
    const specs = f.execute.mock.calls.map(([spec]) => spec)
    expect(specs.filter(s => s.executable === '/usr/sbin/spctl')).toHaveLength(2)
    expect(specs.filter(s => s.executable === '/usr/bin/codesign')).toHaveLength(2)
    for (const spec of specs.filter(s => s.executable === '/usr/bin/codesign')) {
      expect(spec.argv).toEqual(['--verify', '--strict', '--deep', expect.stringContaining('identifier "com.deepseek.dsh"'), bundle])
      expect(spec.argv[3]).toContain('certificate leaf[subject.OU] = "NAN929V4UM"')
    }
    expect(specs.at(-1)).toEqual({ executable: '/usr/bin/open', argv: ['-a', bundle] })
    expect(f.execute.mock.calls.every(([, options]) => options?.trustedOnly === false)).toBe(true)
    f.updatePlist({ CFBundleIdentifier: 'com.example.other' })
    await expect(f.service.launch(() => true)).rejects.toThrow()
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/open')).toHaveLength(1)
  })

  it('finds a signed application in the user Applications directory but never opens one if macOS refuses it', async () => {
    const f = fixture({ platform: 'darwin', architecture: 'arm64' })
    f.verifyPath.mockImplementation(async file => {
      if (file.startsWith('/Applications/')) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
      return file
    })
    await f.service.launch(() => true)
    expect(f.execute.mock.calls.at(-1)?.[0].argv).toEqual(['-a', '/Users/test/Applications/DeepSeek Harness.app'])
    const run = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === '/usr/bin/codesign') throw new Error('wrong team')
      return run(spec, options)
    })
    await expect(f.service.launch(() => true)).rejects.toThrow()
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/open')).toHaveLength(1)
  })
})
