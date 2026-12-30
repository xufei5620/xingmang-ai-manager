// 安装统计和问题自查共用的固定编号。旧编号已写入本地计数和日报，新增时不要改名或复用。
// i 段只认识原来这几家。1.0 新增的三项只用于可选的 j 参数。
export const legacyInstallTargetCodes = {
  claude: 'cc', codex: 'cx', grok: 'gk', codexDesktop: 'cdx', claudeDesktop: 'cd', workbuddy: 'wb',
  opencode: 'oc', node: 'nd', git: 'gt', python: 'py',
} as const

export const installTargetCodes = {
  ...legacyInstallTargetCodes, deepseek: 'ds', antigravity: 'ag', antigravityDesktop: 'agd',
} as const

export const installStepCodes = {
  check: 'ck',
  download: 'dl',
  verify: 'vf',
  install: 'in',
  configure: 'cf',
  launch: 'op',
} as const

export const installReasonCodes = {
  unreachable: 'net',
  interrupted: 'cut',
  permission: 'perm',
  blocked: 'blk',
  'disk-full': 'disk',
  integrity: 'hash',
  'missing-node': 'node',
  'unsupported-os': 'os',
  cancelled: 'cancel', // 只用于识别客户取消，不计入失败。
  timeout: 'time',
  busy: 'busy',
  unknown: 'unk',
} as const

export type InstallFailureStep = keyof typeof installStepCodes
export type InstallFailureReason = keyof typeof installReasonCodes
export type InstallFailureStepCode = typeof installStepCodes[InstallFailureStep]
export type InstallFailureReasonCode = typeof installReasonCodes[InstallFailureReason]

export type AppxInstallTarget = 'codexDesktop' | 'claudeDesktop'
type AppxFailureReason = Exclude<InstallFailureReason, 'missing-node'>
export type AppxInstallOutcome = 'ok' | Exclude<AppxFailureReason, 'cancelled'>

// Windows Appx 部署错误表。这里只映射能确定的原因，通用注册失败、1603 等不猜成权限不足。
// https://learn.microsoft.com/windows/win32/appxpkg/troubleshooting
const appxReasons = new Map<number, AppxFailureReason>([
  [0x80073cf4, 'disk-full'], [0x80070070, 'disk-full'],
  [0x80073d00, 'busy'], [0x80073d02, 'busy'], [0x80070020, 'busy'],
  [0x80070005, 'permission'], [0x80073d28, 'permission'],
  [0x80073d01, 'blocked'], [0x80073d06, 'blocked'], [0x80073d0a, 'blocked'],
  [0x80073d21, 'blocked'], [0x80073d22, 'blocked'], [0x80073d23, 'blocked'], [0x800706d9, 'blocked'],
  [0x80073cfd, 'unsupported-os'], [0x80073d10, 'unsupported-os'],
  [0x80073cf2, 'integrity'], [0x80073d04, 'integrity'], [0x80080206, 'integrity'],
  [0x80096010, 'integrity'], [0x800b0100, 'integrity'], [0x800b0109, 'integrity'],
  [0x80073d1c, 'timeout'], [0x800705b4, 'timeout'],
  [0x80073cf8, 'cancelled'], [0x800704c7, 'cancelled'],
  // 安装代理自己约定的退出码，和其他安装程序里的同号错误分开。
  [13, 'integrity'], [740, 'permission'], [2225, 'permission'], [1223, 'cancelled'],
])

export function appxInstallReason(exitCode: number | undefined): AppxFailureReason {
  return exitCode === undefined ? 'unknown' : appxReasons.get(exitCode) ?? 'unknown'
}
