import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { runCommand } from '../command-runner'
import { decodeWindowsPowerShellCommand } from '../windows-elevation'
import { installDeepSeekWindows, uninstallDeepSeekWindows, type DeepSeekWindowsOptions } from './deepseek-desktop-windows'

const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const installer = 'C:\\临时文件 & O\'Brien\\setup.exe'
const folder = 'D:\\程序 & Tools\\DeepSeek Harness'
const executable = folder + '\\DeepSeek Harness.exe'
const uninstaller = folder + '\\Uninstall DeepSeek Harness.exe'
const subject = 'CN="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", O="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", C=CN'

function nsisHeader(uninstall: boolean) {
  const bytes = Buffer.alloc(1024)
  bytes.write('MZ')
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.write('PE', 0x80)
  bytes.writeUInt16LE(0x014c, 0x84)
  bytes.writeUInt32LE(uninstall ? 1 : 0, 512)
  bytes.writeUInt32LE(0xdeadbeef, 516)
  bytes.write('NullsoftInst', 520)
  bytes.writeUInt32LE(64, 532)
  bytes.writeUInt32LE(512, 536)
  return { bytes, size: bytes.length, complete: true }
}

function fixture() {
  const controller = new AbortController()
  const events: string[] = []
  const signature = { status: 'Valid', subject, product: 'DeepSeek Harness', version: '0.4.0-rc.2', samePath: true, registration: true }
  const scripts: string[] = []
  const execute = vi.fn<typeof runCommand>(async spec => {
    let stdout = ''
    if (spec.executable === powershell) {
      const script = decodeWindowsPowerShellCommand(spec.argv.at(-1)!)
      scripts.push(script)
      if (script.includes('Get-AuthenticodeSignature')) {
        events.push('verify')
        stdout = JSON.stringify(signature)
      } else {
        events.push('wait')
        stdout = 'removed'
      }
    } else {
      events.push('run')
    }
    return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
  })
  const beforeChange = vi.fn(async () => { events.push('seal') })
  const checkFile = vi.fn(() => true)
  const createFileCheck = vi.fn((_file: string) => checkFile)
  const readPrefix = vi.fn(async (file: string) => nsisHeader(file === uninstaller))
  const options: DeepSeekWindowsOptions = {
    windowsExecutionMode: 'same-user', version: signature.version, assertCurrent: vi.fn(), beforeChange, signal: controller.signal,
    runCommand: execute, createFileCheck, readPrefix, resolvePowerShellExecutable: () => powershell,
    resolveMachinePaths: () => ({
      systemRoot: 'C:\\Windows', system32: 'C:\\Windows\\System32', programFiles: 'C:\\Program Files',
      programFilesX86: 'C:\\Program Files (x86)', programData: 'C:\\ProgramData',
    }),
    env: { NODE_OPTIONS: '--inspect', DEEPSEEK_API_KEY: 'do-not-pass', DSH_HOME: 'D:\\用户数据', APPDATA: 'C:\\用户\\Roaming' },
  }
  return { controller, signature, execute, scripts, beforeChange, events, checkFile, createFileCheck, readPrefix, options }
}

describe('DeepSeek desktop on Windows', () => {
  it('checks the exact signed product before sealing and installing silently for this user', async () => {
    const f = fixture()
    await installDeepSeekWindows(installer, f.options)
    expect(f.events).toEqual(['verify', 'seal', 'run'])
    expect(f.createFileCheck).toHaveBeenCalledWith(installer, expect.any(String))
    expect(f.checkFile.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(f.scripts[0]).toContain('Get-AuthenticodeSignature -LiteralPath')
    expect(f.scripts[0]).toContain('VersionInfo.ProductName')
    expect(f.scripts[0]).toContain('VersionInfo.FileVersion')
    expect(f.scripts[0]).toContain('$ProgressPreference')
    expect(f.scripts[0].indexOf('$ExecutionContext.SessionState.LanguageMode')).toBeLessThan(f.scripts[0].indexOf('$ErrorActionPreference'))
    expect(f.scripts[0].indexOf('Microsoft.PowerShell.Utility')).toBeLessThan(f.scripts[0].indexOf('Microsoft.PowerShell.Security'))
    expect(f.scripts[0]).toContain('1bf39983-50d0-5fe0-9ef4-cece76f67c5e')
    expect(f.scripts[0]).not.toContain(installer)
    expect(f.execute.mock.calls[0][1]).toMatchObject({ trustedOnly: true, windowsHide: true, signal: f.controller.signal })
    expect(f.execute.mock.calls[0][1]?.env?.XINGMANG_DEEPSEEK_TARGET).toBe(installer)
    const [command, options] = f.execute.mock.calls[1]
    expect(command).toEqual({ executable: installer, argv: ['/S', '/currentuser'] })
    expect(options?.signal).toBeUndefined()
    expect(options?.windowsHide).toBe(true)
    expect(options?.cwd).toBe('C:\\Windows\\System32')
    expect(options?.timeoutMs).toBeGreaterThan(0)
    expect(JSON.stringify(f.execute.mock.calls)).not.toMatch(/--inspect|do-not-pass/)
  })

  it('runs only the verified sibling uninstaller and waits for both files and registration to disappear', async () => {
    const f = fixture()
    await uninstallDeepSeekWindows(executable, f.options)
    expect(f.events).toEqual(['verify', 'seal', 'run', 'wait'])
    expect(f.createFileCheck).toHaveBeenCalledWith(uninstaller, expect.any(String))
    expect(f.createFileCheck).toHaveBeenCalledWith(executable, expect.any(String))
    expect(f.scripts[0]).toContain('InstallLocation')
    expect(f.scripts.join(' ')).not.toMatch(/UninstallString|Remove-Item|Start-Process|Invoke-Expression/)
    expect(f.execute.mock.calls[0][1]?.env?.XINGMANG_DEEPSEEK_TARGET).toBe(uninstaller)
    const [command, options] = f.execute.mock.calls[1]
    expect(command).toEqual({ executable: uninstaller, argv: ['/S', '/currentuser', '/KEEP_APP_DATA'] })
    expect(options?.env?.DSH_HOME).toBe('D:\\用户数据')
    expect(options?.cwd).toBe('C:\\Windows\\System32')
    expect(options?.signal).toBeUndefined()
    expect(f.scripts[1]).toContain('Start-Sleep')
    expect(f.scripts[1]).toContain('Test-Path -LiteralPath')
    expect(f.scripts[1]).toContain('CurrentVersion\\Uninstall')
    expect(f.execute.mock.calls[2][1]).toMatchObject({ trustedOnly: true, windowsHide: true })
    expect(f.execute.mock.calls[2][1]?.signal).toBeUndefined()
  })

  it.each([
    { status: 'UnknownError' }, { status: 'NotSigned' }, { subject: 'CN="Third party"' },
    { product: 'DeepSeek Harness Preview' }, { samePath: false }, { registration: false },
  ])('refuses unverifiable setup and uninstall programs before sealing (%j)', async change => {
    for (const uninstall of [false, true]) {
      const f = fixture()
      Object.assign(f.signature, change)
      await expect(uninstall ? uninstallDeepSeekWindows(executable, f.options) : installDeepSeekWindows(installer, f.options)).rejects.toThrow()
      expect(f.events).toEqual(['verify'])
    }
  })

  it('rejects a validly signed but different release, including a changed prerelease suffix', async () => {
    const f = fixture()
    f.signature.version = '0.4.0-rc.1'
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow('版本')
    expect(f.events).toEqual(['verify'])
  })

  it('never accepts an extended publisher name', async () => {
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z]{1,10}$/), async suffix => {
      const f = fixture()
      f.signature.subject = subject.replace('Ltd.', 'Ltd. ' + suffix)
      await expect(uninstallDeepSeekWindows(executable, f.options)).rejects.toThrow('签名')
      expect(f.beforeChange).not.toHaveBeenCalled()
    }))
  })

  it.each([installer, executable])('rejects elevated sessions before reading a user writable file (%s)', async file => {
    const f = fixture()
    f.options.windowsExecutionMode = 'trusted-only'
    await expect((file === installer ? installDeepSeekWindows : uninstallDeepSeekWindows)(file, f.options)).rejects.toThrow('普通方式')
    expect(f.createFileCheck).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each([
    'DeepSeek Harness.exe', 'C:\\DeepSeek Harness.exe', 'D:\\Other\\..\\DeepSeek Harness.exe',
    'C:\\App\\DeepSeek Harness.exe:stream.exe', 'C:\\App.\\DeepSeek Harness.exe',
    '\\\\server\\share\\DeepSeek Harness.exe', 'C:\\App\\Another.exe', 'C:\\App\\DeepSeek Harness.cmd',
  ])('never derives a removal target from an unsafe program path (%s)', async file => {
    const f = fixture()
    await expect(uninstallDeepSeekWindows(file, f.options)).rejects.toThrow()
    expect(f.createFileCheck).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each(['setup.exe', 'C:\\Temp\\..\\setup.exe', 'C:\\Temp\\setup.cmd', '\\\\server\\share\\setup.exe'])('never starts a non-local or ambiguous setup path (%s)', async file => {
    const f = fixture()
    await expect(installDeepSeekWindows(file, f.options)).rejects.toThrow()
    expect(f.createFileCheck).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it('distinguishes identically signed installers, uninstallers and ordinary application binaries', async () => {
    const f = fixture()
    f.readPrefix.mockResolvedValueOnce(nsisHeader(true)).mockResolvedValueOnce(nsisHeader(false))
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow()
    await expect(uninstallDeepSeekWindows(executable, f.options)).rejects.toThrow()
    const app = nsisHeader(false)
    app.bytes.fill(0, 512)
    f.readPrefix.mockResolvedValueOnce(app)
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow()
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.beforeChange).not.toHaveBeenCalled()
  })

  it('blocks a reparse point or hard link without handing any path to PowerShell', async () => {
    const f = fixture()
    f.checkFile.mockImplementation(() => { throw new Error('unsafe file ' + uninstaller) })
    await expect(uninstallDeepSeekWindows(executable, f.options)).rejects.toThrow(/^DeepSeek 桌面端的程序不存在或已变化/)
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.beforeChange).not.toHaveBeenCalled()
  })

  it('rejects a replacement while the current account and installation are being rechecked', async () => {
    const f = fixture()
    f.beforeChange.mockImplementation(async () => { f.checkFile.mockReturnValue(false) })
    await expect(uninstallDeepSeekWindows(executable, f.options)).rejects.toThrow()
    expect(f.events).toEqual(['verify'])
  })

  it('does not execute after cancellation or an account switch during the last check', async () => {
    const f = fixture()
    f.beforeChange.mockImplementation(async () => { f.controller.abort(new Error('已取消')) })
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow('已取消')
    expect(f.events).toEqual(['verify'])
    const g = fixture()
    let current = true
    g.options.assertCurrent = () => { if (!current) throw new Error('账号已切换') }
    g.beforeChange.mockImplementation(async () => { current = false })
    await expect(uninstallDeepSeekWindows(executable, g.options)).rejects.toThrow('账号已切换')
    expect(g.events).toEqual(['verify'])
  })

  it('propagates a cancellation during the signature probe and never seals', async () => {
    const f = fixture()
    f.execute.mockImplementation(async () => {
      f.controller.abort(new Error('已取消'))
      throw new Error('stopped')
    })
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow('已取消')
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.beforeChange).not.toHaveBeenCalled()
  })

  it('does not report successful removal if the temporary NSIS process never finishes', async () => {
    const f = fixture()
    const run = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      const result = await run(spec, options)
      if (result.stdout === 'removed') return { ...result, stdout: 'pending' }
      return result
    })
    await expect(uninstallDeepSeekWindows(executable, f.options)).rejects.toThrow('卸载')
    expect(f.events).toEqual(['verify', 'seal', 'run', 'wait'])
  })

  it('does not leak a local path on a command failure or retry the installation', async () => {
    const f = fixture()
    const run = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === installer) throw new Error('spawn ' + installer)
      return run(spec, options)
    })
    await expect(installDeepSeekWindows(installer, f.options)).rejects.toThrow(/^DeepSeek 桌面端安装未完成/)
    expect(f.execute).toHaveBeenCalledTimes(2)
  })
})
