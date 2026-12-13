// 主窗口业务通道的处理器：AI 对话、生图、对话里的图片和聊天记录读写。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import type { WebContents } from 'electron'
import { loadAccountGroupHints, markRecommendedChatGroup } from '../../managed-cli-groups'
import { markImageChatGroups } from '../../ai-chat-protocol'
import { parseAiChatHistoryScope, parseAiChatHistoryWrite } from '../../ai-chat-history-store'
import { requiredString } from '../parsers/common'
import { parseAiChatImageInput, parseAiChatStartInput, parseAiChatUpscaleInput } from '../parsers/ai-chat'
import { imageUpscaleMessages } from '../../image-upscale-service'
import type { AiStoredAsset } from '../../ai-asset-store'
import { productReferenceNeedsOriginal } from '../../ai-chat-attachments'
import type { ProductSession } from '../../ipc-contract'
import { isRecord } from '../../input-guards'
import { parseProductBook, productAssetId, productPrefix, roles } from '../../product-project'
import type { IpcHandlerContext } from './context'

export function registerAiChatHandlers(ctx: IpcHandlerContext): void {
  const { options, registerTrustedHandler, accountService, automaticProvisioning } = ctx
  registerTrustedHandler('chat:list-groups', async () => {
    if (!options.chatCredentials) throw new Error('AI聊天服务未就绪')
    const [groups, hints] = await Promise.all([
      options.chatCredentials.listGroups(),
      loadAccountGroupHints(automaticProvisioning),
    ])
    // 图片分组也标出来（含分组对照里改过的本名），渲染层出图时照它优先挑，同主进程给图片分组列模型的认法。
    return markImageChatGroups(markRecommendedChatGroup(groups, accountService.getActiveSiteId?.(), hints), hints?.image)
  })
  registerTrustedHandler('chat:prepare-group', (_event, group: unknown) => {
    if (!options.chatCredentials) throw new Error('AI聊天服务未就绪')
    return options.chatCredentials.prepareGroup(requiredString(group, 'AI聊天分组', 128))
  })
  const observedChatSenders = new WeakSet<WebContents>()
  const observeChatSender = (sender: WebContents): void => {
    if (observedChatSenders.has(sender)) return
    observedChatSenders.add(sender)
    sender.once('destroyed', () => {
      options.chatService?.cancelSender(sender.id)
      options.imageService?.cancelSender(sender.id)
    })
  }
  const currentChatUserId = (): number => {
    const session = accountService.getSessionState()
    const userId = session.authenticated ? session.account?.userId : undefined
    if (!userId) throw new Error('请先登录星芒账号')
    return userId
  }
  function productSession(): ProductSession {
    const revision = accountService.getSessionRevision?.()
    const id = currentChatUserId()
    const site = accountService.getActiveSiteId?.() ?? 'solov'
    if (!Number.isSafeInteger(id) || id <= 0 || revision === undefined || !Number.isSafeInteger(revision)
      || revision < 0 || accountService.getSessionRevision?.() !== revision) throw new Error('账号会话已变化，请重新进入商品上新')
    return { scope: (site === 'solov-api' ? 'api-account:' : 'xm-account:') + id, revision }
  }
  function productGuard(binding: unknown, directory?: string) {
    const assertCurrent = () => {
      const current = productSession()
      if (!isRecord(binding) || binding.scope !== current.scope || binding.revision !== current.revision
        || (directory && directory !== productPrefix + current.scope)) throw new Error('账号已切换，请重新进入商品上新')
    }
    assertCurrent()
    return assertCurrent
  }
  registerTrustedHandler('chat:start', (event, input: unknown) => {
    if (!options.chatService) throw new Error('AI聊天服务未就绪')
    observeChatSender(event.sender)
    const parsed = parseAiChatStartInput(input)
    return options.chatService.start({ senderId: event.sender.id, ...parsed })
  })
  registerTrustedHandler('chat:generate-image', (event, input: unknown, product?: unknown) => {
    if (!options.imageService) throw new Error('生图服务未就绪')
    observeChatSender(event.sender)
    const { sourceAssetIds, ...parsed } = parseAiChatImageInput(input)
    const request = { ...parsed, expectedUserId: currentChatUserId() }
    if (product !== undefined) {
      const assertCurrent = productGuard(product)
      if (sourceAssetIds?.length !== 1) throw new Error('请为当前商品选择一张原图')
      return options.imageService.edit(event.sender.id, { ...request, sourceAssetIds, productReference: true, assertCurrent }).then(assets => {
        assertCurrent()
        return assets
      })
    }
    // 带了参考图就照图改，模型能不能改图由生图服务按型号表再核一次。
    return sourceAssetIds
      ? options.imageService.edit(event.sender.id, { ...request, sourceAssetIds })
      : options.imageService.generate(event.sender.id, request)
  })
  // 出图扣过费却没下下来时的「重新下载」：只认这次出图的请求号，链接一直在主进程里；存进当前登录的那个账号，
  // 换过账号由生图服务拒掉。不发生图请求，不扣费。
  registerTrustedHandler('chat:retry-image-download', (_event, requestId: unknown, product?: unknown) => {
    if (!options.imageService) throw new Error('生图服务未就绪')
    const guard = product === undefined ? null : productGuard(product)
    const work = options.imageService.retryDownload(currentChatUserId(), requiredString(requestId, '生图请求标识', 160))
    return guard ? work.then(assets => { guard(); return assets }) : work
  })
  registerTrustedHandler('chat:cancel', (event, requestId: unknown) => {
    const id = requiredString(requestId, 'AI聊天请求标识', 160)
    const chatCanceled = options.chatService?.cancel(event.sender.id, id) ?? false
    const imageCanceled = options.imageService?.cancel(event.sender.id, id)
      ?? { canceled: false, mayStillComplete: false }
    return {
      canceled: chatCanceled || imageCanceled.canceled,
      mayStillComplete: imageCanceled.mayStillComplete,
    }
  })
  // 这张图在哪个库里（融合第 5 步）：对话里出的、发的都在 AI 作品文件夹；从作品库拿来「基于此图继续编辑」的
  // 可能是画布项目文件夹里的。两处都没有时还是问 AI 作品文件夹，报的还是它原来那句话。
  const imageStoreOf = async (userId: number, assetId: string) => {
    if (!options.aiAssets) throw new Error('AI 图片服务未就绪')
    return options.accountAssets ? (await options.accountAssets.holderOf(userId, 'image', assetId)).images : options.aiAssets
  }
  registerTrustedHandler('chat:copy-asset', async (_event, assetId: unknown) => {
    if (!options.aiAssets) throw new Error('AI 图片服务未就绪')
    const userId = currentChatUserId()
    const id = requiredString(assetId, 'AI 图片资产标识', 160)
    return (await imageStoreOf(userId, id)).copy(userId, id)
  })
  registerTrustedHandler('chat:save-asset', async (_event, assetId: unknown, product?: unknown) => {
    if (!options.aiAssets) throw new Error('AI 图片服务未就绪')
    const userId = currentChatUserId()
    const id = requiredString(assetId, 'AI 图片资产标识', 160)
    if (product !== undefined) {
      const guard = productGuard(product)
      if (!productAssetId(id)) throw new Error('商品图片标识无效')
      const store = await imageStoreOf(userId, id)
      guard()
      const saved = await store.saveAs(userId, id, guard)
      guard()
      return { saved }
    }
    return { saved: await (await imageStoreOf(userId, id)).saveAs(userId, id) }
  })
  registerTrustedHandler('chat:asset-menu', async (_event, assetId: unknown) => {
    if (!options.aiAssets) throw new Error('AI 图片服务未就绪')
    const userId = currentChatUserId()
    const id = requiredString(assetId, 'AI 图片资产标识', 160)
    return (await imageStoreOf(userId, id)).contextMenu(
      userId,
      id,
      () => {
        if (currentChatUserId() !== userId) throw new Error('账号已切换，请重新打开图片菜单')
      },
    )
  })
  // 「变清晰」：按编号读出这个账号的图（对话、作品库、画布项目文件夹里的都认），在本机后台线程里放大，
  // 清晰版另存进 AI 作品文件夹，原图一个字节不动。渲染层只给编号、倍数和描述，路径和字节都不出主进程。
  registerTrustedHandler('chat:upscale-asset', async (_event, input: unknown) => {
    if (!options.aiAssets || !options.imageUpscale) throw new Error('图片变清晰服务未就绪')
    const userId = currentChatUserId()
    const { assetId, scale, prompt } = parseAiChatUpscaleInput(input)
    const holder = options.accountAssets ? (await options.accountAssets.holderOf(userId, 'image', assetId)).images : options.aiAssets
    const source = await holder.readOwned(userId, assetId)
    const upscaled = await options.imageUpscale.upscale({ bytes: source.bytes, width: source.asset.width, height: source.asset.height, scale })
    let stored: AiStoredAsset
    try {
      stored = await options.aiAssets.storeLocalBytes(userId, upscaled.png)
    } catch (error) {
      throw new Error(imageUpscaleMessages.saveFailed, { cause: error })
    }
    // 描述只影响作品库里的标题和搜索；清晰版已经存下了，记不上也不该让这次算失败。
    if (prompt && options.mediaAssets?.setSource) {
      const persistSource = options.notifyAiAssetsChanged
        ? options.mediaAssets.setSource(userId, stored.assetId, 'generated', prompt, { notify: false })
        : options.mediaAssets.setSource(userId, stored.assetId, 'generated', prompt)
      await persistSource.catch((error: unknown) => options.runtimeLog.log(
        'warn', 'ai-chat', 'image-upscale.source.persist-failed', '清晰版已保存，但描述没记上', { reason: error instanceof Error ? error.message : String(error) },
      ))
    }
    options.notifyAiAssetsChanged?.({ mediaType: 'image', reason: 'created', assetId: stored.assetId })
    return stored
  })
  // The picker and the clipboard are read here, never handed in by the
  // renderer, so a compromised page cannot make the main process read an
  // arbitrary path (same reasoning as the canvas' single drop channel).
  registerTrustedHandler('chat:pick-images', (_event, remaining: unknown, product?: unknown) => {
    if (!options.chatAttachments) throw new Error('聊天图片服务未就绪')
    if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining)) throw new Error('聊天图片数量格式错误')
    if (product !== undefined) {
      const guard = productGuard(product)
      if (remaining !== 1) throw new Error('每款只选一张原图')
      return options.chatAttachments.pick(currentChatUserId(), remaining, guard).then(assets => { guard(); return assets })
    }
    return options.chatAttachments.pick(currentChatUserId(), remaining)
  })
  // Same rule for text files: the path comes from the picker in this process and never leaves it.
  // Still gated on a signed-in account like the rest of the chat, which only an account can send.
  registerTrustedHandler('chat:pick-text-files', (_event, remainingFiles: unknown, remainingChars: unknown) => {
    if (!options.chatTextFiles) throw new Error('聊天文件服务未就绪')
    if (typeof remainingFiles !== 'number' || !Number.isSafeInteger(remainingFiles)) throw new Error('聊天文件数量格式错误')
    if (typeof remainingChars !== 'number' || !Number.isSafeInteger(remainingChars)) throw new Error('聊天文件字数格式错误')
    currentChatUserId()
    return options.chatTextFiles.pick(remainingFiles, remainingChars)
  })
  registerTrustedHandler('chat:paste-image', (_event, remaining: unknown) => {
    if (!options.chatAttachments) throw new Error('聊天图片服务未就绪')
    if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining)) throw new Error('聊天图片数量格式错误')
    return options.chatAttachments.paste(currentChatUserId(), remaining)
  })
  // Deliberately outside the chat: account gate. The window saves the old
  // account's last edits while an account switch is in progress, and history
  // was never tied to the live session (it used to sit in localStorage).
  registerTrustedHandler('chat-history:read', (_event, scope: unknown, checkFiles?: unknown) => {
    if (!options.chatHistory) throw new Error('聊天记录存储未就绪')
    const directory = parseAiChatHistoryScope(scope)
    if (!directory.startsWith('product:')) return options.chatHistory.read(directory)
    const binding = productSession()
    const guard = productGuard(checkFiles === undefined ? binding : checkFiles, directory)
    return options.chatHistory.read(directory).then(async ({ index, conversations }) => {
      guard()
      if (conversations.length) throw new Error('商品项目记录异常，已保留原文件')
      const book = parseProductBook(index)
      const snapshot = { index, conversations: [], productSession: binding }
      if (checkFiles === undefined) return snapshot
      // A decoded <img> can outlive a deleted file even with no-store. Recheck only the
      // four current references from the owned index. No bytes or paths leave the process.
      const current = book.items.find(row => row.id === book.current)
      const productImages: string[] = []
      let productOriginalOnly = false
      if (current) {
        const userId = currentChatUserId()
        const ids = [current.reference, ...roles.map(role => current.shots[role].versions.at(-1)?.assetId)]
        for (const id of new Set(ids.filter(productAssetId))) {
          try {
            const holder = await imageStoreOf(userId, id)
            guard()
            const owned = await holder.readOwned(userId, id)
            if (id === current.reference) productOriginalOnly = productReferenceNeedsOriginal(owned.bytes)
            productImages.push(id)
          } catch { /* missing or inaccessible files are not deliverable */ }
          guard()
        }
      }
      return { ...snapshot, productImages, ...(productOriginalOnly ? { productOriginalOnly: true } : {}) }
    })
  })
  registerTrustedHandler('chat-history:write', (_event, input: unknown) => {
    if (!options.chatHistory) throw new Error('聊天记录存储未就绪')
    const parsed = parseAiChatHistoryWrite(input)
    if (parsed.scope.startsWith('product:')) {
      productGuard(isRecord(input) && input.productSession, parsed.scope)
      if (parsed.keys.length || parsed.put.length || parsed.setAside) throw new Error('商品项目仅保存索引')
      parsed.index = JSON.stringify(parseProductBook(parsed.index))
    }
    return options.chatHistory.write(parsed)
  })
  // 退出前那一次存完了（electron/chat-history-flush.ts）。只认正在等的那个随机编号，别的不理，
  // 所以这里不用再分是哪个窗口发的；没接上（测试、预览）就什么都不做。
  registerTrustedHandler('chat-history:flushed', (_event, requestId: unknown) => {
    options.chatHistoryFlush?.acknowledge(requiredString(requestId, '聊天记录保存回执', 160))
  })
}
