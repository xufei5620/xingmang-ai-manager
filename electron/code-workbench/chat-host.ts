import type { NativeChatHostedAccess, NativeChatService } from '../native-chat/service'

/**
 * 智能编程向首页那一份对话服务要的几样。对话是客户自己开、自己在界面里发的，跟首页开的一样进历史，
 * 进程、换账号、退出、在跑几个都由首页那一份管，这里不启动任何工具，也不碰密钥。所以不走
 * `hostedChats`：那是替客户在后台发消息用的，走那边会把客户自己发的记成后台任务。
 *
 * 每个项目的文件夹是客户在系统选择框里选的，由这边记着：对话服务给的文件夹许可只能用一次，
 * 重新打开软件以后也不认，所以每开一段新对话、每接回一段旧对话，都拿这边记着的路径再要一次。
 * `hosted` 收完整路径，只在主进程里用。
 */
export interface CodeWorkbenchChat extends Pick<NativeChatService, 'createConversation' | 'getProviderOptions' | 'subscribe' | 'getActiveTurns'> {
  readonly hosted: Pick<NativeChatHostedAccess, 'grantFolder' | 'restore'>
}
