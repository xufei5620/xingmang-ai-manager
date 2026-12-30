import { describe, expect, it, vi } from 'vitest'
import { isInstallCancelledError } from './install-cancellation'
import {
  addCodexDesktopPackage,
  addWindowsDesktopAppxPackage,
  buildCodexAppxElevationScript,
  buildCodexAppxUacBrokerScript,
  claudeAppxProduct,
  codexDesktopElevationFailureMessage,
  requiresCodexAppxElevation,
} from './codex-desktop-appx'
import { scanPowerShell, unbalancedBracket, type PowerShellScan } from './powershell-script-scan.test-support'
import type { WindowsElevationCapability } from './windows-elevation'

const packagePath = 'C:\\Temp\\Codex Desktop.msix'
const injectedPackagePath = "D:\\下载缓存\\O'Brien; $(Write-Output XINGMANG_TEST_INJECTION) & Codex.msix"
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const sha256Base64 = Buffer.alloc(32, 1).toString('base64')
const elevationRequired = () => Object.assign(new Error('Appx deployment failed'), { stderr: 'Deployment failed with HRESULT: 0x80073D28' })

function fixture() {
  const run = vi.fn<(executable: string, argv: string[]) => Promise<void>>().mockResolvedValue(undefined)
  const resolvePowerShell = vi.fn(() => powershell)
  const onElevationRequired = vi.fn()
  // 提权探测在单测里一律注入：真跑它会在 Windows 分片上多起一次 PowerShell。
  const inspectElevationCapability = vi.fn(async (): Promise<WindowsElevationCapability> => 'unknown')
  const install = (file = packagePath, hash = sha256Base64) => addCodexDesktopPackage(file, { sha256Base64: hash, onElevationRequired }, { run, resolvePowerShell, inspectElevationCapability })
  return { run, resolvePowerShell, onElevationRequired, inspectElevationCapability, install }
}

function decodeScript(argv: string[]): string {
  const encodedIndex = argv.indexOf('-EncodedCommand')
  expect(encodedIndex).toBeGreaterThanOrEqual(0)
  const encoded = argv[encodedIndex + 1]
  expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
  const script = Buffer.from(encoded, 'base64').toString('utf16le')
  expect(Buffer.from(script, 'utf16le').toString('base64')).toBe(encoded)
  return script
}

function expectInjectionHeldAsData(script: string): PowerShellScan {
  const scan = scanPowerShell(script)
  expect(scan.unterminated).toBe(false)
  expect(unbalancedBracket(scan.code)).toBeNull()
  expect(scan.code).not.toContain('XINGMANG_TEST_INJECTION')
  expect(scan.code).not.toContain('Write-Output')
  for (const body of scan.expandable) expect(body).not.toContain('XINGMANG_TEST_INJECTION')
  return scan
}

describe('Codex Desktop Appx elevation eligibility', () => {
  it.each([
    { stderr: 'Deployment failed with HRESULT: 0x80073D28, requires administrator approval.' },
    { stderr: Buffer.from('部署失败，错误代码 0x80073D28。需要管理员权限。', 'utf8') },
    { message: 'Fehler bei der Bereitstellung (0x80073d28).' },
    new Error('安装错误：[0X80073D28]'),
    { stderr: 'Unrelated detail', message: 'HRESULT 0x80073D28' },
  ])('recognizes the exact documented HRESULT independently of language (%#)', (error) => {
    expect(requiresCodexAppxElevation(error)).toBe(true)
  })

  it.each([
    null, undefined, '0x80073D28', {}, { code: '0x80073D28' }, { stdout: '0x80073D28' },
    { stderr: 'Access denied' }, { message: '需要管理员权限' }, { stderr: '0x80073CF9' },
    { stderr: '0x80073D280' }, { stderr: '10x80073D28' }, { message: '0x80073D28suffix' },
    { stderr: '80073D28' }, { stderr: 2147958056 },
  ])('does not infer elevation from unrelated or partial diagnostics (%#)', (error) => {
    expect(requiresCodexAppxElevation(error)).toBe(false)
  })
})

describe('Codex Desktop Appx installation flow', () => {
  it('retains the specific deployment number and reason without the command or its output', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce(Object.assign(new Error('Command failed: PowerShell.exe private-command'), {
      code: 1,
      stderr: Buffer.from('HRESULT: 0x80073CF6, inner error 0x80073d02: C:\\private-folder\\app.msix private-message'),
    }))
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toMatchObject({ exitCode: 0x80073d02, reason: 'busy' })
    expect(String(failure)).toContain('0x80073D02')
    expect(String(failure) + JSON.stringify(failure)).not.toMatch(/private-|PowerShell|\.msix/)
    expect(f.run).toHaveBeenCalledOnce()
  })

  it('keeps the elevated deployment HRESULT when the broker returns a signed exit code', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired())
      .mockRejectedValueOnce({ code: 0x80073cf4 | 0, stderr: 'private-message' })
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toMatchObject({ exitCode: 0x80073cf4, reason: 'disk-full' })
    expect(String(failure)).toContain('0x80073CF4')
    expect(String(failure)).toContain('磁盘空间不足')
    expect(String(failure)).not.toContain('private-message')
    expect(f.run).toHaveBeenCalledTimes(2)
  })

  it.each([0x80073cf8, 0x800704c7, 1223])('does not turn Windows cancellation %s into an install failure', async (code) => {
    const f = fixture()
    f.run.mockRejectedValueOnce({ code })
    const failure = await f.install().catch((error: unknown) => error)
    expect(isInstallCancelledError(failure)).toBe(true)
    expect(failure).toMatchObject({ reason: 'cancelled', exitCode: code })
    expect(String(failure)).toContain('安装已取消')
    expect(f.run).toHaveBeenCalledOnce()
  })

  it('installs normally without notifying or launching a UAC broker', async () => {
    const f = fixture()
    await f.install()
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.run.mock.calls[0][0]).toBe(powershell)
    expect(f.onElevationRequired).not.toHaveBeenCalled()
    const argv = f.run.mock.calls[0][1]
    expect(argv).toContain('-NoProfile')
    expect(argv).toContain('-NonInteractive')
    const script = argv.includes('-EncodedCommand') ? decodeScript(argv) : argv[argv.indexOf('-Command') + 1]
    expect(script).toContain('Add-AppxPackage')
    expect(script).toContain('-ForceApplicationShutdown')
    expect(script).not.toMatch(/-Verb\s+RunAs/i)
  })

  it.each(['codex', 'claude'] as const)('never requests shutdown in either workbench %s deployment attempt', async (tool) => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired())
    const beforeElevation = vi.fn(async () => { expect(f.run).toHaveBeenCalledOnce() })
    const options = { sha256Base64, forbidShutdown: true, beforeElevation }
    if (tool === 'codex') await addCodexDesktopPackage(packagePath, options, f)
    else await addWindowsDesktopAppxPackage(packagePath, { ...options, product: claudeAppxProduct }, f)
    expect(f.run).toHaveBeenCalledTimes(2)
    expect(beforeElevation).toHaveBeenCalledOnce()
    const normal = f.run.mock.calls[0][1].at(-1)!
    const broker = decodeScript(f.run.mock.calls[1][1])
    for (const script of [normal, broker]) {
      expect(script).toContain('Add-AppxPackage -Path')
      expect(script).not.toMatch(/-Force(?:Target)?ApplicationShutdown|Stop-Process/i)
    }
    expect(broker).toContain('ComputeHash')
    expect(broker).toContain('__XINGMANG_ORIGINAL_USER_SID__')
  })

  it.each(['codex', 'claude'] as const)('keeps a rejected %s recheck out of the UAC broker and its error handling', async (tool) => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired())
    const stopped = new Error('安装已停用')
    const beforeElevation = vi.fn(async () => {
      expect(f.run).toHaveBeenCalledOnce()
      throw stopped
    })
    const options = { sha256Base64, forbidShutdown: true, beforeElevation, onElevationRequired: f.onElevationRequired }
    const install = tool === 'codex' ? addCodexDesktopPackage(packagePath, options, f)
      : addWindowsDesktopAppxPackage(packagePath, { ...options, product: claudeAppxProduct }, f)
    await expect(install).rejects.toBe(stopped)
    expect(beforeElevation).toHaveBeenCalledOnce()
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.onElevationRequired).not.toHaveBeenCalled()
    expect(f.inspectElevationCapability).not.toHaveBeenCalled()
  })

  it('keeps an unrelated Appx error diagnostic short and never tries UAC', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce({ stderr: Buffer.from(`Package conflict 0x80073CF9: ${'detail '.repeat(1000)}`) })
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('0x80073CF9')
    expect((failure as Error).message.length).toBeLessThanOrEqual(2200)
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.onElevationRequired).not.toHaveBeenCalled()
  })

  it('notifies once after the documented error and invokes a single encoded UAC broker', async () => {
    const f = fixture()
    const events: string[] = []
    f.run.mockImplementationOnce(async () => { events.push('normal'); throw elevationRequired() })
      .mockImplementationOnce(async () => { events.push('broker') })
    f.onElevationRequired.mockImplementation(() => { events.push('notification') })
    await f.install()
    expect(events).toEqual(['normal', 'notification', 'broker'])
    expect(f.onElevationRequired).toHaveBeenCalledOnce()
    expect(f.run).toHaveBeenCalledTimes(2)
    const [executable, argv] = f.run.mock.calls[1]
    expect(executable).toBe(powershell)
    expect(argv.join(' ')).not.toContain(packagePath)
    expect(decodeScript(argv)).toContain('-Verb RunAs')
    expect(decodeScript(argv)).toContain('-ForceApplicationShutdown')
  })

  it('supports a buffered HRESULT diagnostic and an omitted progress callback', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce({ stderr: Buffer.from('安装失败 (0x80073D28)', 'utf8') })
    await expect(addCodexDesktopPackage(packagePath, { sha256Base64 }, { run: f.run, resolvePowerShell: f.resolvePowerShell, inspectElevationCapability: f.inspectElevationCapability })).resolves.toBeUndefined()
    expect(f.run).toHaveBeenCalledTimes(2)
  })

  it.each([
    [1223, '取消'], [2225, '不同 Windows 账号'], [13, '安装包发生变化'], [1603, '管理员安装失败'],
  ] as const)('reports broker exit %s without repeating elevation', async (code, diagnostic) => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired()).mockRejectedValueOnce(Object.assign(new Error('broker process exited'), { code }))
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    if (code === 2225) expect((failure as Error).message).toMatch(/不同.*Windows.*账号|Windows.*账号.*不/)
    else expect((failure as Error).message).toContain(diagnostic)
    expect(f.run).toHaveBeenCalledTimes(2)
    expect(f.onElevationRequired).toHaveBeenCalledOnce()
  })

  // 普通账号在授权窗口输了别的管理员账号的密码：提权那一步认出不是本人就停（2225）。
  // 以前这里不问账号类型，只会叫他「由当前账号的管理员会话完成」，普通账号做不到。
  it('asks whether the account can elevate when the prompt was answered by another account', async () => {
    const f = fixture()
    f.inspectElevationCapability.mockResolvedValueOnce('standard')
    f.run.mockRejectedValueOnce(elevationRequired()).mockRejectedValueOnce(Object.assign(new Error('broker process exited'), { code: 2225 }))
    const failure = await f.install().catch((error: unknown) => error)
    expect(f.inspectElevationCapability).toHaveBeenCalledOnce()
    expect((failure as Error).message).toContain('请使用管理员账号登录 Windows，并在该账号中安装和使用')
    expect((failure as Error).message).not.toContain('管理员会话')
  })

  it('does not retry even if the elevated attempt repeats the elevation HRESULT', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired()).mockRejectedValueOnce(elevationRequired())
    await expect(f.install()).rejects.toThrow('0x80073D28')
    expect(f.run).toHaveBeenCalledTimes(2)
    expect(f.onElevationRequired).toHaveBeenCalledOnce()
  })

  it('keeps just the exit number for an unknown elevated failure', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired()).mockRejectedValueOnce({ code: 999, stderr: `Unexpected deployment failure: ${'detail '.repeat(1000)}` })
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(failure).toMatchObject({ exitCode: 999, reason: 'unknown' })
    expect((failure as Error).message).toContain('退出码 999')
    expect((failure as Error).message).not.toMatch(/Unexpected deployment failure|detail/)
    expect((failure as Error).message.length).toBeLessThanOrEqual(2200)
    expect(f.run).toHaveBeenCalledTimes(2)
  })

  it('does not mistake the command line or a filename for a Windows diagnostic', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce({
      code: 1,
      message: 'Command failed: powershell.exe -Command Add-AppxPackage C:\\private\\0x80073D28.msix',
      stderr: 'C:\\private\\0x80073D02.msix',
    })
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toMatchObject({ exitCode: 1, reason: 'unknown' })
    expect(String(failure)).not.toMatch(/private|0x8007|powershell/i)
    expect(f.run).toHaveBeenCalledOnce()
  })

  it('does not serialize free text or a bogus process exit number', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce({ code: '1e5', stderr: 'private-message (0x80073D020) 0x80073D02suffix' })
    const failure = await f.install().catch((error: unknown) => error)
    expect(failure).toMatchObject({ reason: 'unknown' })
    expect(String(failure)).not.toMatch(/private|0x8007|1e5|100000/)
  })

  it('looks through a generic exit code but never replaces the broker guard codes', async () => {
    const f = fixture()
    f.run.mockRejectedValueOnce({ code: '0x80073CF6', stderr: '0x800706D9' })
    await expect(f.install()).rejects.toMatchObject({ exitCode: 0x800706d9, reason: 'blocked' })
    f.run.mockRejectedValueOnce(elevationRequired()).mockRejectedValueOnce({ code: 13, stderr: '0x80070005' })
    await expect(f.install()).rejects.toMatchObject({ exitCode: 13, reason: 'integrity' })
  })
})

describe('Codex Desktop Appx script boundaries', () => {
  it('forwards the numeric deployment failure through both processes while keeping the other guards', () => {
    const installer = buildCodexAppxElevationScript(packagePath, sha256Base64)
    const handler = installer.match(/Add-AppxPackage -Path \$payload[^\n]+\n\s*\$result = 0\n    } catch \{([\s\S]+?)\n    }/)?.[1]
    expect(handler).toContain('$result = $failure.HResult')
    expect(handler).toContain('$failure.InnerException')
    expect(handler).toContain('0x80073cf6')
    expect(handler).toContain('$result = [int]$match.Value')
    expect(handler).not.toContain('[Convert]::')
    expect(handler).not.toMatch(/Add-AppxPackage|Start-Process|Write-|Out-File|\$result = 0\b/i)
    expect(installer).toContain('if ($result -ne 13) { $result = 1603 }')
    expect(installer.endsWith('exit $result')).toBe(true)
    expect(buildCodexAppxUacBrokerScript(powershell, packagePath, sha256Base64)).toContain('exit $process.ExitCode')
  })

  it('checks the manifest size before copying the elevated payload', () => {
    const script = buildCodexAppxElevationScript(packagePath, sha256Base64, 12345678)
    expect(script).toContain('$source.Length -ne 12345678')
    expect(script.indexOf('$source.Length')).toBeLessThan(script.indexOf('$source.CopyTo'))
    for (const size of [0, -1, 1.2, NaN, 1500 * 1024 * 1024 + 1]) {
      expect(() => buildCodexAppxElevationScript(packagePath, sha256Base64, size)).toThrow('长度无效')
    }
  })

  it.each(['Codex.msix', 'C:Codex.msix', 'C:\\Temp\\Codex.exe', 'C:\\Temp\\Codex.msix\n', 'C:\\Temp\\bad\0.msix', 'C:\\Temp\\bad".msix'])('rejects an invalid package path before starting a process: %j', async (file) => {
    const f = fixture()
    expect(() => buildCodexAppxElevationScript(file, sha256Base64)).toThrow()
    expect(() => buildCodexAppxUacBrokerScript(powershell, file, sha256Base64)).toThrow()
    await expect(f.install(file)).rejects.toThrow()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.onElevationRequired).not.toHaveBeenCalled()
  })

  it.each(['', 'not-a-digest', Buffer.alloc(31).toString('base64'), Buffer.alloc(33).toString('base64'), `${sha256Base64}\n`, `${sha256Base64.slice(0, -2)}B=`])('requires a canonical Base64 SHA-256 digest before executing (%#)', async (hash) => {
    const f = fixture()
    expect(() => buildCodexAppxElevationScript(packagePath, hash)).toThrow()
    expect(() => buildCodexAppxUacBrokerScript(powershell, packagePath, hash)).toThrow()
    await expect(f.install(packagePath, hash)).rejects.toThrow()
    expect(f.run).not.toHaveBeenCalled()
  })

  it('binds the elevated installation to the original user and expected file digest', () => {
    const script = buildCodexAppxElevationScript(packagePath, sha256Base64)
    expect(script).toContain('__XINGMANG_ORIGINAL_USER_SID__')
    expect(script).toContain(sha256Base64)
    expect(script).toMatch(/WindowsIdentity.*GetCurrent/)
    expect(script).toMatch(/SHA256|SHA-?256/i)
    expect(script).toMatch(/exit\s+2225/)
    expect(script).toMatch(/exit\s+13|\$result\s*=\s*13/)
    expect(script).toMatch(/exit\s+1603|\$result\s*=\s*1603/)
    expect(script.indexOf('Add-AppxPackage')).toBeGreaterThan(script.indexOf('__XINGMANG_ORIGINAL_USER_SID__'))
    expect(script.indexOf('Add-AppxPackage')).toBeGreaterThan(script.indexOf('ComputeHash'))
    expect(script).not.toContain('-AllUsers')
    expect(script).not.toContain('-AllowUnsigned')
    const broker = buildCodexAppxUacBrokerScript(powershell, packagePath, sha256Base64)
    expect(broker).toContain('__XINGMANG_ORIGINAL_USER_SID__')
    expect(broker).toMatch(/WindowsIdentity.*GetCurrent/)
    expect(broker).toContain('-Verb RunAs')
    expect(broker).toContain('-Wait')
    expect(broker).toContain('-PassThru')
    expect(broker).toContain('-WindowStyle Hidden')
    expect(broker).toContain('-EncodedCommand')
    expect(broker).toContain('1223')
  })

  it.each(['powershell.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Windows\\System32\\cmd.exe'])('rejects a non-system-PowerShell broker executable: %s', (executable) => {
    expect(() => buildCodexAppxUacBrokerScript(executable, packagePath, sha256Base64)).toThrow()
  })

  it('quotes shell metacharacters in legal MSIX paths as data and sends only encoded commands to the broker', async () => {
    const file = injectedPackagePath
    const script = buildCodexAppxElevationScript(file, sha256Base64)
    expect(script).toContain(`'${file.replace(/'/g, "''")}'`)
    const f = fixture()
    f.run.mockRejectedValueOnce(elevationRequired())
    await f.install(file)
    expect(f.run).toHaveBeenCalledTimes(2)
    const brokerArgv = f.run.mock.calls[1][1]
    expect(brokerArgv.join(' ')).not.toContain('XINGMANG_TEST_INJECTION')
    expect(decodeScript(brokerArgv)).toBe(buildCodexAppxUacBrokerScript(powershell, file, sha256Base64))
  })

  it('embeds a hostile MSIX path in both generated scripts only as quoted data', () => {
    const installer = buildCodexAppxElevationScript(injectedPackagePath, sha256Base64)
    expect(expectInjectionHeldAsData(installer).literals).toContain(injectedPackagePath)
    // The broker carries the whole installer as one verbatim literal; it has to decode back
    // to the exact script, whose own literals are then held to the same standard.
    const broker = buildCodexAppxUacBrokerScript(powershell, injectedPackagePath, sha256Base64)
    expect(expectInjectionHeldAsData(broker).literals).toContain(installer)
  })

  it('stops an unbound installer template at the SID guard before any file operation', () => {
    const script = buildCodexAppxElevationScript('C:\\Xingmang-Fixture-Does-Not-Exist\\Codex.msix', sha256Base64)
    const guard = "if ($identity.User.Value -ne '__XINGMANG_ORIGINAL_USER_SID__') { exit 2225 }"
    const lines = script.split('\n')
    const guardLine = lines.indexOf(guard)
    expect(guardLine).toBeGreaterThanOrEqual(0)
    // A top-level statement: not inside a try or a script block that could swallow the exit.
    expect(unbalancedBracket(scanPowerShell(lines.slice(0, guardLine).join('\n')).code)).toBeNull()
    for (const line of lines.slice(0, guardLine)) expect(line).not.toMatch(/IO\.(File|Directory)|Copy|Add-Appx/)
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf('CreateDirectory'))
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf('[System.IO.File]::Open'))
    // The broker only substitutes a value that looks like a SID, and the literal placeholder
    // never does, so the helper run on its own always takes the exit 2225 branch.
    const broker = buildCodexAppxUacBrokerScript(powershell, packagePath, sha256Base64)
    const sidPattern = /-notmatch '([^']+)'/.exec(broker)?.[1]
    expect(sidPattern).toBe('^S-1-[0-9-]+$')
    expect(new RegExp(sidPattern ?? '').test('__XINGMANG_ORIGINAL_USER_SID__')).toBe(false)
    expect(new RegExp(sidPattern ?? '').test('S-1-5-21-1004336348-1177238915-682003330-1001')).toBe(true)
  })
})

describe('PowerShell quoting scanner used by these tests', () => {
  it('flags a path that closes its quotes and runs as code', () => {
    const naive = `$source = [System.IO.File]::Open('${injectedPackagePath}')`
    const scan = scanPowerShell(naive)
    expect(scan.code).toContain('Write-Output')
  })

  it('reads doubled quotes as one quote inside a verbatim literal', () => {
    expect(scanPowerShell("$a = 'O''Brien'").literals).toEqual(["O'Brien"])
    expect(scanPowerShell("$a = 'O''Brien'").code).toBe("$a = ''")
  })

  it('treats typographic single quotes as quotes the way PowerShell does', () => {
    expect(scanPowerShell('$a = \'O\u2019Brien\'').code).toContain('Brien')
  })

  it('keeps expandable strings apart and reports an unterminated literal', () => {
    const scan = scanPowerShell('$b = "-EncodedCommand $encoded"; $c = \'open')
    expect(scan.expandable).toEqual(['-EncodedCommand $encoded'])
    expect(scan.unterminated).toBe(true)
  })

  it('finds a bracket the generator forgot to close', () => {
    expect(unbalancedBracket('try { if ($a) { exit 1 } ')).toBe('{')
    expect(unbalancedBracket('foreach ($a in @(1, 2)) { $a }')).toBeNull()
    expect(unbalancedBracket('exit $result)')).toBe(')')
  })
})

describe('codexDesktopElevationFailureMessage', () => {
  it('keeps telling the codes apart', () => {
    expect(codexDesktopElevationFailureMessage(1223)).toContain('已取消管理员授权')
    expect(codexDesktopElevationFailureMessage(740)).toContain('未获得管理员权限')
    expect(codexDesktopElevationFailureMessage(2225)).toContain('不同的 Windows 账号')
    expect(codexDesktopElevationFailureMessage(13)).toContain('重新下载')
    // 归不了类的退出码要落回带退出码和事件日志的那一句，别被这里吃掉。
    expect(codexDesktopElevationFailureMessage(1603)).toBeNull()
    expect(codexDesktopElevationFailureMessage(Number.NaN)).toBeNull()
  })

  it('points a standard account at an administrator account instead of a retry', () => {
    const advice = '此 Windows 账号没有管理员权限，无法安装 Codex 桌面端。如需使用，请使用管理员账号登录 Windows，并在该账号中安装和使用。公司或学校的电脑请联系 IT 协助。'
    expect(codexDesktopElevationFailureMessage(1223, 'standard')).toBe(`已取消管理员授权，Codex 桌面端安装未开始。${advice}`)
    expect(codexDesktopElevationFailureMessage(740, 'standard')).toBe(`未获得管理员权限，Codex 桌面端安装已停止。${advice}`)
    // 普通账号输了别的管理员账号的密码也装不成（提权那一步只认本人），同样指去管理员账号。
    expect(codexDesktopElevationFailureMessage(2225, 'standard')).toBe(`授权使用了不同的 Windows 账号，已停止安装以免注册到其他用户。${advice}`)
    expect(codexDesktopElevationFailureMessage(2225)).toContain('请由当前 Windows 账号的管理员会话完成安装')
    expect(codexDesktopElevationFailureMessage(740, 'standard', claudeAppxProduct)).toContain('无法安装 Claude Desktop。')
    expect(codexDesktopElevationFailureMessage(1223, 'administrator')).toContain('重新点击安装')
    expect(codexDesktopElevationFailureMessage(1223)).not.toContain('没有管理员权限')
  })
})

describe('Claude Desktop through the shared MSIX installer', () => {
  const claudePackage = 'C:\\Temp\\Claude.msix'

  it('names the protected copy after Claude so the two installs never share it', () => {
    const script = buildCodexAppxElevationScript(claudePackage, sha256Base64, 1024, claudeAppxProduct)
    expect(script).toContain("('Xingmang-Claude-Install-' + [Guid]::NewGuid().ToString('N'))")
    expect(script).toContain("$payload = Join-Path $cache 'Claude.msix'")
    expect(script).not.toContain('Codex')
    expect(buildCodexAppxElevationScript(packagePath, sha256Base64)).toContain("'Codex.msix'")
  })

  it('refuses a product label that could leave the quoted literal', () => {
    for (const slug of ["Claude'; calc", '', 'Claude Desktop', 'Клод']) {
      expect(() => buildCodexAppxElevationScript(claudePackage, sha256Base64, 1024, { name: 'Claude Desktop', slug }))
        .toThrow('MSIX 安装对象标识无效')
    }
  })

  it('speaks about Claude Desktop when Windows needs or refuses an administrator', async () => {
    expect(codexDesktopElevationFailureMessage(1223, 'unknown', claudeAppxProduct))
      .toBe('已取消管理员授权，Claude Desktop 安装未开始。重新点击安装即可再次授权。')
    expect(codexDesktopElevationFailureMessage(740, 'unknown', claudeAppxProduct)).toContain('未获得管理员权限，Claude Desktop 安装已停止。')
    expect(codexDesktopElevationFailureMessage(13, 'unknown', claudeAppxProduct)).toBe('授权期间 Claude 安装包发生变化，已停止安装，请重新下载。')
    expect(codexDesktopElevationFailureMessage(1223)).toContain('Codex 桌面端安装未开始')

    const run = vi.fn<(executable: string, argv: string[]) => Promise<void>>()
      .mockRejectedValueOnce(elevationRequired())
      .mockRejectedValueOnce(Object.assign(new Error('broker failed'), { code: 1 }))
    await expect(addWindowsDesktopAppxPackage(claudePackage, { sha256Base64, product: claudeAppxProduct }, {
      run, resolvePowerShell: () => powershell, inspectElevationCapability: async () => 'unknown',
    })).rejects.toThrow('Claude Desktop 管理员安装失败（退出码 1）')
    expect(decodeScript(run.mock.calls[1][1])).toContain('Xingmang-Claude-Install-')
  })
})
