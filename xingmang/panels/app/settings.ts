import type { IconName } from '../ui/Icon'
import type { FeatureId, OpenFeatures } from './features'

export const settingsSectionIds = [
  'profile',
  'recharge',
  'subscription',
  'usage',
  'orders',
  'api-keys',
  'conversation',
  'desktop-control',
  'general',
  'appearance',
  'shortcuts',
  'network',
  'privacy',
  'updates',
] as const

export type SettingsSectionId = typeof settingsSectionIds[number]

interface SettingsSectionMeta {
  label: string
  icon: IconName
  /** 哪一块功能开放了才有这一页。 */
  feature: FeatureId
  /** 名字里没有、但客户可能会搜的词。 */
  keywords: string
}

/** 左边的名字就是右边的标题，两处都从这里取。 */
export const settingsSections: Readonly<Record<SettingsSectionId, SettingsSectionMeta>> = {
  profile: { label: '账号资料', icon: 'user-round', feature: 'settings', keywords: '安全密码设备头像登录' },
  recharge: { label: '余额充值', icon: 'wallet', feature: 'recharge', keywords: '付款支付宝微信充值码充值记录按量' },
  subscription: { label: '订阅套餐', icon: 'calendar-check', feature: 'subscription', keywords: '购买订阅按月续订到期额度扣费顺序' },
  usage: { label: '用量明细', icon: 'chart-column', feature: 'usage', keywords: '账单花费使用记录请求模型导出' },
  orders: { label: '订单发票', icon: 'receipt', feature: 'orders', keywords: '充值记录订阅记录退款开发票抬头税号' },
  'api-keys': { label: 'API Key', icon: 'key-round', feature: 'settings', keywords: '用在其他软件里接口地址' },
  conversation: { label: '对话偏好', icon: 'message-circle', feature: 'settings', keywords: '多 AI 分工检查模型思考强度权限默认厂商工作文件夹自定义指令最新版署名规则' },
  'desktop-control': { label: '电脑操控', icon: 'mouse-pointer-click', feature: 'desktop-control', keywords: '操作本机软件鼠标键盘允许的应用禁止支付网银自动暂停辅助功能屏幕录制' },
  general: { label: '通用设置', icon: 'settings-2', feature: 'settings', keywords: '开机托盘自启启动关闭通知提醒余额不足消息' },
  appearance: { label: '外观设置', icon: 'palette', feature: 'settings', keywords: '主题深色浅色大字模式缩放动画显卡黑屏首页背景大图壁纸天气节日城市' },
  shortcuts: { label: '按键设置', icon: 'keyboard', feature: 'settings', keywords: '键盘说话语音快捷键' },
  network: { label: '网络设置', icon: 'wifi', feature: 'settings', keywords: '线路证书连不上镜像' },
  privacy: { label: '数据隐私', icon: 'shield', feature: 'settings', keywords: '备份换电脑恢复导入导出空间清理日志统计协议' },
  updates: { label: '版本更新', icon: 'refresh-cw', feature: 'updates', keywords: '升级卸载引导' },
}

export interface SettingsGroup {
  title: string
  ids: ReadonlyArray<SettingsSectionId>
}

const groups: ReadonlyArray<SettingsGroup> = [
  { title: '账号', ids: ['recharge', 'subscription', 'usage', 'orders', 'api-keys'] },
  { title: '偏好', ids: ['conversation', 'desktop-control', 'general', 'appearance', 'shortcuts'] },
  { title: '系统', ids: ['network', 'privacy', 'updates'] },
]

const inviteKeywords = '邀请好友返利'

export interface SettingsMatches {
  groups: ReadonlyArray<SettingsGroup>
  /** 邀请好友不在设置里，但客户会来这里搜。 */
  invite: boolean
}

export function isSettingsSectionOpen(id: SettingsSectionId, openFeatures: OpenFeatures): boolean {
  return openFeatures.has(settingsSections[id].feature) && (openFeatures.settingsSections?.has(id) ?? true)
}

/** `only` 有时只列这几页：没登录、没有网络时，跟账号有关的打不开。 */
export function matchSettings(openFeatures: OpenFeatures, query: string, only?: ReadonlySet<SettingsSectionId>): SettingsMatches {
  const wanted = query.trim().toLowerCase()
  const matches = (id: SettingsSectionId) => {
    const { label, keywords } = settingsSections[id]
    return isSettingsSectionOpen(id, openFeatures) && (only?.has(id) ?? true) && (label.toLowerCase().includes(wanted) || keywords.toLowerCase().includes(wanted))
  }
  return {
    groups: groups.map(({ title, ids }) => ({ title, ids: ids.filter(matches) })).filter(({ ids }) => ids.length > 0),
    invite: wanted !== '' && only === undefined && openFeatures.has('invite') && inviteKeywords.includes(wanted),
  }
}
