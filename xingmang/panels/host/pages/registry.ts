// 接上真数据的页面。在自己那条注释下面加一行：
//   export { mailPage } from './MailPage'
// 要用的领域没接通时，入口自动不显示。完整步骤见 docs/1.0/17-add-a-domain.md。

// 登录和账号（account，不走领域名单）

// 对话（chat，不走领域名单）

// 自动任务（automations）
export { automationsPage } from './AutomationsPage'

// 邮件（mail）
export { mailPage } from './MailPage'

// 手机遥控（remoteControl）
export { phonePage } from './PhoneHostPage'

// 多 AI 分工（teamwork）
export { teamworkPage } from './TeamworkPage'

// AI 群聊（groupChat）
export { groupChatPage } from './GroupChatPage'

// 机器人（bots）
export { botsPage } from './BotsPage'

// AI 智能体（agents）
export { agentsPage } from './AgentsPage'

// 应用中心（appCenter）
export { appCenterPage } from './AppCenterHostPage'

// 第一次打开（firstRun）

// 任务撤回（taskRollback）

// 公告和通知（announcements）

// 消息中心（messages）
export { messagesPage } from './MessagesHostPage'

// 用量（usage）

// 充值付款（payments）

// 发票（invoice）

// 邀请（invites）
export { invitePage } from './InvitePage'

// 灵感和作品（inspiration）

// 插件和技能（skills）
export { skillsPage } from './SkillsPage'

// 画布（canvas）
export { canvasPage } from './CanvasPage'

// 智能编程（coding）
export { codePage } from './CodePage'

// 电脑操控（desktopControl）

// 语音（voice）

// 设置（settings）

// 软件更新（updates）

// 帮助和诊断（diagnostics）
export { helpPage } from './HelpHostPage'

export {}
