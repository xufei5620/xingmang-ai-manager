import type { AccountKind } from '../../../core/account-contract'
import type { HelpArticle, HelpCategory, HelpStep } from './types'

export const helpCategories: ReadonlyArray<HelpCategory> = [
  { id: 'install', icon: 'download', label: '安装与更新' },
  { id: 'account', icon: 'wallet', label: '账号与充值' },
  { id: 'chat', icon: 'message-circle', label: '对话与编程' },
  { id: 'tasks', icon: 'calendar-clock', label: '助手与任务' },
  { id: 'image', icon: 'brush', label: '画布与图片' },
  { id: 'network', icon: 'wifi', label: '网络与连接' },
]

// 和主进程 checkItemId 给出的检测编号对应，不能把所有代理问题都当成可清除的设置。
const proxyIssues = ['proxy', 'system-proxy-software', 'claude-settings-proxy', 'clash-verge-tun']

/** 没读到账号类型时只给通用步骤，不能先闪出另一个登录入口。 */
export function helpStepsForAccount(article: HelpArticle, kind?: AccountKind): readonly HelpStep[] {
  if (article.id === 'subscription' && kind) {
    const text = kind === 'legacy'
      ? '使用订阅对应分组的 API Key 时，费用从该套餐额度中扣除。其他分组按余额计费。'
      : '如果“订阅套餐”里显示“扣费顺序”，可选择“优先使用订阅”或“优先使用余额”。选“仅使用订阅”或“仅使用余额”时，额度用完不会自动换另一种。'
    return [...article.steps, { text }]
  }
  if (article.id === 'password' && kind) {
    return kind === 'legacy' ? [
      { text: '在登录页点“在官网重置密码”，按网页提示用注册邮箱找回密码。' },
      { text: '重置完成后回到登录页，输入新密码登录。' },
    ] : [
      { text: '在密码登录页点“忘记密码？”，填入注册邮箱，点“发送邮件”。没收到邮件时，先检查垃圾邮件。' },
      { text: '复制邮件里的重置链接，不要直接打开。回到星芒粘贴链接或邮件全文，设置新密码，点“保存并登录”。' },
    ]
  }
  return article.steps
}

/** 随软件带着的常见问题，断网时也看得到。编号会被别处引用，改字不改编号。 */
export const helpArticles: ReadonlyArray<HelpArticle> = [
  {
    id: 'home-chat',
    categoryId: 'chat',
    title: '怎么在首页和 AI 对话？',
    keywords: '首页对话 聊天 提问 发送 扣费 停止 中断 改文件 权限',
    steps: [
      { text: '在“首页”选好 AI，输入问题。如果能设置权限，输入框左下方会显示当前模式。把鼠标移上去会提示“权限”，点开就能看每种模式允许 AI 做什么。' },
      { text: '例如，Codex 在“请求审批”模式下也能直接修改或删除项目文件。看到修改请求时，先核对文件名和改动，不同意就点“拒绝”。' },
      { text: '点输入框右下角的向上箭头（“开始”）发送问题。AI 按实际用量计费，中途停止也可能扣费。' },
      { text: '想中断回答就点输入框右下角的方块图标（“停止”）。断线后从“历史对话”回到原来的对话。如果提示“发送结果未确认”，先看有没有回复，别急着再发。', action: { label: '历史对话', target: 'history' } },
    ],
  },
  {
    id: 'teamwork',
    categoryId: 'chat',
    title: '怎么让多个 AI 分工做一件事？',
    keywords: '多 AI 分工 多AI分工 协作 合作 拆分任务 由另一个 AI 检查 扣费 停止 继续 改文件',
    steps: [
      { text: '在“应用中心”打开“多 AI 分工”，写清要交付什么，点右下角向上箭头（“开始”）让主 AI 拆分任务。生成清单时就可能扣费。' },
      { text: '在“任务清单”里核对每项交给谁、会新建或修改哪些文件。' },
      { text: '有多个 AI 能接任务时，“由另一个 AI 检查”默认开启，检查按实际用量计费。如果不需要检查，请在执行前关闭。只有一个 AI 能接任务时，不显示检查开关。' },
      { text: '再点清单里的“开始”才会执行。AI 可能直接改动工作文件夹里的文件。执行和汇总也按实际用量计费。' },
      { text: '输入框为空时，点右侧的方块图标（“停止”）可以中断分工。清单没生成时可点“重新生成”。' },
      { text: '执行中断后，先在右侧“文件”里核对改动。整组停下时，右上角的“继续”会恢复所有已停或中断的子任务。' },
      { text: '只处理某个中断的任务时，已有进展可点“继续”，没有进展可点“重试”。继续、重试和重新生成清单都会发出新请求，可能再次扣费。' },
    ],
  },
  {
    id: 'group-chat',
    categoryId: 'chat',
    title: '怎么在 AI 群聊里比较答案？',
    keywords: '群聊 群聊怎么用 多个回答 对比版本 同时提问 扣费 全部停止 采用此版本 写入文件',
    steps: [
      { text: '在“应用中心”打开“AI 群聊”。如果还在上次的对话里，点“新建群聊”。输入问题，勾选想比较的 AI。' },
      { text: '点输入框左下方的文件夹按钮，默认显示“新建文件夹”或当前文件夹名，打开“项目文件夹”菜单。只想提问就选“不使用文件夹”。选已有文件夹时，各个 AI 都能读取文件，分别在副本上修改。' },
      { text: '看清选了几个 AI，再点右下角向上箭头（“发送”）。每个 AI 分别计费。' },
      { text: '显示“正在准备项目文件”时，点“取消”可以中止准备。AI 开始回答后，点输入框右下角的方块图标（“全部停止”）可以一起叫停。' },
      { text: '底部出现待确认卡片时，卡片上的“停止”只停上方标出的那一家。其他 AI 可能还在运行和扣费。看到“未确认停止”时，可点“再次停止”。' },
      { text: '中断后，按各个 AI 的提示点“继续”或“重试”。两种操作都可能再次扣费，只选还需要的回答。' },
      { text: '有文件版本时，点“采用此版本”并核对目标文件夹和清单。有改动时点“写入”，文件已一致时点“采用”。' },
    ],
  },
  {
    id: 'bots',
    categoryId: 'tasks',
    title: '怎么让 Bot 定期帮我做事？',
    keywords: '机器人 助手 自动整理 定时 扣费 停止 暂停 文件整理 试运行 打开表格 保存文件 发送给 AI 的文件',
    steps: [
      { text: '在“应用中心”打开“Bot”。已有助手时先点“新建 Bot”。点示例只会填入文字。写下要求，例如每天晚上汇总销售表并生成表格文件，再点右侧向上箭头（“生成配置”）。' },
      { text: '汇总销售表时，在“权限”下点“选择”，选表格所在的文件夹。打开“允许访问此文件夹”开关，在“发送给 AI 的文件”里只勾选需要分析的文件。' },
      { text: '核对执行时间，选好可用的 AI。如果启用了网页访问，还要添加允许访问的网站。确认后点“试运行”。生成配置、试运行和定时执行都可能扣费。' },
      { text: '试运行结果里有“打开表格”按钮时，请在启用前点它，这时才会保存并打开文件。如果只有纯文字或表格预览，没有附件，就不会生成文件。' },
      { text: '满意后点“确认并启用”。正式运行时，Bot 生成的表格文件会自动保存到输出文件夹。如果提示找不到文档文件夹，点开表格后可另选保存位置。' },
      { text: '自定义任务不会改动你选的原文件。“文件整理”会移动文件，请先核对方案再点“确认整理”。' },
      { text: '生成配置或试运行时可点“停止”。启用后可在详情里点“暂停”。如果没收到回复，上次可能已扣费，点“继续”会再发一次，也可以选“放弃本次”。' },
    ],
  },
  {
    id: 'mail-report',
    categoryId: 'tasks',
    title: '怎么查看每天的邮件汇报？',
    keywords: '每日汇报 每日邮件 邮箱 邮件总结 摘要 扣费 停止 断开',
    steps: [
      { text: '在“应用中心”打开“邮件汇报”，按“选择邮箱”的提示选好邮箱，填入邮箱地址和授权码或应用专用密码，点“连接”。' },
      { text: '在“隐私过滤”中设置要排除的邮件，选好“每日更新时间”和“分析模型”。' },
      { text: '点“同意并开始”后，星芒会立即整理首份汇报。有邮件通过过滤时，AI 会分析这些邮件的标题和正文，可能当场按实际用量扣费。' },
      { text: '显示“分析中”时，请等待分析完成。如果汇报列表为空，星芒也没有在整理邮件，可以点“立即更新”。' },
      { text: '在“每日汇报”下点日期，再点邮件查看原文。查看已有汇报不会重新分析，也不会再次扣费。' },
      { text: '汇报不会改你的文件，也不会删除邮箱里的邮件。分析中断后先看提示，点“重新分析”可能再次扣费。' },
      { text: '启用汇报后，进入“汇报设置”，点邮箱旁的“断开”并确认，会永久删除这个邮箱在本机的授权码、邮件、汇报和提醒。断开最后一个邮箱后，每日汇报就会停止。' },
    ],
  },
  {
    id: 'automations',
    categoryId: 'tasks',
    title: '怎么设置和停止自动任务？',
    keywords: '定时任务 自动执行 计划 每天 扣费 停止 取消 暂停 继续 文件 待回答 待确认',
    steps: [
      { text: '打开“自动任务”，点“新建任务”，写下任务内容，选好 AI，设置“执行时间”，点“创建”。到时请保持电脑开机并打开星芒。' },
      { text: '点“试运行”会实际执行一次，和定时执行一样可能扣费。想中止试运行，可以点“正在试运行”提示里的“取消”。' },
      { text: '只想停这一次，点“停止”。关掉任务卡片上的开关后，任务就不会再定时运行。如果任务正在排队或执行，星芒也会尝试停止它。已发出的请求仍可能扣费。' },
      { text: '停用后，仍需到“执行记录”里单独处理待办。看到“待回答”就点“回答”。任务可能修改文件，看到“待确认”时，点“查看”核对要改什么，再决定是否允许。' },
      { text: '若显示“结果未确认，请查看对话”，AI 可能仍在运行和扣费。先核对对话和文件，别重复运行。' },
      { text: '已中断的任务，已有进展且能接回原对话时可点“继续”，否则可按提示点“重试”。两者都会发出新请求，可能再次扣费。' },
    ],
  },
  {
    id: 'canvas',
    categoryId: 'image',
    title: '怎么用无限画布画图？',
    keywords: '画布 生图 生成图片 保存 重命名 创建副本 素材 文件夹 扣费 停止 中断 找回 查询结果 重新保存 重试',
    steps: [
      { text: '在“应用中心”打开“无限画布”。首次提示设置素材文件夹时，点“选择位置”，选好文件夹再点“使用此位置”。' },
      { text: '在“全部画布”里点“新建画布”。新建空画布不扣费，什么都没改就离开不会保存。添加内容后会自动保存。' },
      { text: '点画布名称选“重命名”，改名后空画布也会保存。选“创建副本”会保存原画布和副本。画布和图片保存在素材文件夹。' },
      { text: '打开“生成图片”，输入画面描述，点“生成”。生成图片按用量扣费。点“停止”只能取消还在排队的图片，已经发出的仍可能扣费。' },
      { text: '生成后，把鼠标移到图片上，点“添加到画布”。如果没有打开的画布，星芒会使用最近的可用画布，或新建一张。' },
      { text: '看到“结果待核对”就点“查询结果”，看到“图片没有存下来”就点“重新保存”。这两步只尝试从本机暂存或仍有效的下载链接找回图片，不会再次扣费。' },
      { text: '没找回原图时，先到设置里的用量明细核对费用。点“重试”会重做这一张，点“重新生成”会重做这一组，都可能再次扣费。' },
    ],
  },
  {
    id: 'classic',
    categoryId: 'install',
    title: '怎么回到经典界面？',
    keywords: '旧版 老界面 切换 切回经典界面 重启 打不开 扣费 停止',
    steps: [
      { text: '试用版可以切换界面，正式版没有这个选项。请先保存文件，等任务做完。切换本身不扣费，也不会改动项目文件。' },
      { text: '在 Windows 上右键点任务栏通知区的星芒图标，在 Mac 上点菜单栏的星芒图标。选“切回经典界面”，按提示重新启动。要换回来，在同一处选“切回 1.0 新界面”。' },
      { text: '从图标切换时，如果提示还有任务，点“等待完成”可暂不切换。正在安装工具时，点“继续安装”可暂不切换。确定可以中断再点“仍然退出”。' },
      { text: '如果退出时询问是否安装更新，想先切换界面可选“退出，下次再安装”。如果星芒先安装了更新，更新后仍是原来的界面，请重新打开星芒，再从图标处切换一次。' },
      { text: '界面加载失败时，先点“重新加载”。如果仍然打不开，且页面上有“切回经典界面”，也可以从这里切换。若提示任务将停止，点“取消”暂不切换，或点“切回并重新启动”确认切换。' },
      { text: '重开后先核对任务结果，已经产生的用量仍可能扣费。' },
    ],
  },
  {
    id: 'tool-install',
    categoryId: 'install',
    title: 'AI 工具安装失败',
    keywords: '装不上 卡住 报错 下载慢 空间不足 权限',
    issueIds: ['disk'],
    steps: [
      { text: '在“AI 智能体”点卡片上的失败提示，查看具体原因。提示空间不足时，先清理提示中指定的磁盘。再按卡片提示重试或继续安装。', action: { label: 'AI 智能体', target: 'agents' } },
      { text: '下载较慢或中断时，在“网络设置”里找到“下载源”，试试“自动”或“国内”，然后重试。', action: { label: '网络设置', target: 'network-settings' } },
      { text: '仍无法安装时，打开“检测修复”并开始检测。根据结果补齐缺少的运行环境。', action: { label: '检测修复', target: 'diagnosis' } },
    ],
  },
  {
    id: 'antivirus',
    categoryId: 'install',
    title: '安装文件被安全软件拦截',
    keywords: '杀毒 误报 病毒 隔离 拦截 360 火绒',
    steps: [
      { text: '先查看安全软件的拦截记录，核对文件名称、来源和拦截原因。来源不明或不确定是否安全时，请停止安装并联系客服。' },
      { text: '处理好拦截后，在“AI 智能体”找到工具。安装失败时按卡片提示点“重试”，尚未安装时点“安装”。', action: { label: 'AI 智能体', target: 'agents' } },
    ],
  },
  {
    id: 'tool-crash',
    categoryId: 'install',
    title: 'AI 工具打开后闪退',
    keywords: '打不开 没反应 窗口 关闭',
    issueIds: ['node'],
    steps: [
      { text: '运行检测修复，检查运行环境与配置文件。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '在“AI 智能体”点工具卡片上的三个点（管理）。只有部分由星芒安装的命令行工具提供“重新安装”。如果没有这个按钮，请记下闪退时的提示并联系客服。', action: { label: 'AI 智能体', target: 'agents' } },
    ],
  },
  {
    id: 'update',
    categoryId: 'install',
    title: '更新失败或无法重启更新',
    keywords: '升级 版本 下载 卡在',
    steps: [
      { text: '打开“版本更新”，确认网络正常后点“检查更新”。按页面提示下载，失败时查看原因，再按提示重试。', action: { label: '版本更新', target: 'updates' } },
      { text: '先保存工作，再点“重启更新”。如果还有任务，选“等待完成”。如果工具正在安装，选“继续安装”。完成后再回到这里重启更新。' },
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
    keywords: '扣费 花费 用量 贵 账单 明细 用量明细',
    steps: [{ text: '在“用量明细”的“使用记录”里选择日期，按时间或请求编号找到这次请求。展开该条记录，查看扣费方式和金额。一次对话可能有多条记录。', action: { label: '用量明细', target: 'usage' } }],
  },
  {
    id: 'subscription',
    categoryId: 'account',
    supportTopic: 'billing',
    title: 'API 与订阅的区别',
    keywords: '套餐 按量 余额 扣费顺序',
    steps: [
      { text: '按量使用 API 时，从余额中扣除实际费用。充值会增加余额。', action: { label: '余额充值', target: 'recharge' } },
      { text: '购买订阅后，可以在套餐范围内使用订阅额度。期限、额度和支付方式以所选套餐为准。', action: { label: '订阅套餐', target: 'subscription' } },
    ],
  },
  {
    id: 'password',
    categoryId: 'account',
    title: '忘记密码或无法登录',
    keywords: '找回 重置 验证码 邮箱',
    steps: [
      { text: '在登录页找到密码找回入口，按页面提示操作。' },
      { text: '未收到邮件时，请确认填写的是注册邮箱，并检查垃圾邮件。' },
    ],
  },
  {
    id: 'api-key',
    categoryId: 'chat',
    title: '提示 API Key 无效',
    keywords: '密钥 失效 401 认证 登录',
    issueIds: ['key', 'provider-claude', 'provider-grok', 'provider-environment-override', 'codex-dotenv', 'workspace-config-override'],
    steps: [
      { text: '打开“检测修复”查看出问题的工具。只有部分项目提供修复按钮，请先看清会改动哪些设置。没有按钮时，按该项提示处理。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '在“AI 智能体”点工具卡片上的三个点（管理），检查“账号来源”。使用自有 API Key 时，可重新选择该项，更换失效的密钥。不要把完整密钥发给别人。', action: { label: 'AI 智能体', target: 'agents' } },
      { text: '使用官方账号的工具需要在该工具内重新登录。管理窗口里有“在终端中打开”时，点它并按工具提示登录。' },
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
    title: '怎样接着上次的对话？',
    keywords: 'codex claude 原生应用 桌面端 命令行 历史 记录 继续',
    steps: [{ text: '打开“历史对话”，找到原来的记录，点开后在星芒里继续。不同工具保存记录的方式不同，命令行或桌面应用里不一定能接着聊。', action: { label: '历史对话', target: 'history' } }],
  },
  {
    id: 'context-full',
    categoryId: 'chat',
    title: '上下文已满',
    keywords: '圆圈 忘记 对话过长 压缩',
    steps: [{ text: '先复制原对话中需要保留的目标、结论和待办。点“新建对话”回到首页，粘贴这些内容，核对后再发送。新对话不会自动带上旧对话的摘要。', action: { label: '新建对话', target: 'new-conversation' } }],
  },
  {
    id: 'image-failed',
    categoryId: 'image',
    title: '图片生成失败',
    keywords: '画图 未扣费 用量明细 查询结果 重新保存 重试 审核 违规',
    steps: [
      { text: '先看失败卡片。显示“未扣费”时，这次没有扣费。显示“可能已扣费，以用量明细为准”时，先按生成时间核对记录。', action: { label: '用量明细', target: 'usage' } },
      { text: '看到“结果待核对”，先点“查询结果”。看到“图片没有存下来”，点“重新保存”。这两步只尝试找回原图，不会再次扣费。' },
      { text: '点“重试”会重新生成一张图，可能再次扣费。内容未通过审核时，先点“修改描述”，确认需要再生成。' },
    ],
  },
  {
    id: 'image-location',
    categoryId: 'image',
    title: '生成的图片保存位置',
    keywords: '下载 文件夹 找不到 我的素材 保存位置',
    steps: [
      { text: '在“应用中心”打开“无限画布”，进入“我的素材”，找到已保存的图片。', action: { label: '无限画布', target: 'canvas' } },
      { text: '点开图片，点“下载”，在系统弹窗里选择保存位置。已经下载过的图片，请到当时选的文件夹里找。' },
    ],
  },
  {
    id: 'offline',
    categoryId: 'network',
    title: '无法连接网络',
    keywords: '断网 连不上 代理 证书 vpn',
    issueIds: ['xingmang-network', 'relay-dns', 'certificate-trust', ...proxyIssues],
    steps: [
      { text: '先确认电脑能打开其他网页。进入“检测修复”，点“开始检测”或“重新检测”，查看网络、代理和证书的检查结果。', action: { label: '检测修复', target: 'diagnosis' } },
      { text: '在“网络设置”里把“线路”设为“自动”，或换一条线路再试。若提示重启后完全生效，先保存工作再重启星芒。', action: { label: '网络设置', target: 'network-settings' } },
    ],
  },
  {
    id: 'proxy',
    categoryId: 'network',
    title: '使用代理软件后无法连接',
    keywords: 'vpn 梯子 加速器 clash',
    issueIds: proxyIssues,
    steps: [
      { text: '如果还要用代理，先打开代理软件并确认它能连接。如果已经停用，请在系统设置中检查网络代理，手动关闭不再使用的那一项。' },
      { text: '打开“检测修复”查看原因。Windows 上，星芒只能清除当前用户指向已停用本机代理的环境变量。确认不再需要且出现修复按钮时再操作，清除后不能撤销。', action: { label: '检测修复', target: 'diagnosis' } },
    ],
  },
]
