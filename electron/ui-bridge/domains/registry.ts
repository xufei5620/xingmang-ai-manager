// 1.0 界面能叫到的领域总表。加一个领域，在自己那条注释下面加一行：
//   export { mailDomain as mail } from './mail'
// 别人的行不要动、不要重排：大家同时加，每条中间隔着注释就不会冲突。没有自己那条的，加在最后面。
// 完整步骤见 docs/1.0/17-add-a-domain.md。

// 自动任务（automations）
export { automationsDomain as automations } from './automations'

// 邮件（mail）
export { mailDomain as mail } from './mail'

// 手机遥控（remoteControl）
export { remoteControlDomain as remoteControl } from './remote-control'

// 多 AI 分工（teamwork）
export { teamworkDomain as teamwork } from './teamwork'

// AI 群聊（groupChat）
export { groupChatDomain as groupChat } from './group-chat'

// 机器人（bots）
export { botsDomain as bots } from './bots'

// AI 智能体（agents）
export { agentsDomain as agents } from './agents'

// 应用中心（appCenter）
export { appCenterDomain as appCenter } from './app-center'

// 第一次打开（firstRun）
export { firstRunDomain as firstRun } from './first-run'

// 任务撤回（taskRollback）
export { taskRollbackDomain as taskRollback } from './task-rollback'

// 公告和通知（announcements）
export { announcementsDomain as announcements } from './announcements'
// 消息中心（messages）
export { messagesDomain as messages } from './messages'

// 用量（usage）
export { usageDomain as usage } from './usage'

// 充值付款（payments）
export { paymentsDomain as payments } from './payments'

// 发票（invoice）
export { invoiceDomain as invoice } from './invoice'

// 邀请（invites）
export { invitesDomain as invites } from './invites'

// 灵感和作品（inspiration）
export { worksDomain as works } from './works'

// 插件和技能（skills）
export { skillsDomain as skills } from './skills'

// 画布（canvas）
export { canvasDomain as canvas } from './canvas'

// 智能编程（coding）
export { codingDomain as coding } from './coding'

// 电脑操控（desktopControl）

// 语音（voice）

// 设置（settings）
export { settingsDomain as settings } from './settings'

// 关闭窗口时问一次（closeWindow）
export { closeWindowDomain as closeWindow } from './close-window'

// 账号头像（avatars）
export { accessDomain as access } from './access'
export { avatarsDomain as avatars } from './avatars'

// 素材文件夹（storage）
export { storageDomain as storage } from './storage'

// 软件更新（updates）
export { deviceDataDomain as deviceData } from './device-data'
export { updatesDomain as updates } from './updates'

// 帮助和诊断（diagnostics）
export { diagnosticsDomain as diagnostics } from './diagnostics'

// 这台电脑上的提示（deviceNotices）
export { deviceNoticesDomain as deviceNotices } from './device-notices'
