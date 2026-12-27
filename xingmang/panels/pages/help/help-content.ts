import type { HelpArticle, HelpCategory } from './types'

export const helpCategories: ReadonlyArray<HelpCategory> = [
  { id: 'install', icon: 'download', label: '安装与更新' },
  { id: 'account', icon: 'wallet', label: '账号与充值' },
  { id: 'chat', icon: 'message-circle', label: '对话与编程' },
  { id: 'image', icon: 'brush', label: '画布与图片' },
  { id: 'network', icon: 'wifi', label: '网络与连接' },
]

/** 随软件带着的常见问题，断网时也看得到。编号会被别处引用，改字不改编号。 */
export const helpArticles: ReadonlyArray<HelpArticle> = [
  {
    id: 'tool-install',
    categoryId: 'install',
    title: 'AI 工具安装失败',
    keywords: '装不上 卡住 报错 下载慢 空间不足 权限',
    issueId: 'disk',
    steps: [
      { text: '确认系统盘剩余空间大于 2 GB。空间不足时，可将工具安装到其他磁盘。', action: { label: '选择安装位置', target: 'agents' } },
      { text: '下载速度较慢或中断时，将下载源切换为“国内”后重试。', action: { label: '网络设置', target: 'network-settings' } },
      { text: '仍无法安装时，运行检测修复，自动补全缺失的运行环境。', action: { label: '检测修复', target: 'diagnosis' } },
    ],
  },
  {
    id: 'antivirus',
    categoryId: 'install',
    title: '安装文件被安全软件拦截',
    keywords: '杀毒 误报 病毒 隔离 拦截 360 火绒',
    steps: [
      { text: '打开安全软件的隔离区或拦截记录，找到星芒 AI，选择“恢复”或“允许”。' },
      { text: '将星芒 AI 的安装目录添加到信任区。' },
      { text: '返回 AI 智能体，重新安装。', action: { label: 'AI 智能体', target: 'agents' } },
    ],
  },
  {
    id: 'tool-crash',
    categoryId: 'install',
    title: 'AI 工具打开后闪退',
    keywords: '打不开 没反应 窗口 关闭',
    issueId: 'node',
    steps: [
      { text: '运行检测修复，检查运行环境与配置文件。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '在 AI 智能体中打开该工具的详情，选择“重新安装”。原有配置会保留。', action: { label: 'AI 智能体', target: 'agents' } },
    ],
  },
  {
    id: 'update',
    categoryId: 'install',
    title: '更新失败或无法重启更新',
    keywords: '升级 版本 下载 卡在',
    steps: [
      { text: '确认网络正常后，重新下载更新。', action: { label: '版本更新', target: 'updates' } },
      { text: '仍有任务进行时不会自动重启，请等待任务完成或先暂停任务。', action: { label: '正在运行', target: 'running-tasks' } },
    ],
  },
  {
    id: 'payment',
    categoryId: 'account',
    supportTopic: 'billing',
    title: '已付款但余额未到账',
    keywords: '充值 没到 支付宝 微信 订单',
    steps: [
      { text: '付款完成后通常 1 分钟内到账，可在订单发票中查看订单状态。', action: { label: '订单发票', target: 'orders' } },
      { text: '订单显示“待支付”但已扣款时，请联系客服，并说明订单号和付款时间。', action: { label: '联系客服', target: 'support' } },
    ],
  },
  {
    id: 'usage',
    categoryId: 'account',
    supportTopic: 'billing',
    title: '查看每次使用的费用',
    keywords: '扣费 花费 用量 贵 账单 明细',
    steps: [{ text: '用量明细按对话汇总，可展开查看每次请求的模型、输入与输出。', action: { label: '用量明细', target: 'usage' } }],
  },
  {
    id: 'subscription',
    categoryId: 'account',
    supportTopic: 'billing',
    title: 'API 与订阅的区别',
    keywords: '套餐 按量 余额 扣费顺序',
    steps: [
      { text: 'API 按实际用量从余额扣费；订阅按月付费，包含固定额度。', action: { label: '余额充值', target: 'recharge' } },
      { text: '购买订阅后，可设置优先使用哪一种。', action: { label: '订阅套餐', target: 'subscription' } },
    ],
  },
  {
    id: 'password',
    categoryId: 'account',
    title: '忘记密码或无法登录',
    keywords: '找回 重置 验证码 邮箱',
    steps: [
      { text: '在登录页选择“忘记密码”，按邮件中的重置链接设置新密码。' },
      { text: '未收到邮件时，请确认填写的是注册邮箱，并检查垃圾邮件。' },
    ],
  },
  {
    id: 'api-key',
    categoryId: 'chat',
    title: '提示 API Key 无效',
    keywords: '密钥 失效 401 认证 登录',
    issueId: 'key',
    steps: [
      { text: '运行检测修复，查看出现问题的项目；能自动处理的，可点击“修复”。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '使用官方账号的工具需要在该工具内重新登录。', action: { label: 'AI 智能体', target: 'agents' } },
    ],
  },
  {
    id: 'slow',
    categoryId: 'chat',
    title: 'AI 响应慢或长时间无响应',
    keywords: '卡 慢 超时 服务繁忙',
    steps: [
      { text: '高峰期部分模型响应较慢，可更换模型，或降低思考强度。' },
      { text: '切换线路后，重新打开正在使用的工具。', action: { label: '网络设置', target: 'network-settings' } },
    ],
  },
  {
    id: 'native-app',
    categoryId: 'chat',
    title: '在原生应用中继续星芒的对话',
    keywords: 'codex claude 桌面端 命令行 历史 记录',
    steps: [{ text: '从星芒发起的对话会同步写入该工具自己的历史记录，可在对应的命令行或桌面应用中继续。', action: { label: '历史对话', target: 'history' } }],
  },
  {
    id: 'context-full',
    categoryId: 'chat',
    title: '上下文已满',
    keywords: '圆圈 忘记 对话过长 压缩',
    steps: [{ text: '输入框右侧的圆圈表示已使用的上下文。接近用满时，建议新建对话，并选择携带摘要。', action: { label: '新建对话', target: 'new-conversation' } }],
  },
  {
    id: 'image-failed',
    categoryId: 'image',
    title: '图片生成失败',
    keywords: '画图 没扣费 审核 违规',
    steps: [
      { text: '生成失败不扣费，可以重试。如果提示“已扣费”，或可以重新下载，请勿重新生成，以免重复扣费。', action: { label: '生成图片', target: 'image-generation' } },
      { text: '提示内容未通过审核时，请修改描述后重新生成。' },
    ],
  },
  {
    id: 'image-location',
    categoryId: 'image',
    title: '生成的图片保存位置',
    keywords: '下载 文件夹 找不到',
    steps: [{ text: '所有作品均保存在“我的素材”，下载的图片位于“图片”文件夹。', action: { label: '我的素材', target: 'assets' } }],
  },
  {
    id: 'offline',
    categoryId: 'network',
    title: '无法连接网络',
    keywords: '断网 连不上 代理 证书 vpn',
    issueId: 'proxy',
    steps: [
      { text: '运行检测修复，检查网络、代理与证书。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '在公司网络中使用时，可能需要添加企业网络证书。', action: { label: '网络设置', target: 'network-settings' } },
    ],
  },
  {
    id: 'proxy',
    categoryId: 'network',
    title: '使用代理软件后无法连接',
    keywords: 'vpn 梯子 加速器 clash',
    issueId: 'proxy',
    steps: [{ text: '关闭代理软件后，系统可能仍保留代理设置，检测修复可以清除。', action: { label: '检测修复', target: 'diagnosis' } }],
  },
]
