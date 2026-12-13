// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * Windows 上 Claude Desktop 装不上时，客户看到的那句话。
 *
 * 一键安装有两路：先交给系统自带的安装组件（winget），不行再从 Claude 官网下离线
 * 安装包。两路都没装上时，把原话归成客户分得清的几种原因，每种一句大白话，配上
 * 「下载离线安装包」「前往 Claude 官网」两个自己动手的出口；原话照旧挂在错误上进运行日志，界面不出现。
 *
 * 这个模块同时给主进程和渲染层用（渲染层靠 claudeDesktopInstallFailedPrefix 认出
 * 这一类），所以和 codex-desktop-install-failure.ts 一样不许引 Node。
 */
import type { PackageSite } from './package-site'

/** Windows 把 Claude Desktop 放到了别的盘时首页和出错框说的话（yoyo 2026-10-24 定稿，11-22 界面文案正式化改成书面口吻，盘符按这台电脑填）。 */
export function buildClaudeDesktopOtherVolumeMessage(drive: string, systemDrive: string): string {
  return `Claude Desktop 安装在 ${drive} 盘，星芒无法识别，需移回 ${systemDrive} 盘才能使用：请先完全退出 Claude，在 Windows 设置的「已安装的应用」中找到 Claude，点击「…」→「移动」并选择 ${systemDrive} 盘，再返回点击「重新检测」。如没有「移动」选项，请在 Windows 设置中搜索「新内容的保存位置」，将「新的应用将保存到」改回 ${systemDrive} 盘，再卸载 Claude，返回星芒重新安装。`
}

/**
 * Claude 官网的下载页：首页「去官网下载」和错误框「前往 Claude 官网」打开的都是它。
 * main.ts 的外链白名单经 externalClientOfficialDownloadUrls 按全等匹配收录这一条（I12）。
 */
export const claudeDesktopDownloadPageUrl = 'https://claude.com/download'

/**
 * 错误框「下载离线安装包」打开的教程站「备用安装包」那一节（D64）。Claude 官网在国内多半
 * 打不开、下不动，那边的包直接来自国内存储桶，所以它排在「前往 Claude 官网」前面。
 * main.ts 的外链白名单按全等匹配收录这一条（I12），锚点是教程站页面上现成的。
 */
export const claudeDesktopOfflinePackagesUrl = 'https://docs-new.solov.cc/guide/manager#offline-packages'

/** 历史站那套包（package-site.ts）的「下载离线安装包」：历史站教程页的同一节。 */
export const apiSiteClaudeDesktopOfflinePackagesUrl = 'https://docs-sub.solov.cc/guide/manager#offline-packages'

/** 这一包的「下载离线安装包」去哪：星芒站那套（缺省）照旧是 claudeDesktopOfflinePackagesUrl。 */
export function claudeDesktopOfflinePackagesUrlFor(site: PackageSite | undefined): string {
  return site === 'api' ? apiSiteClaudeDesktopOfflinePackagesUrl : claudeDesktopOfflinePackagesUrl
}

/** 安装失败那句话的开头；渲染层 operation-error.ts 按它归到 claudeDesktopInstallFailed。 */
export const claudeDesktopInstallFailedPrefix = 'Claude Desktop 未能安装'

/** 两路都试过时，原因前面那半句。电脑上本来就没有系统安装组件时不说它。 */
export const claudeDesktopBothRoutesFailedNotice = '系统自带的安装组件和 Claude 官网的离线安装包均安装失败'

export type ClaudeDesktopInstallFailureReason = 'unsupported' | 'blocked' | 'damaged' | 'unreachable' | 'unknown'

export const claudeDesktopInstallFailureReasons: Readonly<Record<ClaudeDesktopInstallFailureReason, string>> = {
  unsupported: '本机的 Windows 版本过旧，无法安装 Claude Desktop。',
  blocked: 'Windows 拒绝了本次安装。',
  damaged: '下载的安装包不完整或并非官方原版，已删除。',
  unreachable: 'Claude 官网暂时无法连接。',
  unknown: '未能确定出错的步骤，详细过程已记录到日志。',
}

/**
 * 顺序同 codex-desktop-install-failure.ts：Windows 那一步（Add-AppxPackage）的报错里
 * 常带着签名、包身份这些词，先认它，才不会被当成「安装包坏了」叫客户反复重下。
 */
const rules: ReadonlyArray<{ reason: Exclude<ClaudeDesktopInstallFailureReason, 'unknown'>; test: RegExp }> = [
  { reason: 'unsupported', test: /0x80073cfd|requires OS version|OS 版本[^。；]{0,40}(或更高|以上)/i },
  { reason: 'blocked', test: /Add-AppxPackage|管理员安装失败|应用部署|0x80073[cd][0-9a-f]{2}|授权使用了不同的 Windows 账号/i },
  { reason: 'damaged', test: /不完整|不是官方原版|签名|身份|发布者|版本号无效|大小无效|安全上限|超过声明|AppxManifest|发生变化|不是 MSIX|Content-Type|SHA-256/i },
  { reason: 'unreachable', test: /HTTP \d{3}|超时|连接|连不上|重定向|没有返回|fetch failed|network|socket|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ERR_[A-Z_]+/i },
]

export function classifyClaudeDesktopInstallFailure(detail: string): ClaudeDesktopInstallFailureReason {
  return rules.find((rule) => rule.test.test(detail))?.reason ?? 'unknown'
}

/**
 * 这几句本来就是写给客户看的，各有自己的下一步（重新授权、找管理员账号、清磁盘），
 * 套上「没装上」反而把那一步盖掉，所以原样放行。
 */
export function isPlainClaudeDesktopInstallMessage(message: string): boolean {
  return /磁盘|[A-Z] 盘空间不足|已取消管理员授权|未获得管理员权限|安装已取消/.test(message)
}

export function buildClaudeDesktopInstallFailureMessage(
  reason: ClaudeDesktopInstallFailureReason,
  context: { wingetTried: boolean },
): string {
  const routes = context.wingetTried ? `${claudeDesktopBothRoutesFailedNotice}，` : ''
  return `${claudeDesktopInstallFailedPrefix}：${routes}${claudeDesktopInstallFailureReasons[reason]}`
}

export function isClaudeDesktopInstallFailureMessage(message: string): boolean {
  return message.includes(`${claudeDesktopInstallFailedPrefix}：`)
}
