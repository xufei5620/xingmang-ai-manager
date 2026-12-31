import { classifyNetworkFailure, isProxyAuthFailure, networkAuthenticationMessage } from './network-failure'
import type { InstallDownloadIssue } from './ui-bridge/core/first-run-contract'

/** 日志可以保留多个来源的详情，安装卡片只取本次失败的分类。 */
export class InstallDownloadError extends Error {
  constructor(message: string, readonly downloadIssue?: InstallDownloadIssue) {
    super(message)
  }
}

/** Only after a download has failed. These hints must never decide which URL to trust or whether to retry. */
export const installDownloadMessages: Readonly<Record<InstallDownloadIssue, string>> = {
  'proxy-auth': '代理需要认证，请联系网络管理员或更换网络后重试。',
  'network-login': '当前网络可能需要上网认证，请先在浏览器中完成认证后重试。',
  'content-mismatch': '下载内容不符，已停止安装。请换用可信网络后重试。',
}

export function classifyInstallDownloadIssue(text: string, connection = classifyNetworkFailure(text)): InstallDownloadIssue | undefined {
  // 有几个源时，安装服务把所有错误码都写在句尾。只用最后一段和它的码来选操作提示。
  const sources = text.split(/；(?:官方源|Git 官方源|Python 官方安装包|npm 官方源|国内 npm 镜像)：/)
  if (sources.length > 1) {
    text = sources[sources.length - 1].replace(/（错误码 (?:[A-Z0-9_]+、)+([A-Z0-9_]+)）/, '（错误码 $1）')
    connection = classifyNetworkFailure(text)
  }
  // 这里只认下载时与官方清单核对的结果。本机路径、签名和执行前的复核失败仍走原来的安全提示。
  if (text.includes(installDownloadMessages['content-mismatch'])
    || text.includes('DeepSeek Harness 官方安装包校验失败，已停止安装')
    || /\bEINTEGRITY\b|integrity checksum failed|安装包 SHA-256 校验失败|下载的文件未通过校验|下载的 Node\.js 压缩包与官方校验值不一致|SHA-512 与(?:官方源|发布元数据)不一致|包名、版本或 SHA-512 完整性元数据无效/i.test(text)) {
    return 'content-mismatch'
  }
  if (text.includes(installDownloadMessages['proxy-auth']) || isProxyAuthFailure(text)
    || /\b(?:HTTP(?:\/[\d.]+)?\s+407|E407|407 Proxy Authentication Required)\b/i.test(text)) return 'proxy-auth'
  if (connection === 'intercepted' || text.includes(installDownloadMessages['network-login']) || text.includes(networkAuthenticationMessage)
    || /\b(?:HTTP(?:\/[\d.]+)?\s+(?:30[12378]|511)|E511)\b|下载(?:被|发生了不受信任的|绕过了受限的?)?(?:重定向|跳转)/i.test(text)) return 'network-login'
  return undefined
}
