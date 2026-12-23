import type { UiCapabilityMatrixEntry } from './common'

/**
 * M1-01 第一批（对话、充值与订阅）统一接口方法全集。
 * 新增方法时必须同步更新本表、`UI_BACKEND_CAPABILITY_MATRIX` 及对照文档。
 */
export const UI_BACKEND_METHOD_IDS = [
  'chat.listProviders',
  'chat.getDefaultProvider',
  'chat.setDefaultProvider',
  'chat.getProviderOptions',
  'chat.getDefaults',
  'chat.updateDefaults',
  'chat.selectAttachments',
  'chat.removeAttachment',
  'chat.selectProjectFolder',
  'chat.listConversations',
  'chat.getConversation',
  'chat.createConversation',
  'chat.updateConversationOptions',
  'chat.sendMessage',
  'chat.stopTurn',
  'chat.respondInteractiveRequest',
  'chat.openInNativeApp',
  'chat.forkConversationToCli',
  'chat.subscribe',
  'billing.getCapabilities',
  'billing.getBalance',
  'billing.subscribe',
  'billing.topup.getTopupInfo',
  'billing.topup.quoteTopupAmount',
  'billing.topup.createTopupPayment',
  'billing.topup.closePaymentWindow',
  'billing.topup.listTopupOrders',
  'billing.topup.redeemTopupCode',
  'billing.topup.transferAffiliateQuota',
  'billing.topup.openInvoicePortal',
  'billing.subscription.listPlans',
  'billing.subscription.getSelf',
  'billing.subscription.updateBillingPreference',
  'billing.subscription.createSubscriptionPayment',
  'billing.subscription.purchaseWithBalance',
  'billing.subscription.closePaymentWindow',
] as const

export type UiBackendMethodId = (typeof UI_BACKEND_METHOD_IDS)[number]

/**
 * 两套后端域（星芒账号 `xm` / 历史账号 `api`）× 三平台（Windows / macOS / Linux）能力矩阵。
 * 真实桌面端尚未接入实测的项明确标记为 `unverified`，严禁伪报已支持。
 */
export const UI_BACKEND_CAPABILITY_MATRIX: Readonly<Record<UiBackendMethodId, UiCapabilityMatrixEntry>> = {
  'chat.listProviders': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '基于运行环境能力表与工具安装检测，待主进程适配器真机核实。',
  },
  'chat.getDefaultProvider': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '读写全局默认对话工具，原厂商下线时返回失效提醒并自动回落。',
  },
  'chat.setDefaultProvider': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '更新全局默认对话工具并推送目录与默认厂商变更事件。',
  },
  'chat.getProviderOptions': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '读取模型、思考强度、权限档位、交互方式及原生应用入口信息。',
  },
  'chat.getDefaults': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '读取分厂商默认设置；权限档位失效时保守回落到不高于每次询问。',
  },
  'chat.updateDefaults': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '局部合并显式传入项并支持传 null 显式清除覆写，未改字段保留既有提醒。',
  },
  'chat.selectAttachments': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '支持文件选择器、粘贴与拖放统一暂存，只返回引用标识与大小信息；数量与大小上限由后端下发，不识图模型拦截加图。',
  },
  'chat.removeAttachment': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按账号会话校验并移除暂存附件；移除图片后不支持图片模型不再触发对应提示。',
  },
  'chat.selectProjectFolder': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '系统弹窗选择项目目录并只返回目录标识与显示名，未选择时使用默认工作目录。',
  },
  'chat.listConversations': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按当前登录账号隔离会话并支持按厂商过滤与游标分页。',
  },
  'chat.getConversation': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '读取单一会话详情、消息列表、活动轮次及待确认交互请求。',
  },
  'chat.createConversation': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按账号与当前默认配置创建原生对话，校验厂商/模型/权限/交互方式合法性。',
  },
  'chat.updateConversationOptions': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '切换交互方式时与权限档位保持严格正交。',
  },
  'chat.sendMessage': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '经余额/工具安装校验后进入可观察进行中阶段，流式推送增量为当前账号会话绑定。',
  },
  'chat.stopTurn': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '核对进行中轮次标识后即时中止流式生成，仅发出唯一停止终态事件。',
  },
  'chat.respondInteractiveRequest': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '严格核对账号会话版本与当前待答请求，无效选项保留待答问题不结束等待。',
  },
  'chat.openInNativeApp': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unsupported' },
    note: 'Linux 端暂不开放从界面直接打开原生桌面应用；双端桌面可见性待实测核实。',
  },
  'chat.forkConversationToCli': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '每次复制均生成独立命令行继续引用，保持原界面对话完全不变，跨平台细节待核实。',
  },
  'chat.subscribe': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'partial', macos: 'partial', linux: 'partial' },
    note: '假数据与会话版本总线已实现事件订阅与切号零副作用；真实桌面端事件桥接与宿主生命周期待 M1-02 核实。',
  },
  'billing.getCapabilities': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '两套账号服务域支持项不同，按当前服务域精确返回能力开关。',
  },
  'billing.getBalance': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '星芒账号按原始整数单位换算展示美元；历史账号直接保留原始美元浮点不取整。',
  },
  'billing.subscribe': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'partial', macos: 'partial', linux: 'unverified' },
    note: '假数据事件订阅与双端充值终态事件窗口已有基础；统一账号域订阅广播总线与 Linux 端待 M1-02 核实。',
  },
  'billing.topup.getTopupInfo': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '返回可用付款渠道、最低限额、档位与折扣或赠送倍率，按主进程开关过滤暂停方式。',
  },
  'billing.topup.quoteTopupAmount': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '星芒账号返回折后实付金额，历史账号按渠道费率向上取两位小数。',
  },
  'billing.topup.createTopupPayment': {
    sites: { xm: 'supported', api: 'partial' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '按量充值仅走易支付渠道，历史账号渠道受限；实付金额与试算完全一致。',
  },
  'billing.topup.closePaymentWindow': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '仅针对当前活动结账窗口发出一次关窗事件，无窗口或重复关闭不再推送。',
  },
  'billing.topup.listTopupOrders': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '支持分页与订单号搜索，待支付与失败订单完成时间保持为 null。',
  },
  'billing.topup.redeemTopupCode': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '已使用过的兑换码再次提交明确拒绝且不重复入账。',
  },
  'billing.topup.transferAffiliateQuota': {
    sites: { xm: 'supported', api: 'partial' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '星芒账号接收正整数原始额度单位；历史账号允许正数小数美元但必须全额一次转入。',
  },
  'billing.topup.openInvoicePortal': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '由主进程根据当前登录账号打开隔离窗口，不接收渲染层传入地址。',
  },
  'billing.subscription.listPlans': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '无可选套餐时返回空数组，套餐名称与档位保持服务端原值。',
  },
  'billing.subscription.getSelf': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '严格区分无套餐/未订阅/已订阅三态，以及已知/不限量/未知三态剩余额度。',
  },
  'billing.subscription.updateBillingPreference': {
    sites: { xm: 'supported', api: 'unsupported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '仅星芒账号支持切换扣费顺序，历史账号明确返回 UNSUPPORTED。',
  },
  'billing.subscription.createSubscriptionPayment': {
    sites: { xm: 'supported', api: 'partial' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '星芒账号支持易支付与外部直付渠道；历史账号仅支持易支付且必须提供支付方式。',
  },
  'billing.subscription.purchaseWithBalance': {
    sites: { xm: 'supported', api: 'unsupported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '仅星芒账号支持钱包余额购买套餐，历史账号明确返回 UNSUPPORTED。',
  },
  'billing.subscription.closePaymentWindow': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'supported', macos: 'supported', linux: 'unverified' },
    note: '与按量充值共用安全结账窗生命周期，关闭只上报当次未关订单一次。',
  },
}
