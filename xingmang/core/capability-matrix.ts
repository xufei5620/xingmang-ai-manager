import type { UiCapabilityMatrixEntry } from './common'

/**
 * M1-01 第一、二批（对话、充值与订阅、应用中心、主会话派活与续接）统一接口方法全集（共 64 项）。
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
  'appCenter.listApps',
  'appCenter.setMyApps',
  'appCenter.getAppResumeSnapshot',
  'appCenter.getOverviewSnapshot',
  'appCenter.notifyViewVisibility',
  'appCenter.setOverlayState',
  'appCenter.acknowledgeAlert',
  'appCenter.subscribe',
  'orchestration.listProjects',
  'orchestration.setProjectCollapsed',
  'orchestration.listRuns',
  'orchestration.getRunDetail',
  'orchestration.submitTaskPlan',
  'orchestration.confirmTaskPlan',
  'orchestration.queryProgress',
  'orchestration.handleSubtaskDecision',
  'orchestration.getFileConflictVersions',
  'orchestration.resolveFileConflict',
  'orchestration.sendMessageToSession',
  'orchestration.getMessageStatus',
  'orchestration.keepWorkerOpen',
  'orchestration.interveneInWorker',
  'orchestration.stopRunOrWorker',
  'orchestration.confirmFreshReopen',
  'orchestration.computeSplitLayout',
  'orchestration.getContinueOptions',
  'orchestration.switchProviderContinue',
  'orchestration.subscribe',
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
  'appCenter.listApps': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '返回左侧应用中心标识清单（含 compare、companion、mail、remote）与可用性、自选归属及后台保留约定，待主进程总览接入核实。',
  },
  'appCenter.setMyApps': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '更新当前账号自选加入「我的应用」的应用标识列表并广播 my-apps-changed，持久化同步归主进程。',
  },
  'appCenter.getAppResumeSnapshot': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '切换回指定应用时一次获取进行中任务、当前步骤、待客户点头事项与后台提醒，草稿按账号切换清理。',
  },
  'appCenter.getOverviewSnapshot': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '聚合应用中心各页面活跃任务与待确认总数，真实宿主切换调度待主进程接入。',
  },
  'appCenter.notifyViewVisibility': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '离开或返回页面仅更新视图可见态，绝不触发任务取消（cancelledCount 恒为 0）。',
  },
  'appCenter.setOverlayState': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '充值或设置盖层打开时记录隔离画布让位态且不授予任何额外能力，真实窗口叠加待桌面真机核实。',
  },
  'appCenter.acknowledgeAlert': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '确认指定应用后台提醒后返回更新后的切回恢复快照。',
  },
  'appCenter.subscribe': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'partial', macos: 'partial', linux: 'partial' },
    note: '假数据事件总线已覆盖可见性变化、恢复刷新与切号清草稿通知；真实主进程总线待 M1-02/M1-10 接入。',
  },
  'orchestration.listProjects': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按当前登录账号隔离项目与会话，直接输出规范化 dispatchTargetHandle 且仅含原生聊天与内置终端。',
  },
  'orchestration.setProjectCollapsed': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '持久化或切换指定项目工作区的展开与收起状态，跨平台持久化桥接归 M1-10。',
  },
  'orchestration.listRuns': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按项目查询含已完成与已停止在内的历史派活任务单分页列表，真库查询归 M1-10。',
  },
  'orchestration.getRunDetail': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '获取待确认计划 pendingPlan、主/子会话树与等待列表 waits、待消费回执、文件改动归属与分屏树。',
  },
  'orchestration.submitTaskPlan': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '对应专用提交清单工具，强制校验三要素、项目边界、安装状态预检及含主会话自改行的并行串行判定。',
  },
  'orchestration.confirmTaskPlan': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '客户点确认并开始派活后，经账号/工作区/计费来源/权限四要素复核再启动可并行任务，始终禁用主会话代批权限。',
  },
  'orchestration.queryProgress': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '严格只读查询当前任务进度、等待计时、清单外空闲修改及外部手改标识。',
  },
  'orchestration.handleSubtaskDecision': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '界面侧只代表客户本人，绑定单轮 dispatchId 与一次性回执推进通过/返工/答复/批准权限；主会话仅走专用工具入口，身份由主进程定。',
  },
  'orchestration.getFileConflictVersions': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '读取同一冲突文件先改或客户版与后改版内容供双版对照；前一版未留住时如实返回不可用提示。',
  },
  'orchestration.resolveFileConflict': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '由客户在冲突双版中决定留原来或用新的，并解除对应文件的等待阻塞；真实写盘合回归 M1-10。',
  },
  'orchestration.sendMessageToSession': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按单条消息与精确收件方写入编排投递并拒收外部独立桌面端。',
  },
  'orchestration.getMessageStatus': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '按单条消息加精确收件方核对真实五态，未读全文及可恢复失败回合挂起严格留在 queued。',
  },
  'orchestration.keepWorkerOpen': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '切换临时子会话自动收起保留状态，点名复用的原会话永不触发自动收起。',
  },
  'orchestration.interveneInWorker': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '在临时子会话直接插话发送消息并自动取消其自动收起倒计时。',
  },
  'orchestration.stopRunOrWorker': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '单停子任务时补发主会话通知，停借用会话不伤原对话，未停清前绝不宣称全部已停。',
  },
  'orchestration.confirmFreshReopen': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '重开失败退回新开前强制拦停并明示非原对话，仅经客户确认后新建会话并保留原任务关联。',
  },
  'orchestration.computeSplitLayout': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'partial', macos: 'partial', linux: 'partial' },
    note: '纯计算 1/2/3/4/5+ 格二叉树排版规则及过窄窗格警告，宿主实际窗格渲染待 M1-10 接入。',
  },
  'orchestration.getContinueOptions': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '仅收 sessionHandle，由主进程核实实际中断原因（未断为 null）并签发一次性 candidateId 候选列表，绝不自动切换。',
  },
  'orchestration.switchProviderContinue': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'unverified', macos: 'unverified', linux: 'unverified' },
    note: '仅收 sessionHandle、一次性 candidateId 与权限档位，候选过期或已用过直接报错，保守收紧权限并披露三层历史边界。',
  },
  'orchestration.subscribe': {
    sites: { xm: 'supported', api: 'supported' },
    platforms: { windows: 'partial', macos: 'partial', linux: 'partial' },
    note: '假数据事件总线支持任务、消息与客户拍板提醒；真实主进程与底层运行时桥接归 M1-10。',
  },
}
