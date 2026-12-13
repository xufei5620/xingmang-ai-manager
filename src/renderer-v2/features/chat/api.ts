import type { ProductSession, AiChatHistoryWrite, AiChatImageInput, AiChatStartInput, AiChatUpscaleInput, AiVideoGenerateInput, ChatConversationExportInput, XingmangApi } from '../../../../electron/ipc-contract'
import { AI_CHAT_LIMITS, buildChatCompletionsRequest, buildImageGenerationRequest, resolveAiModelCapability, supportsChatImageInput } from '../../../../electron/ai-chat-protocol'
import { chatHistoryLogger } from './storage'

export type ChatBridge = Pick<XingmangApi, 'listAiChatGroups' | 'prepareAiChatGroup' | 'startAiChat' | 'generateAiImage' | 'retryAiImageDownload' | 'cancelAiChat' | 'onAiChatStream' | 'copyAiChatAsset' | 'saveAiChatAsset' | 'upscaleAiChatAsset' | 'showAiChatAssetMenu' | 'pickAiChatImages' | 'pickAiChatTextFiles' | 'pasteAiChatImage' | 'readAiChatHistory' | 'writeAiChatHistory' | 'exportAiChatConversation' | 'getAccountSession' | 'reportRendererError'>
// 「生成视频」那一档用的通道（融合第 2 步），都是视频工作台已经在用的那几条。只有「创作」页给得出；
// 单独摆着的聊天页（夹具）没有，那一档就不出现。
export type ChatVideoBridge = Pick<XingmangApi, 'generateAiVideo' | 'resumeAiVideo' | 'cancelAiVideo' | 'onAiVideoProgress' | 'openAiVideo' | 'saveAiVideo'>

export function createChatApi(bridge: ChatBridge & Partial<ChatVideoBridge>) {
  const video = bridge.generateAiVideo && bridge.resumeAiVideo && bridge.cancelAiVideo && bridge.onAiVideoProgress && bridge.openAiVideo && bridge.saveAiVideo
    ? createChatVideoApi({ generateAiVideo: bridge.generateAiVideo, resumeAiVideo: bridge.resumeAiVideo, cancelAiVideo: bridge.cancelAiVideo, onAiVideoProgress: bridge.onAiVideoProgress, openAiVideo: bridge.openAiVideo, saveAiVideo: bridge.saveAiVideo })
    : null
  return {
    video,
    listGroups: () => bridge.listAiChatGroups(),
    prepareGroup: (group: string) => bridge.prepareAiChatGroup(group),
    start: (input: AiChatStartInput) => { buildChatCompletionsRequest(input); return bridge.startAiChat(input) },
    generateImage: (input: AiChatImageInput, ...binding: [product?: ProductSession]) => { buildImageGenerationRequest(input); if (input.sourceAssetIds?.length && !canEditImages(input.model)) throw new Error(noImageEditModelMessage); return bridge.generateAiImage(input, ...binding) },
    // 「重新下载」：出图扣过费没下下来时，主进程按这次出图的请求号照留着的链接再下一次，不发生图请求、不扣费。
    retryImageDownload: (requestId: string, ...binding: [product?: ProductSession]) => bridge.retryAiImageDownload(requestId, ...binding),
    cancel: (requestId: string) => bridge.cancelAiChat(requestId),
    subscribe: (listener: Parameters<ChatBridge['onAiChatStream']>[0]) => bridge.onAiChatStream(listener),
    copyAsset: (assetId: string) => bridge.copyAiChatAsset(assetId),
    saveAsset: (assetId: string, ...binding: [product?: ProductSession]) => bridge.saveAiChatAsset(assetId, ...binding),
    // 「变清晰」：在本机放大、另存一张进作品库，交回新的那张。
    upscaleAsset: (input: AiChatUpscaleInput) => bridge.upscaleAiChatAsset(input),
    assetMenu: (assetId: string) => bridge.showAiChatAssetMenu(assetId),
    pickImages: (remaining: number, ...binding: [product?: ProductSession]) => bridge.pickAiChatImages(remaining, ...binding),
    pasteImages: (remaining: number) => bridge.pasteAiChatImage(remaining),
    pickTextFiles: (remainingFiles: number, remainingCharacters: number) => bridge.pickAiChatTextFiles(remainingFiles, remainingCharacters),
    readHistory: (scope: string) => bridge.readAiChatHistory(scope),
    writeHistory: (input: AiChatHistoryWrite) => bridge.writeAiChatHistory(input),
    logHistoryProblem: chatHistoryLogger(bridge),
    exportText: (input: ChatConversationExportInput) => bridge.exportAiChatConversation(input),
    copyText: async (text: string) => { await navigator.clipboard.writeText(text) },
    readSession: () => bridge.getAccountSession(),
  }
}

function createChatVideoApi(bridge: ChatVideoBridge) {
  return {
    generate: (input: AiVideoGenerateInput) => bridge.generateAiVideo(input),
    // 只查不交：主进程按请求号找这一单，还在出就等它出完，查不到回 null。
    resume: (requestId: string) => bridge.resumeAiVideo(requestId),
    cancel: (requestId: string) => bridge.cancelAiVideo(requestId),
    subscribeProgress: (listener: Parameters<ChatVideoBridge['onAiVideoProgress']>[0]) => bridge.onAiVideoProgress(listener),
    open: (assetId: string) => bridge.openAiVideo(assetId),
    save: (assetId: string, suggestedName?: string) => bridge.saveAiVideo(assetId, suggestedName),
  }
}

export type ChatVideoApi = ReturnType<typeof createChatVideoApi>
export type ChatApi = ReturnType<typeof createChatApi>
export const chatLimits = AI_CHAT_LIMITS
export const inspectModel = resolveAiModelCapability
export const canReadImages = supportsChatImageInput
export const validateChatRequest = buildChatCompletionsRequest
export const validateImageRequest = buildImageGenerationRequest
export const noImageEditModelMessage = '当前模型不支持图片编辑，请更换支持图片编辑的模型，或先移除图片'
// 能照着参考图改的出图模型（GPT、Grok 走 Images API 的 edits，Gemini 走它出图用的对话接口），主进程生图服务按同一张型号表再核一次。
export function canEditImages(model: string): boolean {
  try {
    const capability = resolveAiModelCapability(model)
    return capability.kind === 'image' && capability.available && capability.supportsEdits
  } catch { return false }
}
// 能从一张图开始出视频的视频模型（那张图当第一帧）。现在的视频模型都能，认不出的型号不放图进去。
export function canStartVideoFromImage(model: string): boolean {
  try {
    const capability = resolveAiModelCapability(model)
    return capability.kind === 'video' && capability.supportsImageInput
  } catch { return false }
}
