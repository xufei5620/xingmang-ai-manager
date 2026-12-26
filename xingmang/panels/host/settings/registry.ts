// 设置里接上真数据的页面，跟 pages/registry.ts 一个办法：在自己那条注释下面加一行，领域没接通时左边自动没有这一项。

// 账号资料（profile）
export { profileSettings } from './local/ProfileSettings'

// 余额充值（recharge）
export { rechargeSettings } from './billing/RechargeSettings'

// 订阅套餐（subscription）
export { subscriptionSettings } from './billing/SubscriptionSettings'

// 用量明细（usage）
export { usageSettings } from './billing/UsageSettings'

// 订单发票（orders）
export { ordersSettings } from './billing/OrdersSettings'

// API Key（api-keys）
export { accessSettings } from './local/AccessSettings'

// 对话偏好（conversation）
export { conversationSettings } from './local/ConversationSettings'

// 电脑操控（desktop-control）

// 通用、外观、按键（general、appearance、shortcuts）
export { appearanceSettings, generalSettings, shortcutSettings } from './local/DeviceSettings'

// 网络、隐私、版本更新（network、privacy、updates）
export { networkSettings } from './local/DeviceSettings'
export { dataSettings } from './local/DataSettings'
export { updateSettings } from './local/UpdateSettings'
