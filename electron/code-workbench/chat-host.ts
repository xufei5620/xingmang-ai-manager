import type { NativeChatService } from '../native-chat/service'
import type { ChatDomainService, ChatErrorCode, ChatProjectFolderRef } from '../ui-bridge/core/chat-contract'
import type { UiResult } from '../ui-bridge/core/common'

/**
 * 智能编程向首页那一份对话服务要的几样。对话是客户自己开的，跟首页开的一样进历史，进程、换账号、
 * 退出都由对话服务管，这里不启动任何工具，也不碰密钥。
 *
 * 每个项目的文件夹是客户在系统选择框里选的，由这边记着：对话服务给的文件夹许可只能用一次，
 * 重新打开软件以后也不认，所以每开一段新对话、每接回一段旧对话，都拿这边记着的路径再要一次。
 */
export interface CodeWorkbenchChat extends Pick<ChatDomainService, 'createConversation' | 'getProviderOptions' | 'subscribe'>, Pick<NativeChatService, 'getActiveTurns'> {
  /** 这两样收完整路径，只在主进程里用。 */
  readonly hosted: {
    grantFolder(projectPath: string): Promise<UiResult<ChatProjectFolderRef, ChatErrorCode>>
    restore(conversationId: string, projectPath: string): Promise<UiResult<unknown, ChatErrorCode>>
  }
}

/** 对话服务还没有给主进程用的那几样（`hosted`）时回 null，智能编程就不出入口。 */
export function connectWorkbenchChat(service: NativeChatService | null): CodeWorkbenchChat | null {
  const hosted: unknown = service && 'hosted' in service ? service.hosted : null
  if (!service || !hosted || typeof hosted !== 'object' || !('grantFolder' in hosted) || !('restore' in hosted)) return null
  return service as NativeChatService & Pick<CodeWorkbenchChat, 'hosted'>
}
