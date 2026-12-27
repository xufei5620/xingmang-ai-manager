// 各领域在主进程里怎么建。在自己那条注释下面加一行，名字跟 electron/ui-bridge/domains/registry.ts 里的一样：
//   export { createMailRuntime as mail } from './mail'
// 还没接通的先不要加：没加就不建服务，界面上也没有入口。完整步骤见 docs/1.0/17-add-a-domain.md。

// 自动任务（automations）
export { createAutomationsRuntime as automations } from './automations'

// 邮件（mail）
export { createMailDomainRuntime as mail } from './mail'

// 手机遥控（remoteControl）。没在真手机上试过，先不给客户看：没开放时它回 null。
export { createRemoteControlRuntime as remoteControl } from './remote-control'

// 多 AI 分工（teamwork）
export { createTeamworkRuntime as teamwork } from './teamwork'

// AI 群聊（groupChat）
export { createGroupChatRuntime as groupChat } from './group-chat'

// 机器人（bots）
export { createBotsRuntime as bots } from './bots'

// AI 智能体（agents）
export { createAgentsRuntime as agents } from './agents'

// 应用中心（appCenter）
export { createAppCenterRuntime as appCenter } from './app-center'

// 第一次打开（firstRun）
export { createRegisteredFirstRunRuntime as firstRun } from './first-run'

// 任务撤回（taskRollback）
export { createTaskRollbackRuntime as taskRollback } from './teamwork'

// 公告和通知（announcements）
export { createAnnouncementsRuntime as announcements } from './announcements'
// 消息中心（messages）
export { createMessagesRuntime as messages } from './messages'

// 用量（usage）
export { createUsageRuntime as usage } from './usage'

// 充值付款（payments）
export { createPaymentsRuntime as payments } from './payments'

// 发票（invoice）
export { createInvoiceRuntime as invoice } from './invoice'

// 邀请（invites）
export { createInvitesRuntime as invites } from './invites'

// 灵感和作品（inspiration）
export { createWorksRuntime as works } from './works'

// 插件和技能（skills）
export { createSkillsRuntime as skills } from './skills'

// 画布（canvas）
export { createCanvasRuntime as canvas } from './canvas'

// 智能编程（coding）
export { createCodingRuntime as coding } from './coding'

// 电脑操控（desktopControl）

// 语音（voice）

// 设置（settings）
export { createSettingsRuntime as settings } from './settings'

// 关闭窗口时问一次（closeWindow）
export { createCloseWindowRuntime as closeWindow } from './close-window'

// 账号头像（avatars）
export { createAccessRuntime as access } from './access'
export { createAvatarsRuntime as avatars } from './avatars'

// 素材文件夹（storage）
export { createStorageRuntime as storage } from './storage'

// 软件更新（updates）
export { createDeviceDataRuntime as deviceData } from './device-data'
export { createUpdatesRuntime as updates } from './updates'

// 帮助和诊断（diagnostics）
export { createDiagnosticsRuntime as diagnostics } from './diagnostics'

// 这台电脑上的提示（deviceNotices）
export { createDeviceNoticesRuntime as deviceNotices } from './device-notices'
