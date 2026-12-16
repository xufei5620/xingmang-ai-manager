import { describe, expect, it } from 'vitest'
import { classifyOperationError, exportFailureSentence, operationFallbackActions, operationLogSection, operationTargetOf, presentOperationError, presentOperationFailure, type OperationErrorKey, type OperationTarget } from './operation-error'
import { networkFailureMessages, officialRegistryUnreachableMarker, toolCertificateMessages } from '../../electron/network-failure'
import { errors } from './registry/errors'
import { codexDesktopActivationBrokenSentence, codexDesktopActivationOfflineSentence, codexDesktopKnownIssueLaunchSentence, codexDesktopWindowsUpdateBlockedSentence } from '../../electron/codex-desktop-known-issues'
import { configLinkRefusalMessage } from '../../electron/config-link-refusal'
import { brokenConfigLaunchMessages } from './features/tools/broken-config-launch'
import { configWriteBlockerMessage } from '../../electron/config-write-blocker'
import { buildClaudeDesktopInstallFailureMessage, claudeDesktopInstallFailureReasons, type ClaudeDesktopInstallFailureReason } from '../../electron/claude-desktop-install-failure'
import { buildCodexDesktopInstallFailureMessage, codexDesktopInstallFailureReasons, type CodexDesktopInstallFailureReason } from '../../electron/codex-desktop-install-failure'
import {
  macosDesktopDiskFullMessage, macosDesktopDownloadFailedMessage, macosDesktopInstallErrorName, macosDesktopInstallFailedMessage,
  macosDesktopNameTakenMessage, macosDesktopNotOfficialMessage, macosDesktopSystemTooOldMessage, macosLegacyChatgptMessage,
} from '../../electron/macos-desktop-install-failure'
import { failureWithDetail, operationFailureFrom } from './business-common'
import { accelerationOffMessage, toolInstallOffMessage, toolLaunchOffMessage, videoStudioOffMessage } from '../../electron/remote-features'

/**
 * 目录里的 16 条都要有交代：要么给出一句真的会到达渲染层的后端原话，要么写明
 * 为什么这条不可能从失败消息里认出来。这张表就是「还有几类是死代码」的答案。
 */
const catalogCoverage: Record<OperationErrorKey, { sample: string; target?: OperationTarget } | { unreachable: string }> = {
  sessionExpired: { sample: '账号接口返回 401 Unauthorized' },
  // 主进程 remote-features.ts 拼的那几句：状态文件关掉了这一样（G04）。
  featureSuspended: { sample: toolInstallOffMessage('Codex CLI') },
  toolNotEnabled: { sample: 'Codex CLI 改用当前账号未完成：分组不存在、不可用或名称重复。已恢复到切换前的配置。' },
  switchUndoFailed: { sample: '改用当前账号未完成：写入失败 EPERM。自动恢复也未完成（EPERM），请在「设置 › 备份迁移」中恢复切换前的备份。' },
  pluginCatalogStuck: { sample: 'Codex 插件目录中的旧备份无法清除，本次未作改动' },
  configBroken: { sample: brokenConfigLaunchMessages.codexConfig },
  // 主进程 extension-command-output.ts 的 withCommandOutput：原话后面接上命令自己说的那一行（Claude Code 2.1 的原话）。
  gitMissing: { sample: '命令执行失败（退出码 1）：claude（命令输出：Executable not found in $PATH: "git"）', target: 'config' },
  githubUnreachable: { sample: "命令执行失败（退出码 1）：claude（命令输出：fatal: unable to access 'https://github.com/anthropics/claude-code.git/': Failed to connect to github.com port 443 after 21045 ms: Couldn't connect to server）", target: 'config' },
  nameTaken: { sample: '命令执行失败（退出码 1）：claude（命令输出：MCP server demo already exists in local config）', target: 'config' },
  // 主进程 codex-desktop-service.ts 的 describeCodexDesktopLaunchFailure。
  codexDesktopNotStarted: { sample: 'Codex 桌面端未能打开：等待近一分钟，窗口仍未出现。请关闭所有 Codex 窗口后点击「重试」；如仍无法打开，请在开始菜单中搜索「Codex」直接打开，如同样无法打开，请联系客服。' },
  // 同一个函数在 Windows 激活接口说没装、包却装着时（codex-desktop-known-issues.ts）。
  codexDesktopActivationBroken: { sample: `Codex 桌面端未能打开：${codexDesktopActivationBrokenSentence(38)}` },
  // 同一个函数在 Windows 联网核对许可超时、进程没建出来时（codex-desktop-known-issues.ts）。
  codexDesktopActivationOffline: { sample: `Codex 桌面端未能打开：${codexDesktopActivationOfflineSentence(58)}` },
  // 同一个函数在 Windows 更新服务被关了、Codex 第一次启动验证不了时（codex-desktop-known-issues.ts）。
  codexDesktopWindowsUpdateBlocked: { sample: `Codex 桌面端未能打开：${codexDesktopWindowsUpdateBlockedSentence(62)}` },
  // 同一个函数在装着已知打不开的那一版时（codex-desktop-known-issues.ts）。
  codexDesktopKnownIssue: { sample: `Codex 桌面端未能打开：等待 51 秒，Codex 未成功启动。${codexDesktopKnownIssueLaunchSentence('26.924.2738.0')}` },
  // 主进程 codex-desktop-install-failure.ts 的 buildCodexDesktopInstallFailureMessage。
  codexDesktopInstallFailed: { sample: 'Codex 桌面端未能安装：微软商店安装失败，国内下载线路暂时无法连接。' },
  codexDesktopInstallNoStore: { sample: 'Codex 桌面端未能安装：本机没有微软商店，国内下载线路暂时无法连接。' },
  codexDesktopTooOld: { sample: 'Codex 桌面端未能安装：微软商店安装失败，本机的 Windows 版本过旧，无法安装 Codex 桌面端。可先使用 Codex CLI，或将 Windows 更新至最新版本。' },
  codexDesktopFirewallOff: { sample: 'Codex 桌面端未能安装：本机的 Windows 防火墙服务已停用。新版 Codex 桌面端安装时需在防火墙中注册，该服务停用时 Windows 将拒绝安装，重试或通过微软商店安装均无法解决。' },
  // 主进程 claude-desktop-install-failure.ts 的 buildClaudeDesktopInstallFailureMessage。
  claudeDesktopInstallFailed: { sample: 'Claude Desktop 未能安装：系统自带的安装组件和 Claude 官网的离线安装包均安装失败，Claude 官网暂时无法连接。' },
  // 主进程 macos-desktop-app-installer.ts 照 macos-desktop-install-failure.ts 拼的那几句。
  macDesktopInstallFailed: { sample: macosDesktopDownloadFailedMessage('OpenCode') },
  macDesktopTooOld: { sample: macosDesktopSystemTooOldMessage('OpenCode', '13.0') },
  // new-api 对失效、被删、额度用到 0 的 Key 都这么回（electron/relay-quota-failure.ts）。
  keyInvalid: { sample: '模型查询失败，服务返回 401：无效的令牌' },
  noBalance: { sample: '账号余额或 API Key 额度不足，请充值后重试' },
  tooManyRequests: { sample: '星芒服务返回 429 Too Many Requests' },
  server: { sample: '星芒服务返回 500 Internal Server Error' },
  serviceUnavailable: { sample: '星芒服务返回 502 Bad Gateway' },
  timeout: { sample: '模型查询超时，请检查网络后重试' },
  // 更新替换正在跑的 CLI 时文件被锁，主进程（cli-process-probe.ts）把话说清楚；
  // npm 自己吐的 EBUSY 原文也走这条。
  toolRunning: { sample: 'Claude Code 更新失败：文件被占用，检测到 Claude Code 正在运行（2 个进程），请关闭其窗口后重试。' },
  installBlocked: { sample: 'Grok CLI 安装失败：安装文件已被隔离，请检查杀毒软件的隔离记录' },
  downloadTimeout: { sample: 'Codex CLI 安装失败：npm 官方源：request to registry 失败，reason: ETIMEDOUT' },
  // 主进程按 npm 的错误码写好的中文原因，错误码留在句尾（#1100 第1、3条）。
  downloadUnreachable: { sample: 'Codex CLI 安装失败：国内 npm 镜像：无法解析下载源地址（错误码 ENOTFOUND）' },
  downloadSourceError: { sample: 'Claude Code 安装失败：国内 npm 镜像：下载源出错（错误码 E503）' },
  // 主进程装之前到官方源核对安装清单那一步没连上（#1057 第5b条）。
  officialRegistryUnreachable: { sample: `Claude Code 安装失败：安装前需先在 npm 官方源核对安装清单，${officialRegistryUnreachableMarker}（错误码 ETIMEDOUT）。请在「设置 › 网络加速」中开启加速后重试。` },
  // config-files 认出工具的配置文件本身是链接时那句（#1100 第2条）。
  configLink: { sample: configLinkRefusalMessage('用户文件夹里的 .claude/settings.json', 'file'), target: 'config' },
  // config-files 写 Key 前的校验（safe-local-data）原话。
  folderRelocated: { sample: 'Provider 配置根目录不能经过符号链接或目录联接' },
  // 授权窗口点了「否」（node-runtime.ts 的 describeNodeInstallFailure 接上 windows-elevation.ts 那句，#1096）。
  elevationDeclined: { sample: 'Node.js 自动安装失败：已取消管理员授权，Node.js 安装未开始。重新点击安装即可再次授权。' },
  permission: { sample: 'Claude Code 安装失败：npm 官方源：EPERM: operation not permitted, rename' },
  // 同一句 EPERM，调用方说明写的是工具的配置文件时（已知29）。
  configPermission: { sample: "重新写入密钥 没有完成：EPERM: operation not permitted, rename '本机路径'", target: 'config' },
  // 主进程查出没权限是哪一种时那半句（config-files-context.ts 的 explainConfigWriteFailure，D15），经 account-source-switch 包一层。
  configAdminOwned: { sample: `Claude Code 改用当前账号未完成：${configWriteBlockerMessage('adminOwned', 'EACCES')}。已恢复到切换前的配置。`, target: 'config' },
  configReadOnly: { sample: `Codex CLI 改用当前账号未完成：${configWriteBlockerMessage('readOnly', 'EPERM')}。已恢复到切换前的配置。`, target: 'config' },
  diskFull: { sample: 'Claude Code 安装失败：npm 官方源：ENOSPC: no space left on device, write' },
  // 同一句磁盘满，写的是工具的配置文件时（#1100 第6条）。
  configDiskFull: { sample: "重新写入密钥 没有完成：ENOSPC: no space left on device, write '本机路径'", target: 'config' },
  // 同一句 EPERM / ENOSPC，导出存的是客户在保存框里选的位置时（D16）。
  exportPermission: { sample: "EPERM: operation not permitted, open '本机路径'", target: 'export' },
  exportDiskFull: { sample: 'ENOSPC: no space left on device, write', target: 'export' },
  certDate: { sample: '账号接口请求失败：net::ERR_CERT_DATE_INVALID' },
  tlsIntercepted: { sample: 'Codex CLI 安装失败：npm 官方源：request to https://registry.npmjs.org failed, reason: self signed certificate in certificate chain' },
  // 主进程（system-scan-service.ts 的 withToolCertificateHint）把说明接在 npm 原文后面。
  toolCertOutdatedNode: { sample: `Claude Code 安装失败：npm 官方源：SELF_SIGNED_CERT_IN_CHAIN。${toolCertificateMessages.outdatedNode}` },
  toolCertElevated: { sample: `Claude Code 安装失败：npm 官方源：SELF_SIGNED_CERT_IN_CHAIN。${toolCertificateMessages.elevated}` },
  updateIntegrity: { sample: 'Claude Code 更新失败：SHA-512 完整性校验不一致' },
  backupIntegrity: { sample: '备份文件已损坏或被篡改' },
  unsafeStorage: { sample: '本机不支持安全保存密码，已拒绝写入托管密钥。' },
  // 支付的两个终态不走这条路：pages-account.tsx 的 paymentTerminalPresentation
  // 已经按回跳结果给出更具体的说法，再用目录文案盖一层只会更含糊。
  paymentClosed: { unreachable: 'paymentTerminalPresentation 直接给终态文案' },
  paymentTimeout: { unreachable: 'paymentTerminalPresentation 直接给终态文案' },
  // 托盘在 Windows 与 macOS 上一直存在，没有对应的失败消息可认。
  noTray: { unreachable: '受支持的两个平台都有托盘' },
  unknown: { unreachable: '兜底格，由 operationFallbackActions 负责' },
}

describe('renderer-v2 operation error classification', () => {
  it('names a feature the status file switched off before any install, network or permission rule can claim it', () => {
    for (const message of [toolInstallOffMessage('Codex CLI'), toolLaunchOffMessage('Claude Code'), videoStudioOffMessage, accelerationOffMessage]) {
      expect(classifyOperationError(message)).toBe('featureSuspended')
    }
    expect(presentOperationError(toolInstallOffMessage('Codex 桌面端'))).toEqual({
      key: 'featureSuspended',
      title: '该功能已暂时停用',
      body: '我们已获知此问题，修复后将自动恢复，无需重新安装软件。',
      actions: [{ id: 'support', label: '联系客服' }],
    })
    // 经 IPC 过来带着通道名和错误类名，剥掉以后照样认得出。
    expect(presentOperationFailure(operationFailureFrom(new Error(`Error invoking remote method 'cli:install': RemoteFeatureOffError: ${toolInstallOffMessage('Codex CLI')}`), '安装 Codex CLI'))?.key).toBe('featureSuspended')
  })

  it('names the npm failures a user actually hits during a CLI install', () => {
    expect(classifyOperationError('Claude Code 安装失败：npm 官方源：EPERM: operation not permitted, rename')).toBe('permission')
    expect(classifyOperationError('Grok CLI 安装失败：EBUSY: resource busy or locked')).toBe('toolRunning')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：request to https://registry.npmjs.org failed, reason: ETIMEDOUT')).toBe('downloadTimeout')
  })

  it('sends a locked file to the running tool, not to the antivirus settings', () => {
    // 候选 5：更新/回滚要替换正在运行的 CLI 的文件，Windows 上那是文件锁。
    // 以前这几句都落在 installBlocked，标题是「安装被杀毒软件拦截」。
    for (const locked of [
      'Claude Code 安装失败：npm 官方源：EBUSY: resource busy or locked, rename',
      'Claude Code 更新失败：文件被占用，检测到 Claude Code 正在运行（2 个进程），请关闭其窗口后重试。',
      'Codex CLI 更新失败：文件被占用，Codex CLI 可能正在运行，请关闭正在使用它的窗口后重试。',
      '会话操作失败，会话文件正被其他程序占用；请关闭占用它的程序（如杀毒或备份软件）后重启本工具',
    ]) expect([locked, classifyOperationError(locked)]).toEqual([locked, 'toolRunning'])
    const hint = presentOperationError('Claude Code 更新失败：文件被占用，检测到 Claude Code 正在运行（2 个进程），请关闭其窗口后重试。')
    expect(hint?.title).toBe('工具正在运行')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }])
  })

  it('still names a real antivirus quarantine', () => {
    expect(classifyOperationError('Grok CLI 安装失败：安装文件已被隔离，请检查杀毒软件的隔离记录')).toBe('installBlocked')
    expect(classifyOperationError('Windows Defender 拦住了安装包')).toBe('installBlocked')
  })

  it('leaves a bare EPERM as a permission failure, since the raw text cannot tell the two apart', () => {
    // 主进程只有数到这个工具的进程才会写「文件被占用」（cli-process-probe.ts 的
    // describeOccupiedUpdateFailure）。没有那句话时不许替用户猜。
    expect(classifyOperationError('Claude Code 安装失败：npm 官方源：EPERM: operation not permitted, rename')).toBe('permission')
  })

  it('keeps a relay failure apart from a download failure', () => {
    expect(classifyOperationError('模型查询超时，请检查网络后重试')).toBe('timeout')
    expect(classifyOperationError('账号接口返回 401 Unauthorized')).toBe('sessionExpired')
    expect(classifyOperationError('模型查询失败，服务返回 403：令牌已失效')).toBe('keyInvalid')
  })

  it('names the history account backend running out of balance instead of showing the English sentence alone', () => {
    // 客户装着 CC Switch、点「改用当前账号」时撞上的原话：历史账号余额用完，查模型那一步就被拒了。
    const switchFailure = '改用当前账号未完成：模型查询失败，服务返回 403：Insufficient account balance。已恢复到切换前的配置。'
    expect(classifyOperationError(switchFailure, 'config')).toBe('noBalance')
    const hint = presentOperationError(switchFailure, 'config')
    expect(hint?.title).toBe('余额已用尽')
    expect(hint?.actions).toEqual([{ id: 'recharge', label: '立即充值' }])
    // 只带错误码的写法同样认得。
    expect(classifyOperationError('模型查询失败，服务返回 403：INSUFFICIENT_BALANCE')).toBe('noBalance')
  })

  it('tells a service outage apart from a broken key or an expired login', () => {
    // 盲点 1：维护、网关错误、CDN 的 52x 与上游渠道被自动禁用，以前分别落进
    // 「操作没有成功」「Key 失效 → 一键修复」，用户于是去重写 Key、找客服。
    for (const outage of [
      '当前分组 default 下对于模型 gpt-5 无可用渠道',
      '账号信息读取失败，服务返回 HTTP 503',
      '模型查询失败，服务返回 522',
      '星芒服务返回 526',
      'upstream answered 504 Gateway Timeout',
      'Service Unavailable',
    ]) expect([outage, classifyOperationError(outage)]).toEqual([outage, 'serviceUnavailable'])
    expect(classifyOperationError('服务返回 500 Internal Server Error')).toBe('server')
    // 主进程那句本身写着「服务暂时不可用」，不再另加标题；后面带的状态码原文
    // 不许把它猜成别的类别。
    const sentence = `${networkFailureMessages.serviceUnavailable}（HTTP 503）`
    expect(classifyOperationError(sentence)).toBe('serviceUnavailable')
    expect(presentOperationError(sentence)).toBeNull()
    const hint = presentOperationError('当前分组下无可用渠道')
    expect(hint?.title).toBe('服务暂时不可用')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }])
  })

  it('only promises the previous version is safe when the failure came from an update', () => {
    expect(classifyOperationError('Claude Code 更新失败：SHA-512 完整性校验不一致')).toBe('updateIntegrity')
    expect(classifyOperationError('npm 镜像的完整依赖图、版本或 SHA-512 与官方源不一致')).toBe('unknown')
  })

  it('leaves a failure it cannot name untouched rather than guessing', () => {
    expect(presentOperationError('请先准备 Node.js 运行环境，再安装命令行工具。')).toBeNull()
    expect(presentOperationError('   ')).toBeNull()
  })

  it('leaves the import file sentences alone instead of sending the user to close a tool', () => {
    // X-7：导入文件被占着时主进程那句已经说清下一步；配上「工具正在运行」的标题会叫人去关命令行工具。
    expect(presentOperationError('该文件暂时无法读取，可能已被其他程序打开。请关闭相关程序后再次点击「导入」。')).toBeNull()
    expect(presentOperationError('该文件并非由星芒导出或已损坏，未导入任何内容。')).toBeNull()
  })

  it('does not repeat wording the message already carries', () => {
    expect(presentOperationError('登录已过期，工具里已写入的 Key 还能用。')).toBeNull()
  })

  it('leaves the account table\'s finished sentences alone', () => {
    // features/auth/account-errors.ts already resolved these; a second heading
    // on top of a finished sentence reads as a bug.
    for (const resolved of [
      '服务暂时不可用，请稍后重试',
      '原密码错误，请重新输入',
      '该账号已被封禁，请联系客服',
      '用户名或密码错误',
      '这个账号还没设过密码，先点「找回密码」设一个',
    ]) expect(presentOperationError(resolved)).toBeNull()
  })

  it('hands back only the buttons this app can honour', () => {
    const hint = presentOperationError('Codex CLI 安装失败：下载 ETIMEDOUT')
    expect(hint?.title).toBe('下载超时')
    expect(hint?.body).toBe('下载未完成，已安装的工具不受影响。')
    // 以前是「换官方源重试」，可有时连不上的正是官方源（#1100 第3条）。
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'network', label: '检查网络' }])
  })

  // 下载源自己出错、连不上，不再借账号那边的「星芒服务器」「服务暂时不可用」，也不再一律说成「下载超时」（#1100 第3条）。
  it('blames the download source, not the Xingmang servers, when an install cannot fetch', () => {
    for (const sourceError of [
      'Claude Code 安装失败：npm 官方源：命令执行失败（退出码 1）：npm-cli.js（E500；500 Internal Server Error - GET https://registry.npmjs.org/x）',
      'Node.js 自动安装失败：下载安装包时下载源出错（错误码 HTTP 503）。请几分钟后点击「重试」。',
      'Grok CLI 更新失败：国内 npm 镜像：下载源出错（错误码 E502）',
    ]) expect([sourceError, classifyOperationError(sourceError)]).toEqual([sourceError, 'downloadSourceError'])
    const source = presentOperationError('Grok CLI 更新失败：国内 npm 镜像：下载源出错（错误码 E502）')
    expect(source).toMatchObject({ title: '下载源暂时异常', actions: [{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }] })

    for (const unreachable of [
      'Codex CLI 安装失败：国内 npm 镜像：无法解析下载源地址（错误码 ENOTFOUND）',
      'Claude Code 安装失败：npm 官方源：与下载源的连接已中断（错误码 ECONNRESET）',
      'Node.js 自动安装失败：下载安装包时网络不通（错误码 ECONNREFUSED）。请检查网络后点击「重试」。',
      // Grok 从 xAI 下不下来时主进程那一句（grok-installer.ts 的 grokDownloadFailedMessage，复查第 3 块 G1）。
      '无法下载 Grok 安装包，请检查网络后重试。',
    ]) expect([unreachable, classifyOperationError(unreachable)]).toEqual([unreachable, 'downloadUnreachable'])
    expect(presentOperationError('Codex CLI 安装失败：国内 npm 镜像：无法解析下载源地址（错误码 ENOTFOUND）')).toMatchObject({
      title: '无法连接下载源', actions: [{ id: 'retry', label: '重试' }, { id: 'network', label: '检查网络' }],
    })
    // 真的超时照旧是「下载超时」，主进程新写的那句也认得出、标题不再被原话吞掉。
    const timedOut = presentOperationError('Claude Code 安装失败：npm 官方源：下载长时间未完成，已超时中止（错误码 ETIMEDOUT）')
    expect(timedOut?.title).toBe('下载超时')

    // 登录、账号这些场合照旧。
    expect(classifyOperationError('星芒服务返回 500 Internal Server Error')).toBe('server')
    expect(classifyOperationError('星芒服务返回 502 Bad Gateway')).toBe('serviceUnavailable')
    expect(classifyOperationError('账号接口请求失败：getaddrinfo ENOTFOUND xm.solov.cc')).toBe('timeout')
  })

  it('tells an offline user to check the network and retry instead of promising the tools still work', () => {
    // 中转和账号是同一个站点：本机连不上网时装好的工具一样连不上中转，「照常能用」会把客户支去开一个也报错的工具。
    const hint = presentOperationError('账号接口请求失败：getaddrinfo ENOTFOUND xm.solov.cc')
    expect(hint?.title).toBe('网络连接失败')
    expect(hint?.body).toBe('已安装的工具不受影响。请检查网络后点击「重试」。')
    expect(hint?.actions).toContainEqual({ id: 'retry', label: '重试' })
  })

  it('points a full disk at the config file, not the install folder, when a config write fails', () => {
    const hint = presentOperationError("改用当前账号未完成：ENOSPC: no space left on device, write '本机路径'", 'config')
    expect(hint).toMatchObject({
      key: 'configDiskFull',
      title: '磁盘可用空间不足',
      body: '配置文件所在磁盘（通常为系统盘）空间不足，原设置未作修改。请清理部分空间后点击「重试」。',
      actions: [{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }],
    })
    expect(classifyOperationError('Claude Code 安装失败：npm 官方源：ENOSPC: no space left on device, write')).toBe('diskFull')
  })

  it('says the official npm registry is the only way through when the manifest check cannot connect', () => {
    const message = `Claude Code 安装失败：安装前需先在 npm 官方源核对安装清单，${officialRegistryUnreachableMarker}（错误码 ETIMEDOUT）。请在「设置 › 网络加速」中开启加速后重试。`
    expect(presentOperationError(message)).toMatchObject({
      key: 'officialRegistryUnreachable',
      title: '无法连接工具的官方下载站',
      body: '此步骤只能从官方下载站获取，国内下载站无法替代。已安装的工具不受影响。请按下方提示操作后点击「重试」。',
      actions: [{ id: 'retry', label: '重试' }, { id: 'network', label: '检查网络' }],
    })
  })

  // 「Key 失效」的「一键修复」以前落到「联系客服」：目录里写好了这颗按钮，表里没有
  // 它，用户读完「需要换一把 Key」只剩加客服微信这一条路。
  it('honours the one-click repair on an invalid key', () => {
    const hint = presentOperationError('模型查询失败，服务返回 403：令牌已失效')
    expect(hint?.title).toBe('密钥失效')
    expect(hint?.actions).toEqual([{ id: 'repair', label: '一键修复' }])
  })

  // #1095：查模型那一步回 401「无效的令牌」，以前被裸认的 401 说成「登录已过期，工具里已写入的 Key 还能用」，
  // 按钮叫人重新登录；Key 失效重新登录救不了，客户只能去找客服。
  it('calls a key the relay rejected a dead key, never an expired login', () => {
    for (const raw of [
      '模型查询失败，服务返回 401：无效的令牌',
      '模型查询失败，服务返回 401',
      'Claude Code 改用当前账号未完成：模型查询失败，服务返回 401：无效的令牌。已恢复到切换前的配置。',
      'Codex CLI 的 Key 没配上：模型查询失败，服务返回 401：无效的令牌 (request id: 2)',
      '模型查询失败，服务返回 403：API key 已过期',
    ]) {
      expect([raw, classifyOperationError(raw, 'config')]).toEqual([raw, 'keyInvalid'])
      const hint = presentOperationError(raw, 'config')
      expect(hint?.actions).toEqual([{ id: 'repair', label: '一键修复' }])
      expect(hint?.body).not.toMatch(/还能用/)
    }
    expect(presentOperationFailure({ message: '改用当前账号没有完成', detail: '模型查询失败，服务返回 401：无效的令牌', target: 'config' })?.key).toBe('keyInvalid')
  })

  it('keeps a key that hit its own limit away from top-up, waiting and login', () => {
    // 「按工具分账」设的上限用完了：充值、等几秒、重新登录都没用，目录里也没有对应的一条，原话自己说。
    for (const raw of [
      '模型查询失败，服务返回 403：令牌额度不足',
      '模型查询失败，服务返回 403：token quota is not enough, token remain quota: ＄0.001000, need quota: ＄0.050000',
      '模型查询失败，服务返回 429：API key 额度已用完',
      '模型查询失败，服务返回 401：该令牌额度已用尽 TokenStatusExhausted[sk-***]',
    ]) {
      expect([raw, classifyOperationError(raw)]).toEqual([raw, 'unknown'])
      expect(presentOperationError(raw)).toBeNull()
    }
    // 钱包没钱和 Key 失效照旧各归各的。
    expect(classifyOperationError('模型查询失败，服务返回 403：用户额度不足, 剩余额度: ＄0.000000')).toBe('noBalance')
  })

  it('still names an expired login when the account API says so in Chinese', () => {
    // new-api 的英文原话经 new-api-messages.ts 翻成中文后，不再带 401 和 Unauthorized。
    for (const raw of ['无权进行此操作，access token 无效', '无权进行此操作，未登录且未提供 access token', '访问令牌已过期', '账号接口返回 401 Unauthorized']) {
      expect([raw, classifyOperationError(raw)]).toEqual([raw, 'sessionExpired'])
      expect(presentOperationError(raw)?.actions).toEqual([{ id: 'relogin', label: '重新登录' }])
    }
  })

  it('treats a .NET UnauthorizedAccessException as a denied file, not an expired login', () => {
    const raw = "System.UnauthorizedAccessException: Access to the path '本机路径 is denied."
    expect(classifyOperationError(raw)).toBe('permission')
    expect(classifyOperationError(raw, 'config')).toBe('configPermission')
    expect(classifyOperationError("Access to the path '本机路径 is denied.", 'config')).toBe('configPermission')
  })

  it('sends a permission failure to retry, the directory and support, never to an elevated retry', () => {
    // A2 余项：这一类以前只有「以管理员身份重试」这一颗按钮，没有提权通道
    // 接得住它，于是整条落回「联系客服」。现在几颗按钮都是这个应用真做得到的事；
    // 「联系客服」是 D14 补上的：这一类客户自己最难处理。
    const hint = presentOperationError('安装失败：EACCES permission denied')
    expect(hint?.title).toBe('无法写入安装目录')
    expect(hint?.body).toBe('该文件夹不允许星芒写入，通常是被杀毒软件拦截。请点击「复制路径」查看具体文件夹，将其加入杀毒软件信任列表后点击「重试」；如仍失败，请点击「联系客服」。')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'copyPath', label: '复制路径' }, { id: 'support', label: '联系客服' }])
  })

  it('says the config file could not be written when the caller writes one, never the install directory', () => {
    // 已知29：改用当前账号、重新写入密钥 这些写的是配置文件，以前也叫人去看安装目录、复制安装目录的路径。
    const raw = "Claude Code 改用当前账号未完成：EPERM: operation not permitted, open '本机路径'"
    const hint = presentOperationError(raw, 'config')
    expect(hint?.key).toBe('configPermission')
    expect(hint?.title).toBe('无法写入配置文件')
    expect(hint?.body).toBe('通常是被安全软件拦截，或该文件正被其他程序占用。请关闭正在使用该工具的窗口后点击「重试」；如仍失败，请点击「联系客服」。')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }, { id: 'support', label: '联系客服' }])
    // 原话认不出、要看 detail 的那一种也一样。
    expect(presentOperationFailure({ message: '重新写入密钥 没有完成', detail: 'EACCES: permission denied', target: 'config' })?.key).toBe('configPermission')
    // 不说写的是什么时照旧（装工具、更新工具）。
    expect(presentOperationError(raw)?.title).toBe('无法写入安装目录')
    // 文件被占用、搬过的文件夹还是原来那几句；磁盘满换成说配置所在那块盘（#1100 第6条）。
    expect(classifyOperationError('写入失败：文件被占用', 'config')).toBe('toolRunning')
    expect(classifyOperationError('Provider 配置根目录不能经过符号链接或目录联接（EPERM）', 'config')).toBe('folderRelocated')
    expect(classifyOperationError('写入配置失败：ENOSPC', 'config')).toBe('configDiskFull')
    // 日志照旧落「反馈与客服」的运行日志：那里记得全。
    expect(operationLogSection({ message: raw, tool: 'claude' })).toBe('log')
  })

  it('tells an export that could not be saved to pick another folder, never the install directory', () => {
    // D16：导出到开了「受控文件夹访问」的桌面、写保护的 U 盘时，以前标题是「无法写入安装目录」；
    // 盘满时正文讲安装用的临时文件夹。导出存的是客户自己选的位置。
    const denied = "EPERM: operation not permitted, open '本机路径'"
    const permission = presentOperationError(denied, 'export')
    expect(permission?.key).toBe('exportPermission')
    // 红条上标题和正文用「，」连起来，就是 yoyo 批的那一句。
    expect(`${permission?.title}，${permission?.body}`).toBe('该位置不允许保存文件，请选择其他文件夹（如「下载」）后重新导出。')
    const full = presentOperationError('ENOSPC: no space left on device, write', 'export')
    expect(full?.key).toBe('exportDiskFull')
    expect(`${full?.title}，${full?.body}`).toBe('该磁盘空间已满，请清理部分空间或选择其他磁盘后重新导出。')
    // 导出失败上屏的是兜底句、原话在 detail 里（useOperation → ResultNotice），照样认得出。
    expect(presentOperationFailure({ message: '操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。', detail: 'EACCES: permission denied', target: 'export' })?.key).toBe('exportPermission')
    // 不说是导出时照旧（装工具、更新工具）。
    expect(presentOperationError(denied)?.title).toBe('无法写入安装目录')
    expect(presentOperationError('ENOSPC: no space left on device, write')?.title).toBe('磁盘可用空间不足')
    // 文件被占用、搬过的文件夹不归这两句。
    expect(classifyOperationError('EBUSY: resource busy or locked', 'export')).toBe('toolRunning')
    expect(classifyOperationError('聊天对话导出文件不能经过符号链接或目录联接', 'export')).toBe('folderRelocated')
  })

  it('gives the chat page the same two export sentences and nothing for other failures', () => {
    // 聊天页红条只有一行字，拿整句；认不出的交回 null，那边留「对话导出失败，请重试」。
    expect(exportFailureSentence({ message: '操作没有成功', detail: "EPERM: operation not permitted, open '本机路径'" })).toBe('该位置不允许保存文件，请选择其他文件夹（如「下载」）后重新导出。')
    expect(exportFailureSentence({ message: '操作没有成功', detail: 'ENOSPC: no space left on device, write' })).toBe('该磁盘空间已满，请清理部分空间或选择其他磁盘后重新导出。')
    expect(exportFailureSentence({ message: '聊天对话导出文件写入被系统占用，请稍后重试' })).toBeNull()
    expect(exportFailureSentence({ message: '操作没有成功', detail: 'EBUSY: resource busy or locked' })).toBeNull()
    expect(exportFailureSentence({ message: '' })).toBeNull()
    // 经 IPC 过来的原话（带通道名、本机路径）走 failureWithDetail 以后照样认得出。
    const viaIpc = new Error("Error invoking remote method 'chat-history:export-text': Error: EPERM: operation not permitted, open 'C:\\Users\\小王\\Desktop\\.周报.txt.3f401a29-0000-4000-8000-000000000000.tmp'")
    expect(exportFailureSentence(failureWithDetail(viaIpc))).toBe('该位置不允许保存文件，请选择其他文件夹（如「下载」）后重新导出。')
  })

  it('says which of the two known config write refusals it is instead of blaming security software (D15)', () => {
    // 权限和写失败.md PW-3、PW-4：设置文件夹归管理员、文件被设成只读，重试多少次都一样，以前也叫人关窗口重试。
    const adminOwned = `Claude Code 改用当前账号未完成：${configWriteBlockerMessage('adminOwned', 'EACCES')}。已恢复到切换前的配置。`
    const readOnly = `Codex CLI 切回官方账号未完成：${configWriteBlockerMessage('readOnly', 'EPERM')}。已恢复到切换前的配置。`
    const actions = [{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }, { id: 'support', label: '联系客服' }]
    expect(presentOperationError(adminOwned, 'config')).toEqual({
      key: 'configAdminOwned',
      title: '无法写入配置文件',
      body: '该工具的设置文件夹归管理员所有，通常是之前以管理员身份运行过该工具，星芒无法修改。请点击「复制给客服」，客服将指导您恢复。',
      actions,
    })
    expect(presentOperationError(readOnly, 'config')).toEqual({
      key: 'configReadOnly',
      title: '无法写入配置文件',
      body: '该文件已设为只读，星芒未作修改。如需写入，请先取消只读属性。',
      actions,
    })
    // 主进程只在写配置时这么说：调用方没说写的是配置（装工具时顺手写密钥）也照样认，不说成安装目录。
    expect(classifyOperationError(adminOwned)).toBe('configAdminOwned')
    expect(classifyOperationError(configWriteBlockerMessage('readOnly', 'EPERM'))).toBe('configReadOnly')
    expect(presentOperationFailure({ message: '重新写入密钥没有完成', detail: configWriteBlockerMessage('adminOwned', 'EACCES'), target: 'config' })?.key).toBe('configAdminOwned')
    // 没查出是哪一种的照旧是原来那句；自动恢复也没做成的照旧先叫人去备份迁移。
    expect(classifyOperationError("重新写入密钥 没有完成：EACCES: permission denied, open '本机路径'", 'config')).toBe('configPermission')
    expect(classifyOperationError(`改用当前账号未完成：${configWriteBlockerMessage('readOnly', 'EPERM')}。自动恢复也未完成（EPERM），请在「设置 › 备份迁移」中恢复切换前的备份。`, 'config')).toBe('switchUndoFailed')
  })

  it('treats exactly the home actions that rewrite a tool config as config writes', () => {
    for (const action of ['改用当前账号', '切回官方账号', '重新写入密钥', '修提醒设置', '重置为初始状态']) expect([action, operationTargetOf(action)]).toEqual([action, 'config'])
    for (const action of ['安装工具', '卸载工具', '退回工具版本', '保留当前配置', '打开工具', '准备环境']) expect([action, operationTargetOf(action)]).toEqual([action, undefined])
  })

  it('keeps 以管理员身份重试 out of the catalog and out of the honoured labels', () => {
    // 本程序按普通权限运行（0.1.12 起），提权重试等于换一套安装事务。目录里
    // 不该再出现它，表里也不该认它——这条钉住的是那个决定，不是当下的文案。
    expect(JSON.stringify(errors)).not.toContain('以管理员身份重试')
    expect(presentOperationError('安装失败：EACCES permission denied')?.actions
      .some((action) => action.label.includes('管理员'))).toBe(false)
  })

  it('offers 重置 Codex and then a restart between retry and support when the Codex window simply never appeared', () => {
    const hint = presentOperationError('Codex 桌面端未能打开：等待 45 秒，Codex 未能启动。请关闭所有 Codex 窗口后点击「重试」。如需确认是否为 Codex 自身问题，可在开始菜单中搜索「ChatGPT」并直接打开：如同样无法打开，则为 Codex 当前版本的问题，可等待微软商店更新，或先使用 Codex CLI；如开始菜单中可以打开而星芒中无法打开，请联系客服。')
    expect(hint?.key).toBe('codexDesktopNotStarted')
    // 这句里有「Codex 未能启动」，正是 Windows 起不来那一类的标题；只比自己那一类的标题，不能被它整个省掉。
    expect(hint?.title).toBe('Codex 打开失败')
    expect(hint?.actions).toEqual([
      { id: 'retry', label: '重试' },
      { id: 'resetCodexDesktop', label: '重置 Codex' },
      { id: 'restartComputer', label: '立即重启' },
      { id: 'support', label: '联系客服' },
    ])
    expect(hint?.body).toContain('重置 Codex')
    expect(hint?.body).toContain('「立即重启」')
  })

  it('puts the restart first and drops 重置 Codex when Windows itself could not start an installed Codex', () => {
    const message = `Codex 桌面端未能打开：${codexDesktopActivationBrokenSentence(38)}`
    expect(message).toBe('Codex 桌面端未能打开：Codex 已安装，但 Windows 未能启动它，等待 38 秒仍未检测到 Codex 运行。重启电脑后通常可以恢复。')
    const hint = presentOperationError(message)
    expect(hint?.key).toBe('codexDesktopActivationBroken')
    expect(hint?.title).toBe('Codex 未能启动')
    expect(hint?.actions).toEqual([
      { id: 'restartComputer', label: '立即重启' },
      { id: 'retry', label: '重试' },
      { id: 'support', label: '联系客服' },
    ])
    // 该说的那半句在，不在的是重置：重装都救不了它，重置只会白白清掉 Codex 的登录。
    expect(hint?.actions.some((action) => action.id === 'resetCodexDesktop')).toBe(false)
    // 认这一类靠的是 Windows 那半句，不是秒数；没计时的那一版照样认得出。
    expect(presentOperationError(`Codex 桌面端未能打开：${codexDesktopActivationBrokenSentence()}`)?.key).toBe('codexDesktopActivationBroken')
  })

  it('sends the customer to the network, not to a reset or a restart, when Windows could not verify Codex online', () => {
    const message = `Codex 桌面端未能打开：${codexDesktopActivationOfflineSentence(58)}`
    expect(message).toBe('Codex 桌面端未能打开：Windows 打开 Codex 前需要联网向微软验证，本次验证超时，等待 58 秒仍未检测到 Codex 运行。网络恢复后重新打开即可。')
    const hint = presentOperationError(message)
    expect(hint?.key).toBe('codexDesktopActivationOffline')
    expect(hint?.title).toBe('网络不稳定，Codex 未能启动')
    expect(hint?.actions).toEqual([
      { id: 'retry', label: '重试' },
      { id: 'network', label: '检查网络' },
      { id: 'support', label: '联系客服' },
    ])
    // 重置清掉的是 Codex 的登录，重启要客户放下手里的活，两样都换不来网络。
    expect(hint?.actions.some((action) => action.id === 'resetCodexDesktop' || action.id === 'restartComputer')).toBe(false)
    expect(presentOperationError(`Codex 桌面端未能打开：${codexDesktopActivationOfflineSentence()}`)?.key).toBe('codexDesktopActivationOffline')
  })

  it('asks for Windows Update to be turned on once, with only retry and support, when it blocked the first launch', () => {
    const message = `Codex 桌面端未能打开：${codexDesktopWindowsUpdateBlockedSentence(62)}`
    expect(message).toBe('Codex 桌面端未能打开：本机的 Windows 更新服务无法启动，Codex 首次启动所需的验证未能完成，等待 62 秒仍未检测到 Codex 运行。临时开启 Windows 更新并成功打开一次 Codex 后，可重新关闭更新。')
    const hint = presentOperationError(message)
    expect(hint?.key).toBe('codexDesktopWindowsUpdateBlocked')
    expect(hint?.title).toBe('Windows 更新已关闭，Codex 未能启动')
    expect(hint?.body).toBe('Codex 首次启动时需要借助 Windows 更新服务向微软完成验证。本机的 Windows 更新服务当前无法启动，因此 Codex 未能打开，无需重新安装或重置 Codex。请临时开启 Windows 更新，成功打开一次 Codex 后即可重新关闭。如 Windows 更新由技术人员关闭，请联系相关人员协助开启；也可点击「联系客服」并将下方提示发送给客服。')
    expect(hint?.actions).toEqual([
      { id: 'retry', label: '重试' },
      { id: 'support', label: '联系客服' },
    ])
    // 重置只会清掉 Codex 的登录，重启换不来更新服务，系统设置里也不一定开得了（那台是改了文件夹权限）。
    expect(hint?.actions.some((action) => action.id === 'resetCodexDesktop' || action.id === 'restartComputer')).toBe(false)
    expect(presentOperationError(`Codex 桌面端未能打开：${codexDesktopWindowsUpdateBlockedSentence()}`)?.key).toBe('codexDesktopWindowsUpdateBlocked')
  })

  it('offers the command-line Codex when the installed desktop version is known not to start', () => {
    const message = `Codex 桌面端未能打开：等待 51 秒，Codex 未成功启动。${codexDesktopKnownIssueLaunchSentence('26.924.2738.0')}`
    const hint = presentOperationError(message)
    expect(hint?.key).toBe('codexDesktopKnownIssue')
    expect(hint?.actions).toEqual([
      { id: 'retry', label: '重试' },
      { id: 'useCodexCli', label: '改用 Codex CLI' },
      { id: 'support', label: '联系客服' },
    ])
    // 没带那半句的照旧按普通「没能打开」处理。
    expect(presentOperationError('Codex 桌面端未能打开：等待 45 秒，Codex 未成功启动。')?.key).toBe('codexDesktopNotStarted')
  })

  it('gives every Codex Desktop install failure a retry, the Microsoft Store, the log and support', () => {
    // 这几句里有「连不上」「Windows 拒绝了这次安装」，不能被 timeout、permission 抢走。
    for (const reason of Object.keys(codexDesktopInstallFailureReasons) as CodexDesktopInstallFailureReason[]) {
      if (reason === 'unsupported' || reason === 'firewallOff') continue
      for (const storeTried of [true, false]) {
        const message = buildCodexDesktopInstallFailureMessage(reason, { storeTried, updating: storeTried })
        const hint = presentOperationError(message)
        expect([message, hint?.key]).toEqual([message, 'codexDesktopInstallFailed'])
        expect(hint?.actions).toEqual([
          { id: 'retry', label: '重试' },
          { id: 'openStore', label: '前往微软商店安装' },
          { id: 'log', label: '查看日志' },
          { id: 'support', label: '联系客服' },
        ])
        // 「查看日志」要落到运行日志：原话（SHA-256、退出码）只记在那里。
        expect(operationLogSection({ message, tool: 'codexDesktop' })).toBe('log')
      }
    }
  })

  it('offers no Microsoft Store button on a computer that has no store', () => {
    for (const reason of Object.keys(codexDesktopInstallFailureReasons) as CodexDesktopInstallFailureReason[]) {
      if (reason === 'unsupported' || reason === 'firewallOff') continue
      const message = buildCodexDesktopInstallFailureMessage(reason, { storeTried: false, storeUnavailable: true, updating: false })
      const hint = presentOperationError(message)
      expect([message, hint?.key]).toEqual([message, 'codexDesktopInstallNoStore'])
      expect(hint?.actions.map((action) => action.id)).toEqual(['retry', 'log', 'support'])
      expect(JSON.stringify(hint)).not.toContain('前往微软商店安装')
      expect(operationLogSection({ message, tool: 'codexDesktop' })).toBe('log')
    }
  })

  it('offers neither a retry nor the store when the Windows Firewall service is stopped', () => {
    // 哪一路装都卡在登记防火墙规则那一步：重试、去商店都是白点，出口只有日志和客服。
    for (const [storeTried, storeUnavailable, updating] of [[true, false, true], [false, true, false], [false, false, false]]) {
      const message = buildCodexDesktopInstallFailureMessage('firewallOff', { storeTried, storeUnavailable, updating })
      const hint = presentOperationError(message)
      expect([message, hint?.key]).toEqual([message, 'codexDesktopFirewallOff'])
      expect(hint?.actions.map((action) => action.id)).toEqual(['log', 'support'])
      expect(operationLogSection({ message, tool: 'codexDesktop' })).toBe('log')
    }
  })

  it('offers neither a retry nor the store when Windows is too old for Codex Desktop', () => {
    for (const [storeTried, storeUnavailable] of [[true, false], [false, true], [false, false]]) {
      const message = buildCodexDesktopInstallFailureMessage('unsupported', { storeTried, storeUnavailable, updating: false })
      const hint = presentOperationError(message)
      expect([message, hint?.key]).toEqual([message, 'codexDesktopTooOld'])
      expect(hint?.actions.map((action) => action.id)).toEqual(['log', 'support'])
    }
  })

  it('gives every failed Windows Claude Desktop install a retry, the offline packages first, the Claude site second, the log and support', () => {
    // 这几句里有「连不上」「Windows 拒绝了这次安装」，不能被 timeout、permission 抢走。
    for (const reason of Object.keys(claudeDesktopInstallFailureReasons) as ClaudeDesktopInstallFailureReason[]) {
      for (const wingetTried of [true, false]) {
        const message = buildClaudeDesktopInstallFailureMessage(reason, { wingetTried })
        const hint = presentOperationError(message)
        expect([message, hint?.key]).toEqual([message, 'claudeDesktopInstallFailed'])
        expect(hint?.actions).toEqual([
          { id: 'retry', label: '重试' },
          { id: 'claudeDesktopOfflinePackages', label: '下载离线安装包' },
          { id: 'claudeDesktopDownload', label: '前往 Claude 官网' },
          { id: 'log', label: '查看日志' },
          { id: 'support', label: '联系客服' },
        ])
        // 正文点名的那颗按钮得真的在（D64 以前点名的是「去官网下载」）。
        expect(hint?.body).toBe('请先点击「重试」；如仍失败，请点击「下载离线安装包」，安装完成后回到星芒点击「重新检测」。')
        // 原话（签名、HTTP 状态码）只记在运行日志里。
        expect(operationLogSection({ message, tool: 'claudeDesktop' })).toBe('log')
      }
    }
    // 授权、磁盘这几句各有自己的下一步，主进程原样放行，这里也不归到这一类。
    expect(classifyOperationError('Claude Desktop 安装失败：C 盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理 C 盘再试')).toBe('diskFull')
    expect(classifyOperationError('已取消管理员授权，Claude Desktop 安装未开始。重新点击安装即可再次授权。')).not.toBe('claudeDesktopInstallFailed')
  })

  // 以前认不出，一长串原话配「操作未完成」，没有下一步（#1096）。下一步在原话后半截（按账号类型写好的），
  // 所以标题、正文只说「没装、什么都没改，照下面这句话做」，原话照旧在下面。
  it('gives a declined or missing administrator approval its own title and keeps the sentence underneath', () => {
    const standardAdvice = '此 Windows 账号没有管理员权限，无法完成安装。请先使用管理员账号登录 Windows，并在星芒中完成 Node.js 的安装，安装后本机所有 Windows 账号均可使用；随后切换回此账号并点击「重试」。公司或学校的电脑请联系 IT 协助。'
    for (const message of [
      'Node.js 自动安装失败：已取消管理员授权，Node.js 安装未开始。重新点击安装即可再次授权。',
      `Node.js 自动安装失败：已取消管理员授权，Node.js 安装未开始。${standardAdvice}`,
      `Node.js 自动安装失败：未获得管理员权限，Node.js 安装已停止。${standardAdvice}`,
      'Node.js 自动安装失败：未获得管理员权限，Node.js 安装已停止。请在弹出的授权窗口中点击「是」；如本机登录的是普通账号，请先使用管理员账号登录 Windows 完成安装，安装后本机所有 Windows 账号均可使用。',
      // 装工具时先装 Node.js（runtime-readiness.ts 的 runtimeInstallFailureMessage）。
      `Node.js 运行环境安装失败，Claude Code 尚未开始安装。Node.js 自动安装失败：已取消管理员授权，Node.js 安装未开始。${standardAdvice}`,
      // 主进程以前那句短的（msiexec 自己报 1602）。
      'Node.js 自动安装失败：已取消管理员授权，Node.js 尚未安装。',
      // 桌面端装不上时主进程原样放行的那两句（codex-desktop-install-failure.ts、claude-desktop-install-failure.ts）。
      '已取消管理员授权，Codex 桌面端安装未开始。重新点击安装即可再次授权。',
      `未获得管理员权限，Claude Desktop 安装已停止。${standardAdvice}`,
    ]) {
      const hint = presentOperationError(message)
      expect([message, hint?.key]).toEqual([message, 'elevationDeclined'])
      expect(hint?.title).toBe('未获得管理员授权')
      expect(hint?.body).toBe('本次未安装，本机未作任何修改。请按下方提示操作后点击「重试」；如仍失败，请点击「联系客服」。')
      expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'support', label: '联系客服' }])
    }
  })

  it('puts a failed Claude Desktop install on screen without the class name Electron adds to the rejection', () => {
    const message = buildClaudeDesktopInstallFailureMessage('damaged', { wingetTried: true })
    const failure = operationFailureFrom(new Error(`Error invoking remote method 'external-clients:install': Error: ${message}`), '安装客户端')
    expect(failure).toEqual({ message })
    expect(presentOperationError(failure.message)?.key).toBe('claudeDesktopInstallFailed')
  })

  it('gives every failed one-click Mac desktop install a retry and the install guide, ahead of the network rules', () => {
    // 「检查网络」那一句不能被 timeout 抢走：那边没有「查看安装指南」这条出路。
    for (const message of [
      macosDesktopDownloadFailedMessage('OpenCode'),
      macosDesktopNotOfficialMessage,
      macosDesktopNameTakenMessage('OpenCode'),
      macosDesktopInstallFailedMessage('OpenCode'),
      macosDesktopDownloadFailedMessage('Claude Desktop'),
      macosDesktopDownloadFailedMessage('Codex 桌面端'),
      macosDesktopInstallFailedMessage('Codex 桌面端'),
      macosDesktopNameTakenMessage('ChatGPT'),
      macosLegacyChatgptMessage,
    ]) {
      const hint = presentOperationError(message)
      expect([message, hint?.key]).toEqual([message, 'macDesktopInstallFailed'])
      expect(hint?.actions).toEqual([
        { id: 'retry', label: '重试' },
        { id: 'installGuide', label: '查看安装指南' },
        { id: 'log', label: '查看日志' },
        { id: 'support', label: '联系客服' },
      ])
      // 原因原话只记在运行日志里。
      expect(operationLogSection({ message })).toBe('log')
    }
    // 磁盘不够还是「磁盘可用空间不足」那一类，不归到这里：装之前查出来的、装到一半写满的都一样。
    expect(classifyOperationError('OpenCode 安装失败：磁盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理磁盘再试')).toBe('diskFull')
    expect(classifyOperationError(macosDesktopDiskFullMessage('OpenCode'))).toBe('diskFull')
  })

  it('puts a failed Mac desktop install on screen without the class name Electron adds to the rejection', () => {
    // Electron 把主进程的拒绝写成「Error invoking remote method '通道': 类名: 原话」。
    const message = macosDesktopDownloadFailedMessage('OpenCode')
    const rejected = new Error(`Error invoking remote method 'external-clients:install': ${macosDesktopInstallErrorName}: ${message}`)
    const failure = operationFailureFrom(rejected, '安装客户端')
    expect(failure).toEqual({ message })
    expect(presentOperationError(failure.message)?.key).toBe('macDesktopInstallFailed')
  })

  it('gives a failed Codex desktop install on a Mac the install guide, never the Microsoft Store', () => {
    const message = macosDesktopDownloadFailedMessage('Codex 桌面端')
    expect(message).toBe('Codex 桌面端下载失败，请检查网络后再次点击「安装」。')
    const rejected = new Error(`Error invoking remote method 'desktop:install-codex': ${macosDesktopInstallErrorName}: ${message}`)
    const failure = operationFailureFrom(rejected, '安装 Codex 桌面端')
    expect(failure).toEqual({ message })
    expect(presentOperationError(failure.message)?.key).toBe('macDesktopInstallFailed')
    expect(presentOperationError(macosDesktopSystemTooOldMessage('Codex 桌面端', '14.0'))?.key).toBe('macDesktopTooOld')
  })

  it('puts a failed Codex desktop install on screen without its class name, which does not end in Error', () => {
    const message = buildCodexDesktopInstallFailureMessage('unreachable', { storeTried: true, updating: false })
    const rejected = new Error(`Error invoking remote method 'desktop:install-codex': CodexDesktopInstallFailure: ${message}`)
    const failure = operationFailureFrom(rejected, '安装 Codex 桌面端')
    expect(failure).toEqual({ message })
    expect(presentOperationError(failure.message)?.key).toBe('codexDesktopInstallFailed')
  })

  it('offers neither a retry nor the install guide when the Mac is too old for the app', () => {
    const hint = presentOperationError(macosDesktopSystemTooOldMessage('OpenCode', '13.0'))
    expect(hint?.key).toBe('macDesktopTooOld')
    expect(hint?.actions.map((action) => action.id)).toEqual(['log', 'support'])
  })

  it('sends a relocated folder to the check page instead of blaming permissions', () => {
    // 同一句里带着 EPERM 也不能被 permission 抢走：改权限、关杀毒都修不好它。
    const hint = presentOperationError('写入失败：应用设置目录不能经过符号链接或目录联接（EPERM）')
    expect(hint?.key).toBe('folderRelocated')
    expect(hint?.actions).toEqual([{ id: 'network', label: '打开检查页' }, { id: 'support', label: '联系客服' }])
  })

  it('tells a dotfiles-linked config apart from a relocated folder and keeps where it sits on screen', () => {
    for (const [location, kind] of [['用户文件夹里的 .claude\\settings.json', 'file'], ['用户文件夹里的 .codex/config.toml', 'file'], ['config.toml', 'file'], ['用户文件夹里的 .claude', 'folder']] as const) {
      const message = configLinkRefusalMessage(location, kind)
      const failure = operationFailureFrom(new Error(`Error invoking remote method 'config:save': Error: ${message}`), '改用当前账号')
      // 位置躲得过脱敏，原样上屏；主进程那句已经写明换成什么，错误框只配标题和按钮。
      expect(failure.message).toBe(message)
      const hint = presentOperationFailure({ ...failure, target: 'config' })
      expect(hint?.key).toBe('configLink')
      expect(hint?.title).toBe('配置文件为链接')
      expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'support', label: '联系客服' }])
    }
    // 文件夹被搬走（联接、整个工具文件夹被链走）照旧说「文件夹已被移动」。
    expect(classifyOperationError('配置路径不能经过符号链接或目录联接', 'config')).toBe('folderRelocated')
  })

  it('sends a failed undo to the backups action whether the message is current or left by an older version', () => {
    // 现在的说法，加上旧版和旧日志里的两种（「没有完成」、叫人去「备份」）。
    for (const message of [
      '改用当前账号未完成：写入失败 EPERM。自动恢复也未完成（EPERM），请在「设置 › 备份迁移」中恢复切换前的备份。',
      '改用当前账号没有完成：写入失败 EPERM。自动恢复也没有完成（EPERM），请到「设置 › 备份迁移」里恢复切换前那一份。',
      '改用当前账号没有完成：写入失败 EPERM。自动恢复也没有完成（EPERM），请到「备份」里恢复切换前那一份。',
    ]) {
      const hint = presentOperationError(message)
      expect(hint?.key).toBe('switchUndoFailed')
      expect(hint?.actions).toEqual([{ id: 'backups', label: '前往备份迁移' }, { id: 'support', label: '联系客服' }])
    }
  })

  it('offers retry, 复制路径 and support on the antivirus block', () => {
    const hint = presentOperationError('Grok CLI 安装失败：安装文件已被隔离，请检查杀毒软件的隔离记录')
    expect(hint?.body).toBe('请打开杀毒软件，在「隔离区」或「恢复区」中恢复星芒后点击「重试」；如需协助，请点击「联系客服」。')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'copyPath', label: '复制路径' }, { id: 'support', label: '联系客服' }])
  })

  it('accounts for every catalog entry, either with a real message or a reason it cannot be reached', () => {
    expect(Object.keys(catalogCoverage).sort()).toEqual(Object.keys(errors).sort())
    for (const [key, coverage] of Object.entries(catalogCoverage)) {
      if ('sample' in coverage) expect([key, classifyOperationError(coverage.sample, coverage.target)]).toEqual([key, key])
      else expect(coverage.unreachable.length).toBeGreaterThan(0)
    }
  })

  it('names the restore failure with the wording backups.ts actually throws', () => {
    const hint = presentOperationError('恢复备份失败：备份文件已损坏或被篡改')
    expect(hint?.title).toBe('备份文件校验失败')
    expect(hint?.body).toBe('未做任何改动。')
  })

  it('tells the user this machine has no keyring rather than blaming permissions', () => {
    // safe-storage-backend.ts 现在的说法，和老版本主进程的说法都要认得。
    for (const message of [
      '本机不支持安全保存密码，已拒绝写入已保存的账号。',
      '这台电脑没法安全保存密码，已拒绝写入已保存的账号。',
      '当前系统没有可用的密钥环，安全存储只能以明文保存，已拒绝写入已保存的账号。请先启用系统凭据服务后重试。',
    ]) {
      const hint = presentOperationError(message)
      expect(hint?.key).toBe('unsafeStorage')
      expect(hint?.title).toBe('本机无法安全保存密码')
    }
  })

  it('never reassures when the backend says the rollback failed too', () => {
    // cli-install-service.ts 的 ManagedNpmRollbackError。套上「当前版本不受影响」
    // 正好是反的：旧版本已经没了。
    expect(presentOperationError('托管 npm 更新失败，且旧版本回滚失败：SHA-512 完整性校验不一致')).toBeNull()
    expect(presentOperationError('托管 npm 更新失败，且旧版本回滚失败：EPERM: operation not permitted')).toBeNull()
    // 「恢复备份失败」不是撤回没做成，照常归类。
    expect(presentOperationError('恢复备份失败：备份文件已损坏或被篡改')).not.toBeNull()
  })

  // 候选 4：这两句以前一句落 unknown「操作没有成功」，一句被 timeout 的「网络」
  // 一词吞掉成「无法连接星芒服务器」，用户于是去检查一个本来就通的网络。
  it('names a full disk instead of sending the user to customer support', () => {
    for (const full of [
      'Claude Code 安装失败：npm 官方源：ENOSPC: no space left on device, write',
      'Grok CLI 更新失败：ENOSPC',
      '写入配置失败：磁盘空间不足',
      'Codex CLI 安装失败：There is not enough space on the disk.',
    ]) expect([full, classifyOperationError(full)]).toEqual([full, 'diskFull'])
    const hint = presentOperationError('Claude Code 安装失败：npm 官方源：ENOSPC: no space left on device, write')
    expect(hint?.title).toBe('磁盘可用空间不足')
    expect(hint?.actions).toEqual([{ id: 'copyPath', label: '复制路径' }, { id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }])
  })

  // #1157 第 13 条：装之前查盘那句在 Windows 上写出盘符，不再带「磁盘」两个字。
  // 句子照 electron/disk-space.test.ts 钉住的原样抄。
  it('files the pre-install disk check under 磁盘可用空间不足 whichever drive it names', () => {
    for (const shortfall of [
      'C 盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理 C 盘再试',
      'D 盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理 D 盘再试',
      '磁盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理磁盘再试',
    ]) {
      for (const subject of ['Claude Code 安装失败', 'Claude Desktop 安装失败', 'Codex 桌面端安装失败', 'OpenCode 安装失败']) {
        const message = `${subject}：${shortfall}`
        expect([message, presentOperationError(message)?.key]).toEqual([message, 'diskFull'])
      }
    }
    expect(errors.diskFull.body).toBe('安装时文件会先下载到系统盘的临时文件夹，再安装到安装目录，两处所在磁盘均需留出空间，请清理后重试。')
  })

  // Q13：主进程以前只交出「命令执行失败（退出码 1）：node」，上面那几条分类一条
  // 都命中不了。这里钉的是主进程 describeNpmCommandFailure 现在真正拼出来的句子。
  it('classifies the install failures the main process now spells out from npm stderr', () => {
    expect(classifyOperationError('Claude Code 安装失败：国内 npm 镜像：命令执行失败（退出码 1）：node（ENOSPC；nospc ENOSPC: no space left on device, write）')).toBe('diskFull')
    expect(classifyOperationError('Codex CLI 安装失败：国内 npm 镜像：命令执行失败（退出码 1）：node（EPERM；Error: EPERM: operation not permitted, rename）')).toBe('permission')
    expect(classifyOperationError('Grok CLI 安装失败：国内 npm 镜像：命令执行失败（退出码 1）：node（ETIMEDOUT；network request to https://registry.npmmirror.com/x failed, reason: connect ETIMEDOUT）')).toBe('downloadTimeout')
    expect(classifyOperationError('Claude Code 安装失败：npm 官方源：下载超时，长时间没有完成，已中止')).toBe('downloadTimeout')
  })

  it('names a replaced certificate instead of blaming the network', () => {
    for (const intercepted of [
      'Codex CLI 安装失败：npm 官方源：request to https://registry.npmjs.org failed, reason: self signed certificate in certificate chain',
      'Grok CLI 安装失败：unable to get local issuer certificate',
      '账号接口请求失败：UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      '检查网络时出错：net::ERR_CERT_AUTHORITY_INVALID',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      // 主进程自己写好的那句中文同样归这一类：两边口径是同一份表，不是各写各的。
      `重新写入密钥 没有完成：${networkFailureMessages.tls}`,
    ]) expect([intercepted, classifyOperationError(intercepted)]).toEqual([intercepted, 'tlsIntercepted'])
    const hint = presentOperationError('Grok CLI 安装失败：unable to get local issuer certificate')
    expect(hint?.title).toBe('连接被网络拦截')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }])
  })

  // 主进程按 npm 原因表写好的句子（#1100 第1条）：码留在句尾，认得出的照旧配目录那一类，整句自己说清下一步的不配。
  it('reads the Chinese npm sentences by the codes left at the end', () => {
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：磁盘空间不足（错误码 ENOSPC）。')).toBe('diskFull')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：安装目录拒绝访问（错误码 EPERM）。')).toBe('permission')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：文件被占用（错误码 EBUSY）。')).toBe('toolRunning')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：下载长时间未完成，已超时中止。')).toBe('downloadTimeout')
    expect(presentOperationError('Codex CLI 安装失败：npm 官方源：下载长时间未完成，已超时中止。')?.title).toBe('下载超时')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：无法解析下载源地址（错误码 ENOTFOUND）。')).toBe('downloadUnreachable')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：与下载源的连接已中断（错误码 ECONNRESET）。')).toBe('downloadUnreachable')
    expect(classifyOperationError('Codex CLI 安装失败：国内 npm 镜像：下载源出错（错误码 E503）。')).toBe('downloadSourceError')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：安全证书未通过校验（错误码 SELF_SIGNED_CERT_IN_CHAIN）。')).toBe('tlsIntercepted')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：安全证书未通过校验（错误码 CERT_HAS_EXPIRED）。')).toBe('certDate')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：下载长时间未完成，已超时中止；国内 npm 镜像：未找到要安装的版本（错误码 ETIMEDOUT、E404）。请稍后点击「重试」；如持续出现，请联系客服。')).toBe('downloadTimeout')
    for (const message of [
      'Codex CLI 安装失败：npm 官方源：下载源拒绝了本次下载（错误码 E403）。请更换网络后点击「重试」；如持续出现，请联系客服。',
      'Codex CLI 安装失败：npm 官方源：下载的文件未通过校验，已丢弃（错误码 EINTEGRITY）。请点击「重试」；如持续出现，请更换网络。',
      'Codex CLI 安装失败：npm 官方源：要安装的版本与其依赖组件不匹配（错误码 ERESOLVE）。请稍后点击「重试」；如持续出现，请联系客服。',
    ]) expect([message, presentOperationError(message)]).toEqual([message, null])
  })

  // 网络把握手掐断不是证书被换了（#1060）：和连接被重置一样落到连不上那几张卡片。
  it('reads a handshake the network cut as a failed connection, not a replaced certificate', () => {
    expect(classifyOperationError('检查网络时出错：net::ERR_SSL_PROTOCOL_ERROR')).toBe('timeout')
    expect(classifyOperationError('账号接口请求失败：net::ERR_QUIC_HANDSHAKE_FAILED')).toBe('timeout')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：npm error code ERR_SSL_WRONG_VERSION_NUMBER')).toBe('downloadUnreachable')
    // OpenSSL 原文里的十六进制串不能被按状态码认的那几条抢走。
    expect(classifyOperationError('Grok CLI 安装失败：ERR_SSL_WRONG_VERSION_NUMBER 40C7B5F8E5240000:error:0A00010B:SSL routines')).toBe('downloadUnreachable')
    expect(classifyOperationError(`重新写入密钥 没有完成：${networkFailureMessages.refused}`)).toBe('timeout')
    // 证书真对不上的照旧是「连接被网络拦截」。
    expect(classifyOperationError("账号接口请求失败：Error [ERR_TLS_CERT_ALTNAME_INVALID]: Hostname/IP does not match certificate's altnames")).toBe('tlsIntercepted')
  })

  it('tells an outdated Node.js or an elevated app apart from a certificate the machine itself rejects', () => {
    const raw = 'Claude Code 安装失败：npm 官方源：request to https://registry.npmjs.org failed, reason: self signed certificate in certificate chain'
    const outdated = presentOperationError(`${raw}。${toolCertificateMessages.outdatedNode}`)
    expect(outdated?.key).toBe('toolCertOutdatedNode')
    expect(outdated?.body).toContain('Node.js')
    expect(outdated?.body).not.toMatch(/换一个网络|更换网络/)
    const elevated = presentOperationError(`${raw}。${toolCertificateMessages.elevated}`)
    expect(elevated?.key).toBe('toolCertElevated')
    expect(elevated?.body).toContain('正常打开')
    // 没有主进程那句说明时，仍是「这台电脑也不认」的那条。
    expect(presentOperationError(raw)?.key).toBe('tlsIntercepted')
    expect(errors.tlsIntercepted.body).toContain('网络管理员')
  })

  it('blames the system clock when the certificate dates do not line up', () => {
    for (const dated of [
      '账号接口请求失败：net::ERR_CERT_DATE_INVALID',
      'Claude Code 安装失败：npm 官方源：request to https://registry.npmjs.org failed, reason: certificate has expired',
      'CERT_NOT_YET_VALID',
      // 主进程自己写好的那句中文同样归这一类（同 tlsIntercepted，口径只有一份）。
      `重新写入密钥 没有完成：${networkFailureMessages.certDate}`,
    ]) expect([dated, classifyOperationError(dated)]).toEqual([dated, 'certDate'])
    const hint = presentOperationError('账号接口请求失败：net::ERR_CERT_DATE_INVALID')
    expect(hint?.title).toBe('证书日期校验失败')
    expect(hint?.body).toContain('系统时间')
    expect(hint?.actions).toEqual([{ id: 'retry', label: '重试' }, { id: 'log', label: '查看日志' }])
  })

  it('leaves the neighbouring classes exactly where they were', () => {
    // 两条新规则都排在 permission 之前，所以这两句是「有没有顺手改掉别的分类」的哨兵。
    expect(classifyOperationError('Claude Code 安装失败：npm 官方源：EPERM: operation not permitted, rename')).toBe('permission')
    expect(classifyOperationError('Grok CLI 安装失败：EBUSY: resource busy or locked')).toBe('toolRunning')
    expect(classifyOperationError('Codex CLI 安装失败：npm 官方源：request to registry 失败，reason: ETIMEDOUT')).toBe('downloadTimeout')
  })

  // 候选 8：以前一律跳「安装卸载」页，连接检查失败的用户点开的是一张空的安装日志卡。
  describe('where 「查看日志」 lands', () => {
    it('sends a failure that never touched an install to the runtime log', () => {
      for (const message of [
        '连接检查失败：net::ERR_CERT_AUTHORITY_INVALID',
        '重新写入密钥 没有完成：账号接口返回 401 Unauthorized',
        '打开工具没有完成：找不到可用的终端',
      ]) expect([message, operationLogSection({ message })]).toEqual([message, 'log'])
    })

    it('keeps the environment failures on the runtime log even when they happened during an install', () => {
      for (const message of [
        'Claude Code 安装失败：npm 官方源：EPERM: operation not permitted, rename',
        'Claude Code 安装失败：npm 官方源：ENOSPC: no space left on device, write',
        'Codex CLI 安装失败：self signed certificate in certificate chain',
        'Claude Code 更新失败：文件被占用，检测到 Claude Code 正在运行（2 个进程），请关闭其窗口后重试。',
        'Codex CLI 安装失败：npm 官方源：request to registry 失败，reason: ETIMEDOUT',
      ]) expect([message, operationLogSection({ message, tool: 'claude' })]).toEqual([message, 'log'])
    })

    it('sends the failures only the install side writes down to the install log', () => {
      for (const message of [
        'Grok CLI 安装失败：安装文件已被隔离，请检查杀毒软件的隔离记录',
        'Claude Code 更新失败：SHA-512 完整性校验不一致',
        'Claude Code 安装失败：npm exited with code 1',
      ]) expect([message, operationLogSection({ message, tool: 'claude' })]).toEqual([message, 'install-log'])
    })
  })

  it('keeps an exit for a failure it cannot name', () => {
    expect(operationFallbackActions()).toEqual([
      { id: 'retry', label: '重试' },
      { id: 'log', label: '查看日志' },
      { id: 'support', label: '联系客服' },
    ])
  })
})

describe('presentOperationFailure', () => {
  it('reads the cause from the kept original when the message is only the fallback', () => {
    expect(presentOperationFailure({ message: '打开 Codex 桌面端没有完成', detail: 'ENOSPC: no space left on device' })?.key).toBe('diskFull')
    expect(presentOperationFailure({ message: '重新写入密钥没有完成', detail: 'EBUSY: resource busy or locked' })?.key).toBe('toolRunning')
    expect(presentOperationFailure({ message: '打开 Codex 桌面端没有完成', detail: 'spawn ENOSYS' })).toBeNull()
    expect(presentOperationFailure({ message: '打开 Codex 桌面端没有完成' })).toBeNull()
  })

  it('lets the log page follow the original too', () => {
    expect(operationLogSection({ message: '安装未完成', detail: 'Defender 已被隔离', tool: 'claude' })).toBe('install-log')
    expect(operationLogSection({ message: '安装未完成', detail: 'ENOSPC', tool: 'claude' })).toBe('log')
  })
})
