import os from 'node:os'
import path from 'node:path'
import { dialog, shell } from 'electron'
import { createGroupChatFolders } from '../../group-chat/folder-list'
import { createHostedGroupChatPort } from '../../group-chat/hosted-port'
import { createPagePictureMaker, type PagePictureMaker } from '../../group-chat/page-picture'
import { createGroupChatService } from '../../group-chat/service'
import { GroupChatError, groupChatFailure, groupChatLimits, toGroupChatError, type GroupChatResult } from '../../group-chat/types'
import type { GroupChatDomainService } from '../../ui-bridge/core/group-chat-contract'
import { groupChatDomain } from '../../ui-bridge/domains/group-chat'
import { buildGroupChatMessages, unwrapMessages } from '../../message-center/source-messages'
import { describeRefusedFiles, PickedPictureError, type RefusedFile } from '../../picked-file'
import { createFollowUpDraftStore, startDraftKey } from './follow-up-draft-store'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 用例里换成假的：不开窗口，不碰系统的选择框。 */
export interface GroupChatRuntimeParts {
  readonly pictures?: PagePictureMaker
  pickFolder?(): Promise<string | null>
  reveal?(target: string, kind: 'folder' | 'file'): Promise<void> | void
  readonly home?: string
  readonly stopTimeoutMs?: number
}

export function createGroupChatRuntime(environment: UiDomainEnvironment, parts: GroupChatRuntimeParts = {}): UiDomainRuntime<GroupChatDomainService> | null {
  const { hostOptions, runtimeLog, userDataDirectory } = environment
  const chats = environment.hostedChats()
  const { chatAttachments, documentsDirectory } = hostOptions
  // 没有对话服务就一家也问不了，不出入口。
  if (!chats || !chatAttachments || !documentsDirectory) return null

  const currentLease = () => environment.captureAccount()?.lease ?? null
  const drafts = createFollowUpDraftStore(environment, 'group-chat', groupChatDomain.methods.saveFollowUpDraft.input)
  const startDrafts = createFollowUpDraftStore(environment, 'group-chat-start', groupChatDomain.methods.saveStartDraft.input)
  const pictures = parts.pictures ?? createPagePictureMaker()

  async function pickFolder(): Promise<string | null> {
    const window = environment.mainWindow()
    const options: Electron.OpenDialogOptions = { title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] }
    const result = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    return result.canceled ? null : result.filePaths[0] ?? null
  }

  /** 要贴在主窗口上。单独开一个的话，在 Mac 上点一下主窗口它就沉到后面，看着像没弹出来，再点「添加附件」又被当成重复点击。 */
  async function pickPictures(): Promise<string[]> {
    const window = environment.mainWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    }
    const result = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    return result.canceled ? [] : result.filePaths
  }

  async function reveal(target: string, kind: 'folder' | 'file'): Promise<void> {
    // Mac 上带后缀的文件夹可能是个应用，打开它就是运行它。
    if (kind === 'file' || (environment.platform === 'darwin' && path.extname(target) !== '')) shell.showItemInFolder(target)
    else await environment.externalShell.openPath(target).catch(() => { throw new GroupChatError('FOLDER_UNAVAILABLE') })
  }

  const folders = createGroupChatFolders({
    root: path.join(userDataDirectory, 'group-chat-folders'),
    platform: environment.platform,
    home: parts.home ?? os.homedir(),
    projectsDirectory: () => path.join(documentsDirectory(), '星芒项目'),
    currentLease,
    pickFolder: parts.pickFolder ?? pickFolder,
  })

  const port = createHostedGroupChatPort({
    port: chats.port('group'),
    async readImage({ userId }, attachmentId) {
      // 存的时候已经缩到 2 MB 以内，读的时候会再核对是不是这个账号的。
      const uri = await chatAttachments.readDataUri(userId, attachmentId)
      return { bytes: Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64') }
    },
  })

  const service = createGroupChatService({
    root: path.join(userDataDirectory, 'group-chats'),
    port,
    folders,
    pictures,
    currentLease,
    controlLease: environment.readAccountLease,
    ...(parts.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: parts.stopTimeoutMs }),
    log: (event, code) => runtimeLog.log('warn', 'main', 'group-chat.failed', '群聊有一步没做成', { step: event, code }),
  })

  async function answer<TData>(step: string, work: () => Promise<TData>): Promise<GroupChatResult<TData>> {
    try {
      return { ok: true, data: await work() }
    } catch (error) {
      const failure = toGroupChatError(error)
      runtimeLog.log('warn', 'main', 'group-chat.failed', '群聊有一步没做成', { step, code: failure.code })
      return { ok: false, error: groupChatFailure(failure) }
    }
  }

  /** 上次写到一半断电的，一登录就退回去，不等客户打开群聊那一页。 */
  function recover(): void {
    void service.getSnapshot()
  }

  /** 换完账号、没退成都走这一遍：换了人的停干净，界面没收到的补上，断在半路的退回去。 */
  function catchUp(): void {
    void service.handleAccountChange()
    service.announceMissed()
    recover()
  }

  void environment.accountSessionReady.catch(() => undefined).then(recover)

  return {
    // 批准和提问在主进程里只认编号，内容是对话服务原样给的，跟契约是同一份。
    service: {
      ...service,
      async readStartDraft() {
        const saved = await startDrafts.listFollowUpDrafts()
        return saved.ok ? { ok: true as const, data: saved.data[0] ?? null } : saved
      },
      saveStartDraft: startDrafts.saveFollowUpDraft,
      async start(input) {
        const ticket = environment.captureAccount()
        const result = await service.start(input)
        if (result.ok) await startDrafts.forget(ticket, startDraftKey, input.clientRequestId)
        return result
      },
      listFollowUpDrafts: drafts.listFollowUpDrafts,
      saveFollowUpDraft: drafts.saveFollowUpDraft,
      async followUp(input) {
        const ticket = environment.captureAccount()
        const result = await service.followUp(input)
        if (result.ok) await drafts.forget(ticket, result.data.groupId, input.clientRequestId)
        return result
      },
      async deleteGroup(input) {
        const ticket = environment.captureAccount()
        const result = await service.deleteGroup(input)
        if (result.ok) await drafts.forget(ticket, result.data.groupId)
        return result
      },
      listFolders: () => answer('list-folders', () => folders.list()),
      chooseFolder: () => answer('choose-folder', () => folders.choose()),
      chooseImages: ({ attached, source, files }) => answer('choose-images', async () => {
        const lease = currentLease()
        if (!lease) throw new GroupChatError('UNAUTHENTICATED')
        const remaining = groupChatLimits.images - attached
        if (remaining <= 0) throw new GroupChatError('INVALID_INPUT', `最多附加 ${groupChatLimits.images} 张图片`)
        const refused: RefusedFile[] = []
        const stored = await (files
          ? chatAttachments.drop(lease.userId, remaining, files, groupChatLimits.images, (file) => refused.push(file))
          : source === 'paste'
            ? chatAttachments.paste(lease.userId, remaining, groupChatLimits.images, (file) => refused.push(file))
            : chatAttachments.pick(lease.userId, remaining, pickPictures, groupChatLimits.images, (file) => refused.push(file))
        ).catch((error: unknown) => {
          if (error instanceof PickedPictureError) throw new GroupChatError('INVALID_INPUT', error.customerMessage)
          throw new GroupChatError('INVALID_INPUT', error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : '图片无法读取，请重新选择')
        })
        const images = await Promise.all(stored.map(async ({ assetId, mimeType }, index) => {
          const uri = await chatAttachments.readDataUri(lease.userId, assetId)
          return { attachmentId: assetId, name: `图片 ${attached + index + 1}`, kind: 'image' as const, mimeType, sizeBytes: Math.floor((uri.length - uri.indexOf(',') - 1) * 3 / 4) }
        }))
        const skippedReason = describeRefusedFiles(refused)
        return { images, ...(skippedReason ? { skippedReason } : {}) }
      }),
      async showInFolder(input) {
        const found = await service.locate(input)
        if (!found.ok) return found
        return answer('show-in-folder', async () => {
          await (parts.reveal ?? reveal)(found.data.path, found.data.kind)
          return { shown: true as const }
        })
      },
    } as GroupChatDomainService,
    messages: {
      read: async () => buildGroupChatMessages(unwrapMessages(await service.getSnapshot()).groups),
      subscribe(listener) {
        // 出字时一秒来好几次，消息没变就不叫。
        const seen = new Map<string, string>()
        return service.subscribe((event) => {
          const groupId = event.type === 'group-removed' ? event.groupId : event.group.groupId
          const messages = event.type === 'group-removed' ? null : JSON.stringify(buildGroupChatMessages([event.group]))
          if (messages !== null && seen.get(groupId) === messages) return
          if (messages === null) seen.delete(groupId)
          else seen.set(groupId, messages)
          listener(null)
        })
      },
    },
    quiesce: () => service.stopAll(),
    accountChanged({ lease, userChanged }) {
      // 登录过期只报这一次，没有切换前后的两步。尤其要拦住还在读附件、对话服务停不到的那一轮。
      if (userChanged && !lease) void service.handleAccountChange()
    },
    transitionSettled: catchUp,
    activeWork() {
      const count = service.runningCount()
      return count > 0 ? [{ label: 'AI 群聊', count, mayCost: true }] : []
    },
    async prepareToQuit() {
      await service.prepareToQuit()
      await Promise.all([drafts.flush(), startDrafts.flush()])
    },
    quitAborted() {
      service.quitAborted()
      catchUp()
    },
    dispose() {
      service.dispose()
      port.dispose()
      pictures.dispose()
    },
  }
}
