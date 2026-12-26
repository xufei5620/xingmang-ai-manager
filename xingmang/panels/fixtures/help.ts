import supportQr from '../assets/samples/support-qr.svg'
import screenshot from '../assets/apps/workbench.webp'
import type { DiagnosisFixedItem, DiagnosisHealthyItem, DiagnosisIssue, DiagnosisOptionalItem } from '../pages/diagnosis/types'
import type { HelpServiceStatus, SupportRequest, SupportScreenshot } from '../pages/help/types'
import type { LogEntry, LogSource } from '../pages/logs/types'

// 界面稿里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。
export const supportQrSample: string = supportQr

export const diagnosisIssues: ReadonlyArray<DiagnosisIssue> = [
  { id: 'proxy', title: '系统代理指向未运行的程序', remedy: '清除失效的代理设置', fixable: true, fixedLabel: '已清除失效的代理设置', keywords: ['代理', '连不上', '断网', '网络', 'vpn', '连接', '慢'] },
  { id: 'key', title: 'Codex 的 API Key 已失效', remedy: '重新获取 API Key 并更新配置', fixable: true, fixedLabel: 'Codex 已重新配置', keywords: ['codex', '密钥', 'key', '无效', '登录', '401', 'api'] },
]

export const diagnosisFixed: ReadonlyArray<DiagnosisFixedItem> = diagnosisIssues.map(({ id, fixedLabel }) => ({ id, label: fixedLabel, undoable: true }))

export const diagnosisOptional: ReadonlyArray<DiagnosisOptionalItem> = [
  { id: 'python', name: 'Python', status: { kind: 'missing' } },
  { id: 'antigravity', name: 'Antigravity', status: { kind: 'missing' } },
]

export const diagnosisHealthy: ReadonlyArray<DiagnosisHealthyItem> = [
  { id: 'disk', name: '磁盘空间', detail: '剩余 126 GB' },
  { id: 'system', name: '操作系统', detail: 'Windows 11' },
  { id: 'data', name: '数据文件夹', detail: '可正常读写' },
  { id: 'node', name: 'Node.js', detail: '24.4.1' },
  { id: 'npm', name: 'npm', detail: '11.6.0' },
  { id: 'git', name: 'Git', detail: '2.52.0' },
  { id: 'service', name: '星芒服务', detail: '线路 2，延迟 86 ms' },
  { id: 'dns', name: '域名解析', detail: '正常' },
  { id: 'certificate', name: '安全证书', detail: '正常' },
  { id: 'deepseek', name: 'DeepSeek Harness', detail: 'API Key 有效' },
  { id: 'claude', name: 'Claude Code', detail: 'API Key 有效' },
  { id: 'grok', name: 'Grok', detail: 'API Key 有效' },
  { id: 'codex-desktop', name: 'Codex 桌面端', detail: '可正常打开' },
]

/** 检测的先后顺序，进行到哪一项就写哪一项。 */
export const diagnosisOrder: ReadonlyArray<string> = ['系统代理', 'Codex 配置', ...diagnosisHealthy.map(({ name }) => name), ...diagnosisOptional.map(({ name }) => name)]

const normalServices: HelpServiceStatus['services'] = [
  { id: 'chat', label: '对话', state: 'normal' },
  { id: 'image', label: '图片生成', state: 'normal' },
  { id: 'video', label: '视频生成', state: 'normal' },
  { id: 'recharge', label: '充值', state: 'normal' },
]

export const helpServicesNormal: HelpServiceStatus = { services: normalServices, updatedLabel: '20:05' }
export const helpServicesSlowImage: HelpServiceStatus = {
  services: normalServices.map((service) => service.id === 'image' ? { ...service, state: 'slow' } : service),
  updatedLabel: '20:05',
}

export const supportAccountLines: ReadonlyArray<string> = ['星芒 AI 1.0.0，Windows 11', '账号 alex']
export const supportScreenshotSample: SupportScreenshot = { id: 'sample', url: screenshot }
export const supportReportSample = [
  '星芒 AI 1.0.0，Windows 11，账号 alex',
  '线路 2，延迟 86 ms',
  ...diagnosisIssues.map(({ title }) => `需要处理：${title}`),
  'Codex 1.42.0，Claude Code 2.9.1，DeepSeek Harness 0.8.2',
  '最近错误：19:26 连接超时，竞品价格表',
].join('\n')
export const supportPaymentRequest: SupportRequest = { topic: 'billing', text: '已付款但余额未到账' }
export const supportKeyRequest: SupportRequest = { topic: 'problem', text: '提示 API Key 无效' }

export const logSources: ReadonlyArray<LogSource> = [
  { id: 'tools', label: 'AI 工具' },
  { id: 'chat', label: '对话' },
  { id: 'network', label: '网络' },
  { id: 'account', label: '账号' },
  { id: 'install', label: '安装与更新' },
]

export const logEntries: ReadonlyArray<LogEntry> = [
  { id: 'log-1', timeLabel: '19:46', level: 'info', sourceId: 'chat', message: '陶艺课预约：等待确认，请求安装短信组件' },
  { id: 'log-2', timeLabel: '19:41', level: 'info', sourceId: 'chat', message: '每日销售报表：开始第 3 步' },
  { id: 'log-3', timeLabel: '19:26', level: 'error', sourceId: 'network', message: '竞品价格表：连接超时，已重试 3 次', detail: '请求编号 20261223192604k3m9ax2p\n线路 2，等待 30 秒后无响应\n已保存进度，可从第 2 步继续' },
  { id: 'log-4', timeLabel: '19:26', level: 'warning', sourceId: 'network', message: '线路 2 响应超时，已切换至线路 1' },
  { id: 'log-5', timeLabel: '19:25', level: 'warning', sourceId: 'network', message: '连接超时，正在重试' },
  { id: 'log-6', timeLabel: '19:02', level: 'info', sourceId: 'account', message: '余额已更新' },
  { id: 'log-7', timeLabel: '18:42', level: 'info', sourceId: 'chat', message: '香水新品：图片生成完成，4 张' },
  { id: 'log-8', timeLabel: '18:20', level: 'info', sourceId: 'chat', message: '订单表格：任务已完成' },
  { id: 'log-9', timeLabel: '18:06', level: 'error', sourceId: 'tools', message: 'Codex：API Key 验证失败', detail: '返回状态 401\n配置文件 %USERPROFILE%\\.codex\\auth.json\n可通过检测修复重新配置' },
  { id: 'log-10', timeLabel: '18:05', level: 'info', sourceId: 'tools', message: '工具配置已备份' },
  { id: 'log-11', timeLabel: '18:05', level: 'info', sourceId: 'install', message: 'Codex 有新版本 1.43.0' },
  { id: 'log-12', timeLabel: '18:04', level: 'info', sourceId: 'install', message: '发现新版本 1.0.1' },
  { id: 'log-13', timeLabel: '18:04', level: 'warning', sourceId: 'network', message: '系统代理指向未运行的程序' },
  { id: 'log-14', timeLabel: '18:04', level: 'info', sourceId: 'network', message: '已连接至线路 2，延迟 86 ms' },
  { id: 'log-15', timeLabel: '18:04', level: 'info', sourceId: 'account', message: '登录成功' },
  { id: 'log-16', timeLabel: '18:04', level: 'info', sourceId: 'install', message: '星芒 AI 1.0.0 已启动' },
]
