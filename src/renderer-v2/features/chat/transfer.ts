import type { VideoStudioProjectFile, XingmangApi } from '../../../../electron/ipc-contract'
import { activeBackgroundWorkKinds } from '../../background-work'
import { runVideoStudioImport } from '../video-studio/library'
import { exportableVideoStudioProjects, importVideoStudioProjects } from '../video-studio/transfer'
import type { Conversation } from './state'
import { chatHistoryLogger, exportableConversations, exportablePhrases, flushChatHistory, importConversationsIntoHistory, loadChatHistory, prepareHistoryForImport, runHistoryImport, settleHistoryWrites, type ChatImportResult, type ChatStorage, type ChatTransferOptions } from './storage'

/**
 * D41：导入要先把聊天页卸下，卸下就把正在回复、出图的那条掐断（出图那条可能照样扣了费）。
 * 聊天在回复时先不动，说这一句。
 */
export const chatReplyingImportMessage = '聊天正在回复，请待回复完成后再导入。'

// B26「合成时不导入」（yoyo 2026-12-15 批的字）：分镜页也挂在「创作」上，导入一卸下，合成、出分镜图就断了。
export const storyboardComposingImportMessage = '视频正在合成，请待合成结束后再导入。'
export const storyboardDrawingImportMessage = '正在生成分镜图片，请待生成结束后再导入。'
const storyboardPlanningImportMessage = '正在编写分镜，请待编写完成后再导入。'
const unsavedImportMessage = '创作页有内容未保存，本次未导入。请先保存后重试。若聊天记录读取失败，请先点击「重新读取」。'

/** 导入的结果：对话那几个数，加上「创作」里的视频导进来几条、放不下几条。 */
export interface ChatTransferImportResult extends ChatImportResult {
  videosAdded: number
  videosSkipped: number
}

/**
 * 设置页「迁移到新电脑」里聊天记录那一半，只在登录后才有（聊天记录按账号分开存）。
 * 聊天页「常用的话」跟聊天记录存在一起，也跟着走；「创作」里的视频（分镜）跟聊天页挂在同一页上，
 * 一起卸下、一起导（「搬作品改」）。
 */
export interface ChatTransfer {
  /** withWorks：作品库一起导出，对话里的图片、视频原样带上（chat/storage.ts 的 ChatTransferOptions）。 */
  exportChat: (options?: ChatTransferOptions) => Promise<{ conversations: unknown[]; phrases: string[]; videoProjects: VideoStudioProjectFile[] }>
  /**
   * 「创作」页上有卸下就会断的事时抛错：聊天在回复或出图（D41），分镜页在编写分镜、合成视频或出分镜图（B26）。
   * 设置页选文件之前先问一次，什么都还没动。
   */
  assertChatIdle: () => void
  importConversations: (conversations: Conversation[], phrases?: readonly string[], videoProjects?: readonly VideoStudioProjectFile[], current?: () => boolean) => Promise<ChatTransferImportResult>
  /**
   * 作品导进来以后把「创作」重新挂一次，对话里原来显示不出来的图、作品库里的作品当场换成导进来的。
   * 还有任务或未保存的修改时保留页面、返回 false，作品已经导入，不再让客户重导。
   */
  reloadCreate: (current?: () => boolean) => Promise<boolean>
}

/**
 * 卸下「创作」页会断掉的事，有就返回那一句。聊天页回复或出图登记的是 'chat'（ChatPage.tsx 的 useBackgroundWork），
 * 分镜页合成视频、出分镜图、编写分镜登记的是 'video-compose'、'video-image'、'video-plan'（useVideoStudio.ts）。
 * 先说视频的：跟退出提示（Shell.tsx）一样，合成最费时，断了最可惜。
 */
function importBlocker(): string | null {
  const pending = activeBackgroundWorkKinds()
  if (pending.includes('video-compose')) return storyboardComposingImportMessage
  if (pending.includes('video-image')) return storyboardDrawingImportMessage
  if (pending.includes('video-plan')) return storyboardPlanningImportMessage
  return pending.includes('chat') ? chatReplyingImportMessage : null
}

function assertChatIdle(): void {
  const message = importBlocker()
  if (message) throw new Error(message)
}

export type ChatTransferBridge = Pick<XingmangApi, 'readAiChatHistory' | 'writeAiChatHistory' | 'readVideoStudioProjects' | 'writeVideoStudioProjects'> & Partial<Pick<XingmangApi, 'reportRendererError'>>

/**
 * unmountChat must take the chat page down synchronously: while it is mounted
 * it holds its own idea of what is saved, and its next autosave would drop the
 * imported conversations again. A chat page shown at the time comes straight
 * back; it, and any opened while the import runs, reads the files only once
 * the import is saved (runHistoryImport).
 */
export function createChatTransfer(bridge: ChatTransferBridge, storage: ChatStorage, scope: string, unmountChat: () => void): ChatTransfer {
  const api = {
    readHistory: (owner: string) => bridge.readAiChatHistory(owner),
    writeHistory: bridge.writeAiChatHistory,
    ...(bridge.reportRendererError ? { logHistoryProblem: chatHistoryLogger({ reportRendererError: bridge.reportRendererError }) } : {}),
  }
  return {
    async exportChat(options = {}) {
      // 导出读的是存到本机的那份。聊天页自动保存最多晚 2 秒（autosaveMaxWaitMs），回复刚说完就来导出，
      // 以前只等正在写的那次，最后一问一答还在聊天页手上没存，导出的文件里就没有（0.2.24 Mac 验收 R6）。
      // 所以先跟退出前一样让开着的聊天页马上存一次；存失败了原来的文件没动，照旧导出存着的那份。
      await flushChatHistory()
      await settleHistoryWrites()
      const loaded = await loadChatHistory(api, storage, scope)
      if (loaded.warning) throw new Error(`${loaded.warning}，本次未导出`)
      // 视频那一页也登记在 flushChatHistory 里（useVideoStudioLibrary），上面那一下已经把手上攒着的存下了。
      const videos = await bridge.readVideoStudioProjects(scope)
      return { conversations: exportableConversations(loaded.state, options), phrases: exportablePhrases(loaded.state), videoProjects: exportableVideoStudioProjects(videos.projects) }
    },
    assertChatIdle,
    async importConversations(conversations, phrases = [], videoProjects = [], current = () => true) {
      // 选文件、读本机历史和读视频工程都可能等到换号后才返回。旧页面不能再去动新账号的页面和文件。
      function assertCurrent() {
        if (!current()) throw new Error(unsavedImportMessage)
      }
      async function saveBeforeImport(unmount: boolean) {
        assertCurrent()
        assertChatIdle()
        const saved = await prepareHistoryForImport(scope)
        // 两边都存完后再看一次，检查和同步卸页之间不能再让出。
        assertCurrent()
        assertChatIdle()
        if (!saved()) throw new Error(unsavedImportMessage)
        if (unmount) unmountChat()
      }
      // 卸下聊天页前再看一次：设置页先问的那次跟这里隔着选文件、问要不要换掉设置，都要等人。只带作品的文件也看：
      // 作品导完「创作」要重新挂一次，这时拦下来，设置、作品都还没动。
      assertChatIdle()
      if (!conversations.length && !phrases.length && !videoProjects.length) {
        await saveBeforeImport(false)
        return { added: 0, updated: 0, skipped: 0, videosAdded: 0, videosSkipped: 0 }
      }
      // 视频那一边的登记要在卸下之前：重新挂上的「创作」一挂上就读视频，得等这边写完。
      return runVideoStudioImport(scope, () => runHistoryImport(scope, async () => {
        await saveBeforeImport(true)
        await settleHistoryWrites()
        assertCurrent()
        const chat = await importConversationsIntoHistory(api, storage, scope, conversations, phrases, assertCurrent)
        assertCurrent()
        const videos = await importVideoStudioProjects(bridge, scope, videoProjects, assertCurrent)
        return { ...chat, videosAdded: videos.added, videosSkipped: videos.skipped }
      }))
    },
    async reloadCreate(current = () => true) {
      if (!current() || importBlocker()) return false
      const saved = await prepareHistoryForImport(scope)
      if (!current() || importBlocker() || !saved()) return false
      unmountChat()
      return true
    },
  }
}
