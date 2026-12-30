import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { trustedCommandEnvironment } from './command-runner'
import { InstallCancelledError } from './install-cancellation'
import { appxInstallReason, type AppxInstallOutcome, type AppxInstallTarget } from './install-failure-codes'
import {
  encodeWindowsPowerShellCommand,
  inspectWindowsElevationCapability,
  powerShellLiteral,
  resolveWindowsPowerShellExecutable,
  windowsElevationCancelledMessage,
  windowsElevationDeniedMessage,
  windowsStandardAccountAdvice,
  type WindowsElevationCapability,
} from './windows-elevation'

const execFileAsync = promisify(execFile)

// execFile puts the full command (including the package path) in message.
// Never interpret that command as a deployment result or copy it into an error.
function deploymentHresult(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return
  const { stderr, message } = error as { stderr?: unknown; message?: unknown }
  let generic: number | undefined
  for (const field of [stderr, message]) {
    const text = Buffer.isBuffer(field) ? field.toString('utf8') : field
    if (typeof text !== 'string' || /^Command failed:/i.test(text)) continue
    for (const match of text.matchAll(/(?<![\w\\/])0x[89a-f][\da-f]{7}\b(?![\\/]|\.\w)/gi)) {
      const code = Number(match[0])
      if (code !== 0x80073cf6 && code !== 0x80073cf9) return code
      generic ??= code
    }
  }
  return generic
}

function deploymentExitCode(error: unknown): number | undefined {
  const value = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const code = typeof value === 'string' && /^(?:-?\d{1,10}|0x[\da-f]{8})$/i.test(value) ? Number(value) : value
  const exit = typeof code === 'number' && Number.isInteger(code) && code >= -0x80000000 && code <= 0xffffffff && code !== 0
    ? code >>> 0 : undefined
  // Only look through a generic failure. A specific broker result (e.g.
  // the digest guard) takes precedence over anything printed to stderr.
  if (exit === undefined || exit === 1 || exit === 1603 || exit === 0x80073cf6 || exit === 0x80073cf9) {
    return deploymentHresult(error) ?? exit
  }
  return exit
}

/**
 * 用这套装法的桌面端：name 进给客户看的句子，slug 只用来给提权副本的目录和文件起名。
 * Codex 和 Claude 的 MSIX 都带着要管理员才能注册的后台服务，所以共用同一条
 * 「先按当前用户装，Windows 说要管理员再走一次授权」的路。
 */
export interface WindowsAppxProduct {
  name: string
  slug: string
}

export const codexAppxProduct: WindowsAppxProduct = { name: 'Codex 桌面端', slug: 'Codex' }
export const claudeAppxProduct: WindowsAppxProduct = { name: 'Claude Desktop', slug: 'Claude' }

type DeploymentObserver = (target: AppxInstallTarget, outcome: AppxInstallOutcome) => void
const deploymentObservers = new Set<DeploymentObserver>()

export function observeAppxDeployments(observer: DeploymentObserver): () => void {
  deploymentObservers.add(observer)
  return () => { deploymentObservers.delete(observer) }
}

// 一次部署只记最终结果。普通安装要求授权是中间步骤，授权取消和安装前复核中止都不计。
function noteDeployment(product: WindowsAppxProduct, outcome: AppxInstallOutcome): void {
  const target = product.slug === 'Codex' ? 'codexDesktop' : product.slug === 'Claude' ? 'claudeDesktop' : null
  if (!target) return
  for (const observe of deploymentObservers) {
    try { observe(target, outcome) } catch { /* 统计不可改变安装结果。 */ }
  }
}

function deploymentFailure(product: WindowsAppxProduct, exitCode: number | undefined, elevated: boolean, advice?: string | null): Error {
  const reason = appxInstallReason(exitCode)
  const number = exitCode !== undefined && exitCode >= 0x80000000 ? `0x${exitCode.toString(16).toUpperCase()}` : exitCode
  const code = number === undefined ? '' : `（退出码 ${number}）`
  if (reason === 'cancelled') {
    return Object.assign(new InstallCancelledError(advice ?? `${subjectBeforeChinese(product)}安装已取消${code}。`), { exitCode, reason })
  }
  noteDeployment(product, reason)
  const message = elevated ? `${subjectBeforeChinese(product)}管理员安装失败` : 'Add-AppxPackage 安装失败'
  const next = reason === 'disk-full' ? '磁盘空间不足，请清理空间后重试。' : '请检查 Windows 应用部署事件日志后重试。'
  return Object.assign(new Error(advice ?? `${message}${code}，${next}`), { exitCode, reason })
}

// slug 会拼进提权脚本里的单引号字面量和文件名，只收字母，免得哪天传进来的值变成代码。
function productSlug(product: WindowsAppxProduct): string {
  if (!/^[A-Za-z]{1,32}$/.test(product.slug)) throw new Error('MSIX 安装对象标识无效')
  return product.slug
}

// 名字以英文结尾时，后面接中文要空一格（「Claude Desktop 安装未开始」）。
function subjectBeforeChinese(product: WindowsAppxProduct): string {
  return /[A-Za-z0-9]$/.test(product.name) ? `${product.name} ` : product.name
}

/** 0x80073CF6 is generic; only the inner packaged-service elevation error qualifies. */
export function requiresCodexAppxElevation(error: unknown): boolean {
  return deploymentHresult(error) === 0x80073d28
}

function validatePackagePath(packagePath: string, product: WindowsAppxProduct): void {
  if (typeof packagePath !== 'string' || !/^[a-z]:[\\/]/i.test(packagePath)
    || /[\u0000-\u001f\u007f<>"|?*]/.test(packagePath) || packagePath.slice(2).includes(':')
    || path.win32.extname(packagePath).toLowerCase() !== '.msix') {
    throw new Error(`${productSlug(product)} MSIX 安装包路径无效`)
  }
}

// 工作台只获准安装。即使下载或等待授权时客户打开了应用，也让系统报告占用，不能替客户关掉。
function shutdownArgument(forbidShutdown: boolean): string {
  return forbidShutdown ? '' : ' -ForceApplicationShutdown'
}

/** Called only after the download's hash, product, publisher, version and architecture checks. */
export function buildCodexAppxElevationScript(
  packagePath: string, sha256Base64: string, contentLength?: number, product: WindowsAppxProduct = codexAppxProduct,
  forbidShutdown = false,
): string {
  validatePackagePath(packagePath, product)
  const slug = productSlug(product)
  if (typeof sha256Base64 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(sha256Base64)
    || Buffer.from(sha256Base64, 'base64').toString('base64') !== sha256Base64) throw new Error(`${slug} MSIX 安装包校验值无效`)
  const maximumBytes = 1500 * 1024 * 1024
  if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > maximumBytes)) throw new Error(`${slug} MSIX 安装包长度无效`)
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$env:PSModulePath = Join-Path $PSHOME 'Modules'",
    '$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
    "if ($identity.User.Value -ne '__XINGMANG_ORIGINAL_USER_SID__') { exit 2225 }",
    '$principal = [System.Security.Principal.WindowsPrincipal]::new($identity)',
    'if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 740 }',
    '$cache = $null; $payload = $null; $source = $null; $held = $null; $created = $false',
    '$result = 1603',
    'try {',
    // The elevated process creates its own private copy; it never runs a mutable script or
    // installs the user's temp path after waiting on a UAC prompt.
    "  $root = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)",
    "  if (-not [IO.Path]::IsPathRooted($root)) { throw 'Invalid protected installation root' }",
    `  $cache = Join-Path $root ('Xingmang-${slug}-Install-' + [Guid]::NewGuid().ToString('N'))`,
    '  $acl = [System.Security.AccessControl.DirectorySecurity]::new()',
    '  $acl.SetAccessRuleProtection($true, $false)',
    "  $administrators = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')",
    '  $acl.SetOwner($administrators)',
    "  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {",
    '    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($sid), [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)',
    '    $acl.AddAccessRule($rule)',
    '  }',
    '  [void][System.IO.Directory]::CreateDirectory($cache, $acl)',
    '  $created = $true',
    `  $payload = Join-Path $cache '${slug}.msix'`,
    `  $source = [System.IO.File]::Open(${powerShellLiteral(packagePath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `  if ($source.Length -le 0 -or $source.Length -gt ${maximumBytes}${contentLength === undefined ? '' : ` -or $source.Length -ne ${contentLength}`}) { $result = 13; throw 'MSIX size mismatch' }`,
    '  $held = [System.IO.File]::Open($payload, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)',
    '  $source.CopyTo($held); $source.Dispose(); $source = $null; $held.Flush(); $held.Dispose()',
    '  $payloadAcl = [System.IO.File]::GetAccessControl($payload)',
    '  $payloadAcl.SetOwner($administrators)',
    '  [System.IO.File]::SetAccessControl($payload, $payloadAcl)',
    '  $held = [System.IO.File]::Open($payload, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  try { $actualHash = [Convert]::ToBase64String($sha.ComputeHash($held)) } finally { $sha.Dispose() }',
    `  if ($actualHash -cne ${powerShellLiteral(sha256Base64)}) { $result = 13 } else {`,
    // Matching bytes bind every pre-UAC metadata check; Add-AppxPackage enforces the
    // Microsoft package signature. No AllowUnsigned, trust-store, or policy bypass.
    "    Import-Module -Name (Join-Path $PSHOME 'Modules\\Appx\\Appx.psd1') -ErrorAction Stop",
    '    try {',
    `      Add-AppxPackage -Path $payload${shutdownArgument(forbidShutdown)} -ErrorAction Stop`,
    '      $result = 0',
    '    } catch {',
    // The elevated process has no shared stderr. Only the numeric deployment
    // result may cross the broker. Never turn a missing HRESULT into success.
    '      $failure = $_.Exception',
    '      while ($null -ne $failure) {',
    '        if ($failure.HResult -lt 0) { $result = $failure.HResult }',
    '        $failure = $failure.InnerException',
    '      }',
    "      foreach ($match in [regex]::Matches(($_.Exception.Message + ' ' + $_.ErrorDetails.Message), '(?i)(?<![\\w\\\\/])0x[89a-f][\\da-f]{7}\\b(?![\\\\/]|\\.\\w)')) {",
    // Prefer a specific COM error over a generic message. PowerShell's
    // own exception codes (FACILITY_URT) are less useful than either.
    "        if ($match.Value -in @('0x80073cf6', '0x80073cf9')) {",
    '          if ($result -eq 1603 -or ($result -band 0xffff0000) -eq 0x80130000) { $result = [int]$match.Value }',
    '          continue',
    '        }',
    '        $result = [int]$match.Value',
    '        break',
    '      }',
    '    }',
    '  }',
    '} catch { if ($result -ne 13) { $result = 1603 } } finally {',
    '  if ($null -ne $source) { $source.Dispose() }',
    '  if ($null -ne $held) { $held.Dispose() }',
    // Delete only the file and empty directory we created, never recursively traverse
    // an elevated path supplied by the unelevated host.
    '  if ($null -ne $payload) { try { [System.IO.File]::Delete($payload) } catch {} }',
    '  if ($created) { try { [System.IO.Directory]::Delete($cache, $false) } catch {} }',
    '}',
    'exit $result',
  ].join('\n')
}

export function buildCodexAppxUacBrokerScript(
  powershell: string, packagePath: string, sha256Base64: string, contentLength?: number, product: WindowsAppxProduct = codexAppxProduct,
  forbidShutdown = false,
): string {
  if (!path.win32.isAbsolute(powershell) || !/[\\/]powershell\.exe$/i.test(powershell)) throw new Error(`${productSlug(product)} UAC 需要系统 Windows PowerShell`)
  const installer = buildCodexAppxElevationScript(packagePath, sha256Base64, contentLength, product, forbidShutdown)
  return [
    "$ErrorActionPreference = 'Stop'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$originalSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "if ($originalSid -notmatch '^S-1-[0-9-]+$') { exit 2225 }",
    `$installer = ${powerShellLiteral(installer)}`,
    "$installer = $installer.Replace('__XINGMANG_ORIGINAL_USER_SID__', $originalSid)",
    '$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($installer))',
    '$arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand $encoded"',
    'try {',
    `  $process = Start-Process -FilePath ${powerShellLiteral(powershell)} -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -WorkingDirectory $PSHOME -Wait -PassThru`,
    '  if ($null -eq $process) { exit 1603 }',
    '  exit $process.ExitCode',
    '} catch {',
    '  $failure = $_.Exception',
    '  while ($null -ne $failure) {',
    '    if ($failure.NativeErrorCode -eq 1223 -or $failure.HResult -eq -2147023673) { exit 1223 }',
    '    $failure = $failure.InnerException',
    '  }',
    '  throw',
    '}',
  ].join('\n')
}

interface CodexAppxInstallOptions {
  sha256Base64: string
  contentLength?: number
  onElevationRequired?: () => void
  /** 普通安装返回时，资格或本机状态都可能变了。复核拒绝时不提示授权，也不启动代理。 */
  beforeElevation?: () => void | Promise<void>
  forbidShutdown?: boolean
}
interface WindowsAppxInstallOptions extends CodexAppxInstallOptions { product: WindowsAppxProduct }
interface CodexAppxInstallDependencies {
  resolvePowerShell: () => string
  run: (executable: string, argv: string[]) => Promise<void>
  /** 提权失败后问一次「这个账号在不在管理员组」。单测注入，免得为一句文案真起 PowerShell。 */
  inspectElevationCapability?: () => Promise<WindowsElevationCapability>
}

const defaultDependencies: CodexAppxInstallDependencies = {
  resolvePowerShell: () => resolveWindowsPowerShellExecutable(),
  async run(executable, argv) {
    await execFileAsync(executable, argv, {
      env: trustedCommandEnvironment(), cwd: path.win32.dirname(executable), windowsHide: true,
      // Killing the broker does not reliably stop its elevated child. Keep the install
      // queue and source payload until -Wait confirms that child actually exited.
      timeout: argv.includes('-EncodedCommand') ? 0 : 15 * 60_000,
      maxBuffer: 4 * 1024 * 1024,
    })
  },
}

export async function addCodexDesktopPackage(
  packagePath: string, options: CodexAppxInstallOptions, dependencies: CodexAppxInstallDependencies = defaultDependencies,
): Promise<void> {
  await addWindowsDesktopAppxPackage(packagePath, { ...options, product: codexAppxProduct }, dependencies)
}

/** Called only after the download's hash, product, publisher, version and architecture checks. */
export async function addWindowsDesktopAppxPackage(
  packagePath: string, options: WindowsAppxInstallOptions, dependencies: CodexAppxInstallDependencies = defaultDependencies,
): Promise<void> {
  const { product, forbidShutdown = false } = options
  validatePackagePath(packagePath, product)
  const powershell = dependencies.resolvePowerShell()
  const broker = buildCodexAppxUacBrokerScript(powershell, packagePath, options.sha256Base64, options.contentLength, product, forbidShutdown)
  const script = [
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$ErrorActionPreference = 'Stop'",
    `Add-AppxPackage -Path ${powerShellLiteral(packagePath)}${shutdownArgument(forbidShutdown)} -ErrorAction Stop`,
  ].join('; ')
  try {
    await dependencies.run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script])
    noteDeployment(product, 'ok')
    return
  } catch (error) {
    if (!requiresCodexAppxElevation(error)) throw deploymentFailure(product, deploymentExitCode(error), false)
  }
  // 保留调用方的中止类型，不能被当成安装器故障而换来源再试。
  if (options.beforeElevation) await options.beforeElevation()
  options.onElevationRequired?.()
  try {
    await dependencies.run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(broker)])
    noteDeployment(product, 'ok')
  } catch (error) {
    const code = deploymentExitCode(error)
    const cancelled = code === 1223 || code === 0x800704c7
    // 「取消了授权」和「这个账号没有权限」在普通账号上会是同一个退出码，先问一次
    // 当前账号在不在管理员组，再决定说哪一句。
    const capability = cancelled || code === 740 || code === 2225
      ? await (dependencies.inspectElevationCapability ?? inspectWindowsElevationCapability)()
      : 'unknown'
    const message = code === undefined ? null : codexDesktopElevationFailureMessage(cancelled ? 1223 : code, capability, product)
    throw deploymentFailure(product, code, true, message)
  }
}

/**
 * 提权安装失败后要说的那一句。1223 是用户自己取消，740 是没拿到管理员权限，2225 是授权窗口里
 * 输的是别的账号——普通账号三种都会遇到，而哪种都装不成（提权那一步只认当前账号本人），
 * 所以拿到 'standard' 时改说换个管理员账号去装。桌面端只注册给装它的那个账号，
 * 不能像运行环境那样装一次大家都能用。
 */
export function codexDesktopElevationFailureMessage(
  exitCode: number,
  capability: WindowsElevationCapability = 'unknown',
  product: WindowsAppxProduct = codexAppxProduct,
): string | null {
  const target = { kind: 'account', product: product.name } as const
  switch (exitCode) {
    case 1223:
      return windowsElevationCancelledMessage(subjectBeforeChinese(product), capability, target)
    case 2225:
      return `授权使用了不同的 Windows 账号，已停止安装以免注册到其他用户。${capability === 'standard'
        ? windowsStandardAccountAdvice(target)
        : '请由当前 Windows 账号的管理员会话完成安装。'}`
    case 13:
      return `授权期间 ${productSlug(product)} 安装包发生变化，已停止安装，请重新下载。`
    case 740:
      return windowsElevationDeniedMessage(subjectBeforeChinese(product), capability, target)
    default:
      return null
  }
}
