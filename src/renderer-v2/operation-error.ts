import { isClaudeDesktopInstallFailureMessage } from '../../electron/claude-desktop-install-failure'
import { isCodexDesktopFirewallOffInstallFailure, isCodexDesktopInstallFailureMessage, isCodexDesktopNoStoreInstallFailure, isCodexDesktopUnsupportedInstallFailure } from '../../electron/codex-desktop-install-failure'
import {
  codexDesktopActivationBrokenMarker,
  codexDesktopActivationOfflineMarker,
  codexDesktopKnownIssueMarker,
  codexDesktopWindowsUpdateBlockedMarker,
} from '../../electron/codex-desktop-known-issues'
import { configLinkRefusalIn } from '../../electron/config-link-refusal'
import { configWriteBlockerIn } from '../../electron/config-write-blocker'
import { extensionCommandFailureInMessage } from '../../electron/extension-command-failure'
import { isMacosDesktopInstallFailure, isMacosDesktopSystemTooOld } from '../../electron/macos-desktop-install-failure'
import { classifyNetworkFailure, isTlsHandshakeFailure, networkFailureReasonForMessage, officialRegistryUnreachableMarker, toolCertificateFailureForMessage } from '../../electron/network-failure'
import { npmFailureExplainsItself } from '../../electron/npm-failure-reasons'
import { relayQuotaFailureInMessage } from '../../electron/relay-quota-failure'
import { isRemoteFeatureOffMessage } from '../../electron/remote-features'
import { errors } from './registry/errors'
import { isBrokenConfigLaunchMessage } from './features/tools/broken-config-launch'
import { feedbackInstallLogSection } from './registry/business'

export type OperationErrorKey = keyof typeof errors
export type OperationActionId = 'retry' | 'log' | 'support' | 'relogin' | 'recharge' | 'network' | 'repair' | 'copyPath' | 'backups' | 'replaceNode' | 'openStore' | 'resetCodexDesktop' | 'useCodexCli' | 'installGuide' | 'claudeDesktopOfflinePackages' | 'claudeDesktopDownload' | 'repairConfig' | 'restartComputer'
export interface OperationAction { id: OperationActionId; label: string }
/**
 * 这次失败要写的是什么；缺省 = 只按原话认（旧行为）。
 * 同样一句 EPERM，写安装目录时下一步是看目录权限、复制路径；写的是工具的配置文件
 * （改用当前账号、重新写入密钥、保存配置、恢复备份、扩展页……）时，多半是安全软件
 * 拦了或者文件正被别的程序占着，安装目录跟它没关系（已知29）。原话里分不出是哪一种：
 * 路径上屏前都换成了「本机路径」，只有调用方知道自己在写什么。
 *
 * 'export'：导出检查报告、反馈报告、聊天记录、单段对话，存的是客户在保存框里选的位置。
 * 开了 Windows「受控文件夹访问」时的桌面、写保护的 U 盘、盘满了，都跟安装目录没关系（D16）。
 */
export type OperationTarget = 'config' | 'export'
export interface OperationErrorHint {
  key: Exclude<OperationErrorKey, 'unknown'>
  title: string
  body: string
  actions: OperationAction[]
}

/**
 * The backend hands the renderer one long sentence that already carries the
 * failure's identity: an npm/OS error code, or wording the main process wrote
 * itself. Matching on those tokens is what lets a raw "Claude Code 安装失败：
 * …EPERM…" become the catalog's "需要管理员权限". Order matters: the first
 * rule that matches wins, so the narrow, unambiguous tokens come first.
 */
const rules: Array<{ key: OperationErrorKey; match: (message: string) => boolean }> = [
  // 状态文件关掉了这一样（remote-features.ts，G04）：主进程那句已经说了是哪一样、会自动恢复。这一下什么都没做，
  // 被下面哪条认成没装上、连不上、要重试都不对，所以排在最前，出口只有「联系客服」。
  { key: 'featureSuspended', match: (message) => isRemoteFeatureOffMessage(message) },
  // 一键改用当前账号失败后连恢复也没做成（account-source-switch.ts）。这句里常带着
  // 网络、权限之类的原因，被下面哪条抢走都会配上一句「不会留下半成品」式的安抚，
  // 所以排在最前，出口直接是「前往备份迁移」。只认「自动恢复也未完成」（旧版是「没有完成」）这半句，不认
  // 后面叫人去哪儿：新版说「设置 › 备份迁移」，旧版和旧日志里还是「备份」，两种都要接住。
  { key: 'switchUndoFailed', match: (message) => /自动恢复也(?:没有|未)完成/.test(message) },
  // 打开工具时发现工具自己都读不了它的配置文件（broken-config-launch.ts 那几句，整句全等）。出口是首页那颗
  // 「立即修复」，修完接着打开；别的规则认不出这几句，放前面只是省得以后有人加了更泛的规则把它抢走。
  { key: 'configBroken', match: (message) => isBrokenConfigLaunchMessage(message) },
  // Codex 桌面端叫了、等了将近一分钟也没起来（主进程 codex-desktop-service.ts 的
  // codexDesktopNotStartedPrefix，两边字面量要一致）。那句话后半截已经写好下一步，
  // 这里只给按钮；排在前面，是为了主进程写好的这整句不被下面更泛的规则（比如
  // permission）抢走、把客户送去看安装目录。
  // 同一句里带着「这一版已知打不开」（codex-desktop-known-issues.ts 的 marker）时，
  // 重试和找客服都救不了它，要多给一条「改用 Codex CLI」的路，所以排在它前面。
  // 同一句里带着「Codex 已安装，但 Windows 未能启动它」时（Windows 激活接口说没装、包却装着），
  // 重试、重置都救不了，出口是「立即重启」，所以排在这一类前面。
  // 同一句里带着「Windows 打开 Codex 前需要联网向微软验证」时（联网核对许可超时，进程没建出来），
  // 重置、重启都救不了，等网络好了重试就行，出口是「重试」「检查网络」，排在这一类最前面，跟主进程的先后一致。
  // 同一句里带着「本机的 Windows 更新服务无法启动」时（客户关了更新，Codex 第一次启动验证不了），重置、重启
  // 都救不了，出口是临时开一下更新，只给「重试」「联系客服」；主进程排在上面两种后面，这里跟着。
  { key: 'codexDesktopActivationOffline', match: (message) => /Codex 桌面端(?:没有|未能)打开/.test(message) && message.includes(codexDesktopActivationOfflineMarker) },
  { key: 'codexDesktopActivationBroken', match: (message) => /Codex 桌面端(?:没有|未能)打开/.test(message) && message.includes(codexDesktopActivationBrokenMarker) },
  { key: 'codexDesktopWindowsUpdateBlocked', match: (message) => /Codex 桌面端(?:没有|未能)打开/.test(message) && message.includes(codexDesktopWindowsUpdateBlockedMarker) },
  { key: 'codexDesktopKnownIssue', match: (message) => /Codex 桌面端(?:没有|未能)打开/.test(message) && message.includes(codexDesktopKnownIssueMarker) },
  { key: 'codexDesktopNotStarted', match: (message) => /Codex 桌面端(?:没有|未能)打开/.test(message) },
  // Codex 桌面端装不上 / 更新不了（主进程 codex-desktop-install-failure.ts 写好的整句，
  // 开头直接取那边的常量）。那句话后半截已经说了是哪一种原因，这里只配按钮，其中
  //「前往微软商店安装」是这一类才有的出口。排在前面是因为它会说到「连不上」「Windows
  // 拒绝了这次安装」，不能被下面的 timeout、permission 抢走。
  // 同一类里三种不给「前往微软商店安装」的：Windows 太旧（商店里的那一版同样装不上，
  // 重试也没用），Windows 防火墙服务停着（哪一路装都卡在登记防火墙规则那一步，重试也没用，
  // 2026-11-06 客户日志），和这台电脑压根没有微软商店（按钮按了打不开，第二十一批 2）。
  { key: 'codexDesktopTooOld', match: (message) => isCodexDesktopUnsupportedInstallFailure(message) },
  { key: 'codexDesktopFirewallOff', match: (message) => isCodexDesktopFirewallOffInstallFailure(message) },
  { key: 'codexDesktopInstallNoStore', match: (message) => isCodexDesktopNoStoreInstallFailure(message) },
  { key: 'codexDesktopInstallFailed', match: (message) => isCodexDesktopInstallFailureMessage(message) },
  // Windows 上 Claude Desktop 一键安装没装上（系统自带的安装组件、Claude 官网的离线安装包，
  // 主进程 claude-desktop-install-failure.ts 写好的整句）。同 Codex 那一类，那句话会说
  //「连不上」「Windows 拒绝了这次安装」，所以排在 timeout、permission 前面；出口是「下载离线安装包」和「前往 Claude 官网」。
  { key: 'claudeDesktopInstallFailed', match: (message) => isClaudeDesktopInstallFailureMessage(message) },
  // Mac 上一键装桌面端没装成（主进程 macos-desktop-install-failure.ts 写好的整句，认法也
  // 取那边的）。那句话已经说了下一步，这里配「查看安装指南」：照教程自己从官网下载安装
  // 这条老路一直走得通。排在前面是因为它会说「检查网络」，不能被下面的 timeout 抢走。
  // 系统太旧那一句重试救不了，自己下载也一样装不上，单独一类。
  { key: 'macDesktopTooOld', match: (message) => isMacosDesktopSystemTooOld(message) },
  { key: 'macDesktopInstallFailed', match: (message) => isMacosDesktopInstallFailure(message) },
  // Codex 插件目录的旧备份自动清不掉（主进程 codex-plugin-catalog.ts 的
  // codexPluginCatalogBackupStuckMessage）。以前这句带着文件夹路径叫客户自己去挪，
  // 现在只剩「重启再试、不行找客服」。
  { key: 'pluginCatalogStuck', match: (message) => /插件目录(?:里|中)的旧备份(?:清不掉|无法清除)/.test(message) },
  // 装插件、加外接工具时命令行自己说的原因（主进程把那几行接在「（命令输出：」后面，extension-command-output.ts）。
  // 只认带着这个记号的话，别处的英文不认。排在网络、权限那几条前面：连不上 GitHub 时原话里有 Connection reset
  // 这类字样，被下面认成「网络连不上」也说得过去，但「插件要从 GitHub 下载」才说到点子上。
  { key: 'gitMissing', match: (message) => extensionCommandFailureInMessage(message) === 'gitMissing' },
  { key: 'githubUnreachable', match: (message) => extensionCommandFailureInMessage(message) === 'githubUnreachable' },
  { key: 'nameTaken', match: (message) => extensionCommandFailureInMessage(message) === 'nameTaken' },
  // 主进程已经认定是服务那一侧（维护、网关错误、防护层验证页）的，排在最前：
  // 它后面带着的「HTTP 503」之类原文不能再被下面按字面猜成别的事。
  { key: 'serviceUnavailable', match: (message) => networkFailureReasonForMessage(message) === 'serviceUnavailable' },
  // 账号没开通这个工具（服务端说分组不可用，同 key-sync-failure.ts 的判断）：重试、
  // 重写都救不了，只能找客服。
  { key: 'toolNotEnabled', match: (message) => /分组不存在、不可用或名称重复|不可使用分组/.test(message) },
  // 写 Key 前查模型被中转拒了（主进程那句以 modelProbeFailurePrefix 开头）。new-api 对失效、被删、
  // 额度用到 0 的 Key 一律回 401「无效的令牌」，以前被下一条裸认的 401 说成「登录已过期，Key 还能用」，
  // 客户重新登录多少次都没用（#1095）。归类交给 relay-quota-failure.ts，和对话、生图同一份认法。
  // Key 自己设的上限用完了，目录里没有对应的一条：余额那条会叫人充值，429 那条会叫人等几秒，
  // 都不对，所以落回 unknown，让主进程的原话自己说。
  { key: 'keyInvalid', match: (message) => relayQuotaFailureInMessage(message) === 'keyInvalid' },
  { key: 'noBalance', match: (message) => relayQuotaFailureInMessage(message) === 'balance' },
  { key: 'unknown', match: (message) => relayQuotaFailureInMessage(message) === 'keyLimit' },
  // 账号接口的 401：new-api 的原话经 new-api-messages.ts 翻成「无权进行此操作，access token 无效」这类
  // 中文后就不再带 401 和 Unauthorized，要单独认。Windows 上 .NET 的 UnauthorizedAccessException 说的
  // 是文件拒绝访问，不是登录，留给下面的 permission。
  { key: 'sessionExpired', match: (message) => /(^|\D)401(\D|$)|unauthorized(?!access)|登录已过期|登录状态已失效|请重新登录|access token 无效|未提供 access token|访问令牌已过期/i.test(message) },
  { key: 'tooManyRequests', match: (message) => /(^|\D)429(\D|$)|too many requests|rate limit|请求(太|过于)频繁/i.test(message) },
  // 历史账号那个站（Sub2API）余额用完时，拿 Key 查模型就回 403「Insufficient account balance」，
  // 错误码 INSUFFICIENT_BALANCE（同 electron/relay-quota-failure.ts）。没认它时，改用当前账号失败只给
  // 一句英文原话和「操作没有完成」，客户看不出是没钱了。
  { key: 'noBalance', match: (message) => /余额不足|额度不足|insufficient[_ ]quota|余额已用完|insufficient account balance|INSUFFICIENT_BALANCE/i.test(message) },
  { key: 'keyInvalid', match: (message) => /invalid[_ ]api[_ ]key|令牌(无效|已失效|不存在)|密钥(无效|已失效)/i.test(message) },
  // backups.ts 抛的是「备份文件已损坏或被篡改」，不是「校验失败」——只认后者时
  // 这条目录文案对用户真正会遇到的那句话是死的。两种说法都收。
  { key: 'backupIntegrity', match: (message) => /备份[^。；]{0,12}(校验|完整性)[^。；]{0,8}(失败|不一致|无效)|备份[^。；]{0,12}(已损坏|被篡改)/.test(message) },
  // Only an update can promise "当前版本不受影响"; a first install has no
  // previous version to fall back to, so an integrity mismatch there keeps the
  // raw wording rather than borrowing a reassurance that would be false.
  { key: 'updateIntegrity', match: (message) => /更新|升级/.test(message) && /(SHA-512|完整性|校验)[^。；]{0,12}(失败|不一致|无效)/.test(message) },
  // safe-storage-backend.ts 的「本机不支持安全保存密码，已拒绝写入……」（0.2.24 及以前说「这台电脑没法安全保存密码」，再早说「密钥环」「明文」）。
  // 这不是权限问题：目录写得进去，是这台机器没有可用的系统密码保管。
  { key: 'unsafeStorage', match: (message) => /(?:没法|不支持)安全保存密码|密钥环|安全存储[^。；]{0,12}明文|只能以明文保存/.test(message) },
  // 更新和回滚要替换整个托管目录。Windows 上正在跑的 CLI 把自己的文件锁住，那是
  // 文件占用，不是杀毒拦截也不是权限不够——归到 installBlocked 会把用户送去关杀毒，
  // 方向全错。主进程在那一步会把话说成「文件被占用，……正在运行」
  // （electron/cli-process-probe.ts），npm 自己吐的 EBUSY 原文也归这里。
  // 必须排在 permission 之前：EPERM 的原文与文件占用长得一样，主进程确认到占用才会
  // 写上「文件被占用」，写了就以它为准。
  { key: 'toolRunning', match: (message) => /EBUSY|ETXTBSY|resource busy or locked|text file busy|文件被占用|正(在)?被[^。；]{0,10}占用|正在被使用/i.test(message) },
  // 磁盘满以前落进「操作没有成功」，用户只看到一句 ENOSPC 英文原文，被指去找客服。
  // 放在 permission 之前：npm 在写不下去时同时报过 EPERM 与 ENOSPC 的情况下，
  // 「清一清磁盘」才是用户真做得到的那一步。
  // 装之前查盘那句在 Windows 上写出盘符（「C 盘空间不足」，electron/disk-space.ts）。
  { key: 'diskFull', match: (message) => /ENOSPC|no space left|not enough space|磁盘空间不足|[A-Z] 盘空间不足|磁盘已满|disk full/i.test(message) },
  // 证书「已过期 / 还没生效」必须和「被换掉」分开：前者几乎都是这台电脑的时钟不对
  // （主板电池没电、装完系统没对时、时区改错），照「连接被网络拦截」那句去换网络，
  // 换几个热点都是同一个错。
  { key: 'certDate', match: (message) => classifyNetworkFailure(message) === 'certDate' },
  // 公司网关和安全软件会替换证书，npm 与账号接口因此拿到一张签不过的证书。归类
  // 口径直接用 electron/network-failure.ts 那一份（它已经同时认得 Chromium 的
  // ERR_CERT_* 和 OpenSSL 的 SELF_SIGNED_CERT_IN_CHAIN 这类写法），两边各写一套
  // 正则的话，迟早一边认得出、另一边认不出同一句话。
  // 这两条都必须排在 timeout 之前：那条的 network / 连接失败 会把证书失败吞成
  //「检查网络」，用户于是反复检查一个本来就通的网络。
  // 工具那一侧（npm 这些 Node 程序）认不了证书、而主进程已经说清是哪一种的（电脑上的
  // Node.js 太旧、星芒按管理员身份在处理），排在 tlsIntercepted 之前：那两种换网络
  // 都没用，下一步是换 Node.js 或正常打开星芒（system-certificate-trust.ts）。
  { key: 'toolCertOutdatedNode', match: (message) => toolCertificateFailureForMessage(message) === 'outdatedNode' },
  { key: 'toolCertElevated', match: (message) => toolCertificateFailureForMessage(message) === 'elevated' },
  { key: 'tlsIntercepted', match: (message) => classifyNetworkFailure(message) === 'tls' },
  // 握手被网络掐断的原文（ERR_SSL_PROTOCOL_ERROR 这类）不是证书被换了（#1060），和 ECONNRESET 一样落到
  // 连不上那两张卡（装东西时是「连不上下载源」，#1100 第3条）。占的是它以前归 tlsIntercepted 时的位置：
  // OpenSSL 原文里的十六进制串会被下面按状态码认的几条（50x、52x）误认。
  { key: 'downloadUnreachable', match: (message) => downloadContext(message) && isTlsHandshakeFailure(message) },
  { key: 'timeout', match: (message) => isTlsHandshakeFailure(message) },
  // 工具的配置文件本身是链接（dotfiles 工具做的符号链接、硬链接，#1100 第2条）。主进程那句已经写明是哪个文件、
  // 该换成什么，这里只给标题和按钮。排在 folderRelocated 之前：那条说的是被搬走的文件夹，客户去「检查」页找不到这个文件。
  { key: 'configLink', match: (message) => configLinkRefusalIn(message) !== null },
  // 写工具配置没权限、主进程已经查出是哪一种的（config-write-blocker.ts，D15）：设置文件夹归管理员（Mac、Linux）、
  // 文件被设成只读（Windows）。原话里还带着错误码 EACCES、EPERM，排在 permission 前面，不然又被说成安全软件拦了、
  // 文件被占着，叫人关窗口重试。主进程只在写配置时这么说，所以不看调用方说没说写的是配置。
  { key: 'configAdminOwned', match: (message) => configWriteBlockerIn(message) === 'adminOwned' },
  { key: 'configReadOnly', match: (message) => configWriteBlockerIn(message) === 'readOnly' },
  // safe-local-data 的写入校验（I8）拒绝经过目录联接的路径：「C 盘搬家」工具把
  // 用户文件夹或软件数据文件夹挪走之后，写 Key、存设置都会撞上这句。它看起来像
  // 权限问题，其实改权限、关杀毒都没用，所以排在 permission 之前单独认。
  { key: 'folderRelocated', match: (message) => /不能经过符号链接或目录联接/.test(message) },
  // Windows 授权窗口点了「否」、或者这个账号拿不到管理员权限（windows-elevation.ts 那两句，装 Node.js、
  // Codex 桌面端、Claude Desktop 都会说）。以前认不出，一长串原话配「操作没有完成」。那句话后半截已经按
  // 账号类型写好下一步（普通账号换管理员账号去装、公司电脑联系 IT），这里只给标题和按钮（#1096）。
  // 标题不能是原话里的一段，否则 presentOperationError 当它已经说过、不出提示。
  { key: 'elevationDeclined', match: (message) => /已取消管理员授权|未获得管理员权限/.test(message) },
  { key: 'permission', match: (message) => /EPERM|EACCES|operation not permitted|permission denied|UnauthorizedAccess|access to the path\b.*\bis denied|拒绝访问|访问被拒绝|权限不足|需要管理员/i.test(message) },
  // 「杀毒」这条只留真的在说杀毒软件的说法。EBUSY 与「文件被占用」已经上移到
  // toolRunning：两条都留着的话，先匹配到的那条就决定用户去关哪个东西。
  { key: 'installBlocked', match: (message) => /杀毒|防病毒|病毒|Defender|已被隔离/i.test(message) },
  // 网关类状态码（含 CDN 的 520-526）与「无可用渠道」说的都是服务那一侧此刻答不了
  // 话。「无可用渠道」以前归 keyInvalid，可上游渠道被自动禁用时 new-api 报的恰好是
  // 这句，那时换 Key 毫无用处。已经写好整句的（features/auth/account-errors.ts 的
  // 「服务暂时不可用，请稍后重试」、主进程那句）由 presentOperationError 按标题原样放行。
  // npm 没装成、句尾的码全是找不到版本、被下载源拒绝、文件没过校验、组件对不上这几类时，主进程那句已经
  // 说清下一步（#1100 第1条），不配标题；那句里的「换个网络」会被下面认成「连不上下载源」，所以排在前面。
  { key: 'unknown', match: (message) => npmFailureExplainsItself(message) },
  // 装之前到 npm 官方源核对安装清单那一步没连上（#1057 第5b条）。这一步只走官方源，换镜像绕不过去；
  // 主进程那句已经按平台写好下一步（开加速或换网络），这里只给标题和按钮。
  { key: 'officialRegistryUnreachable', match: (message) => message.includes(officialRegistryUnreachableMarker) },
  // 下载源（npm 镜像、Node.js、Git 的下载源）自己出错、或者连不上（#1100 第3条）。以前借的是账号那边的
  //「星芒服务器暂时出错」「服务暂时不可用」，客户以为星芒坏了；连不上又被说成「下载超时」，按钮叫人换官方源。
  // 只在安装、下载这类场合认，登录、账号、对话照旧走下面那几条。真超时留给最后的 downloadTimeout。
  { key: 'downloadSourceError', match: (message) => downloadContext(message) && /(^|\D)(500|502|503|504|52[0-6])(\D|$)|bad gateway|service unavailable|gateway time-?out|internal server error/i.test(message) },
  { key: 'downloadUnreachable', match: (message) => downloadContext(message) && networkFailure(message) && !timedOut(message) },
  { key: 'serviceUnavailable', match: (message) => /(^|\D)(502|503|504|52[0-6])(\D|$)|bad gateway|service unavailable|gateway time-?out|无可用(的)?渠道/i.test(message) },
  { key: 'server', match: (message) => /(^|\D)500(\D|$)|internal server error|服务器(内部)?错误/i.test(message) },
  { key: 'downloadTimeout', match: (message) => downloadContext(message) && networkFailure(message) },
  { key: 'timeout', match: (message) => networkFailure(message) },
]

function downloadContext(message: string): boolean {
  return /下载|安装|更新包|npm|registry|镜像/i.test(message)
}

function timedOut(message: string): boolean {
  return /ETIMEDOUT|ESOCKETTIMEDOUT|超时|timed? ?out/i.test(message)
}

function networkFailure(message: string): boolean {
  return /ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|超时|连接(失败|不上)|网络(不可用|异常|受限)?/i.test(message)
}

export function classifyOperationError(message: string, target?: OperationTarget): OperationErrorKey {
  const key = rules.find((rule) => rule.match(message))?.key ?? 'unknown'
  // 写的是工具的配置文件时，磁盘满说的是配置所在的那块盘（一般是系统盘），不是安装目录，
  // 也没有安装目录可复制（#1100 第6条）。
  if (target === 'config') return key === 'permission' ? 'configPermission' : key === 'diskFull' ? 'configDiskFull' : key
  // 导出时下一步是换个位置再存，不是去看安装目录、清系统盘的临时文件夹（D16）。
  if (target === 'export') return key === 'permission' ? 'exportPermission' : key === 'diskFull' ? 'exportDiskFull' : key
  return key
}

/**
 * 导出存不进去时上屏的那一整句（D16）：目录里标题和正文连起来就是批的字。聊天页的红条
 * 只有一行字、不走 ResultNotice，用它接上跟别的导出同样的两种说法。认法同 ResultNotice
 * （presentOperationFailure：先看上屏那句，认不出再看脱过路径的原话）；既不是没权限
 * 也不是盘满时返回 null，调用点留自己原来那句。
 */
export function exportFailureSentence(failure: { message: string; detail?: string | undefined }): string | null {
  const hint = presentOperationFailure({ ...failure, target: 'export' })
  if (!hint || (hint.key !== 'exportPermission' && hint.key !== 'exportDiskFull')) return null
  return `${hint.title}，${hint.body}`
}

// 「重新写入密钥」这件事交给 perform 的动作名：错误框、「复制给客服」里都照它写，下面那张表也按它认。
export const rewriteKeyAction = '重新写入密钥'

// 首页这几件事改的是工具的配置文件，不碰安装目录；名字就是 App 里交给 perform 的动作名。
const configWritingActions: ReadonlySet<string> = new Set(['改用当前账号', '切回官方账号', rewriteKeyAction, '修提醒设置', '重置为初始状态'])

export function operationTargetOf(action: string): OperationTarget | undefined {
  return configWritingActions.has(action) ? 'config' : undefined
}

/**
 * Catalog entries name their buttons in prose. Only the ones this app can
 * honour from a failure dialog are handed back; offering a label the app
 * cannot act on would be a button that does nothing.
 *
 * 「一键修复」在这里的意思只有一个：对当前账号把已配置的工具重新签发一次 Key
 * 再写回配置，也就是装完工具后跑的那条同样的流程。它能进这张表，是因为那条
 * 流程本来就在（App 的 syncAfterToolInstalled），不需要为这颗按钮新做什么。
 *
 * 「复制路径」自 A2 余项起接上：失败对话框知道是哪个工具失败的，安装目录
 * （已装）或主进程算出的首装落点（未装）都在快照里，拿得到就出这颗按钮，
 * 拿不到就不出（operationErrorActions 过滤）。
 *
 * 「以管理员身份重试」刻意留在表外，而且目录里也不再有它。本程序自 0.1.12
 * 起按普通权限运行，诊断页还把「以管理员身份运行」标成风险；Windows 上提权
 * 重试等于换一套安装事务（落点从用户 npm 目录变成 ProgramData），而 npm 会
 * 执行 registry 上的包脚本，把它交给提权令牌正是可信路径那套规矩拒绝的事；
 * macOS 从不提权。permission 这一类的下一步是看目录、重试、找客服，不是提权。
 */
const actionIds: Record<string, OperationActionId | undefined> = {
  重试: 'retry',
  重新下载: 'retry',
  查看日志: 'log',
  联系客服: 'support',
  重新登录: 'relogin',
  立即充值: 'recharge',
  检查网络: 'network',
  // 与「检查网络」落到同一页（App 里 network → health），只是这里说的不是网络。
  打开检查页: 'network',
  一键修复: 'repair',
  // 跟首页「配置文件坏了」那颗「立即修复」是同一件事（先备份、再按现在用的账号修），只有 configBroken 那一类会出。
  // 要知道是哪个工具，错误框里没记着工具时这颗按钮不出（operationErrorActions）。
  立即修复: 'repairConfig',
  复制路径: 'copyPath',
  前往备份迁移: 'backups',
  // 公司电脑的证书要新版 Node.js 才认（system-certificate-trust.ts）。以前这里只有「重试」，
  // 提示叫人去「安装卸载」页（v4 第 10 批拆掉了）点「安装」，那边一看 Node.js 够装工具就回「无需重复安装」，
  // 客户来回转圈（第十八批 4）。只有 Windows 换得了：调用方按平台决定留不留它。
  '更新 Node.js': 'replaceNode',
  // 只有 Codex 桌面端装不上那一类会出这颗，而那句话只有 Windows 的安装路径写得出来，
  // Mac 上自然不会出现。
  前往微软商店安装: 'openStore',
  // Codex 桌面端打不开时的出口，和 Windows 设置里「高级选项 → 重置」是同一件事。
  '重置 Codex': 'resetCodexDesktop',
  // 只有 Codex 桌面端打不开那两类会出这颗，那条路只在 Windows 上走得到；走的是 Node.js 装完要重启的同一次重启
  //（runtime:restart-windows），先弹确认框。
  立即重启: 'restartComputer',
  // 只有 Codex 桌面端装着已知打不开的那一版时才出这颗（第十九批 7）。
  '改用 Codex CLI': 'useCodexCli',
  // 只有 Mac 上一键装桌面端没装成那一类会出这颗：打开教程里「Mac 上装桌面端」那一章。
  查看安装指南: 'installGuide',
  // 只有 Windows 上 Claude Desktop 没装上那一类会出这两颗（D64）：Claude 官网在国内多半打不开，
  // 先给教程站「备用安装包」那一节（包来自国内存储桶），官网退到第二个。
  下载离线安装包: 'claudeDesktopOfflinePackages',
  '前往 Claude 官网': 'claudeDesktopDownload',
}

/**
 * 「恢复」「还原」刻意不在这张表里：恢复备份失败本身就叫「恢复失败」，那是一次
 * 普通的操作失败，不是撤回没做成。
 *
 * 主进程在回滚也失败时会明说（system-service.ts 的「托管 npm 更新失败，且旧版本
 * 回滚失败」）。目录里几条文案的正文全是安抚——「当前版本不受影响」「已安装的
 * 工具不受影响」「未做任何改动」——把它们盖在这种句子上等于告诉用户没事。
 * 这种失败不套文案，让后端原话自己说话。
 */
function undoFailed(message: string): boolean {
  return /(回滚|回退|撤回)[^。；]{0,6}失败/.test(message)
}

function honourableActions(labels: readonly string[]): OperationAction[] {
  const actions: OperationAction[] = []
  for (const label of labels) {
    const id = actionIds[label]
    if (id) actions.push({ id, label })
  }
  return actions
}

/**
 * 认不出的失败也要有出口。errors.unknown 的按钮就是为这一格写的：没有它，
 * 用户读完一句英文原文只剩「返回」，下一步只能自己猜（issue #17 ④）。
 */
export function operationFallbackActions(): OperationAction[] {
  return honourableActions(errors.unknown.actions)
}

/**
 * 「查看日志」落到「反馈与客服 › 运行日志」的哪里。以前一律跳「安装卸载」页，于是连接检查、写 Key、
 * 拉起终端这些失败的用户点开的是一张空的「安装日志」卡（候选 8）；v4 拆掉那一页以后（第 10 批），
 * 安装的过程也在运行日志里，差别只剩来源要不要先选好「安装与更新」。
 *
 * 判断分两步，因为两条线索缺一不可：
 * 1. 没有 tool 的失败根本不来自安装 / 卸载 / 更新（只有这三条路会把工具记下来），
 *    打开整份运行日志看。
 * 2. 来自安装的失败再看类别：网络、证书、磁盘、权限、文件被占用、账号这些是
 *    环境问题，整份日志都记着；真正只有安装那一侧才写得出的（杀毒拦截、更新包
 *    校验、认不出的安装失败）才先筛到「安装与更新」。
 */
export type OperationLogSection = 'log' | typeof feedbackInstallLogSection

const installLogKeys: ReadonlySet<OperationErrorKey> = new Set<OperationErrorKey>(['installBlocked', 'updateIntegrity', 'unknown'])

export function operationLogSection(failure: { message: string; detail?: string | undefined; tool?: string | undefined }): OperationLogSection {
  if (!failure.tool) return 'log'
  const key = classifyOperationError(failure.message)
  const resolved = key === 'unknown' && failure.detail ? classifyOperationError(failure.detail) : key
  return installLogKeys.has(resolved) ? feedbackInstallLogSection : 'log'
}

export function presentOperationError(message: string, target?: OperationTarget): OperationErrorHint | null {
  const text = message.trim()
  if (!text) return null
  if (undoFailed(text) || text.startsWith('Claude Code 换装未完成')) return null
  const key = classifyOperationError(text, target)
  if (key === 'unknown') return null
  const entry = errors[key]
  // The backend sometimes already speaks the catalog's own sentence (the
  // account layer reuses this wording). Repeating it as a heading above the
  // very same line reads as a bug, so leave those untouched.
  if (text.includes(entry.title)) return null
  const actions = honourableActions(entry.actions)
  return {
    key,
    title: entry.title,
    body: entry.body,
    // Every catalog action for this entry may be one this app cannot perform
    // （「查看状态」「选择其他备份」这些还没有对应页面）。Falling back to 找客服 keeps
    // the dialog from ending on a dead end.
    actions: actions.length ? actions : [{ id: 'support', label: '联系客服' }],
  }
}

/**
 * 上屏那句被换成「{动作}没有完成」时，能认出原因的记号（EBUSY、ENOSPC、EPERM……）
 * 只留在原话 `detail` 里。先看上屏那句（主进程自己写好的中文以它为准），认不出再拿
 * 原话去认，这张规则表才对纯英文的失败也起作用。
 */
export function presentOperationFailure(failure: { message: string; detail?: string | undefined; target?: OperationTarget | undefined }): OperationErrorHint | null {
  if (failure.message.startsWith('Claude Code 换装未完成')) return null
  return presentOperationError(failure.message, failure.target) ?? (failure.detail ? presentOperationError(failure.detail, failure.target) : null)
}
