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
