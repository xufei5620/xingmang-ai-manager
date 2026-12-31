import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AiAssetStore } from './ai-asset-store'
import { encodePng } from './image-upscale'
import { aiImageKeptInMemoryMessage, aiImageKeptUnsavedMessage, buildImageDownloadFailureLog, buildImageDownloadHeldNotice, chargedAfterStopAssetTag, createAiImageService, type AiImageAssetWriter, type AiImageDownloadFailureLog, type GeneratedAiAsset } from './ai-image-service'
import { aiImageDownloadMessages } from './ai-image-download-messages'
import { networkFailureMessages } from './network-failure'
import { createRelayLineFetch } from './relay-line-fetch'
import { relayQuotaFailureMessages } from './relay-quota-failure'

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// Only the signature and IHDR, which is all inspectAiImage reads for a size.
function pngHeader(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function setup(
  fetchImpl: typeof fetch,
  queueOptions: {
    maxActive?: number
    maxQueued?: number
    timeoutMs?: number
    backend?: 'new-api' | 'sub2api'
    onRemoteDownloadFailed?: (entry: AiImageDownloadFailureLog) => void
    now?: () => number
    prepareReference?: (bytes: Buffer) => Buffer
  } = {},
) {
  const credentials = {
    resolveCredential: vi.fn(async (group: string) => ({
      userId: 7,
      group,
      models: [
        'gemini-3.1-flash-image',
        'gpt-image-2',
        'jimeng_high_aes_general_v21_L',
        'grok-imagine-image-2.0',
        'nano-banana-pro',
        'doubao-seedream-4-0-250828',
      ],
      keyCreated: false,
      apiKey: 'sk-secret-never-return',
      keyId: 1,
      keyName: 'image',
    })),
  }
  const assets: AiImageAssetWriter = {
    storeBase64: vi.fn(async (_userId, _value, metadata) => ({
      assetId: 'asset-b64', localUrl: 'xingmang-asset://image/asset-b64', mimeType: 'image/png', fileName: 'a.png', ...metadata,
    })),
    storeRemoteUrl: vi.fn(async (_userId, _url, metadata) => ({
      assetId: 'asset-url', localUrl: 'xingmang-asset://image/asset-url', mimeType: 'image/jpeg', fileName: 'b.jpg', ...metadata,
    })),
    readOwned: vi.fn(async () => ({
      asset: { assetId: 'asset-source', localUrl: 'xingmang-asset://image/asset-source', mimeType: 'image/png' as const, fileName: 'source.png' },
      bytes: Buffer.from('source'),
    })),
  }
  return {
    service: createAiImageService({
      baseUrl: 'https://xm.solov.cc',
      credentials,
      assets,
      fetchImpl,
      ...queueOptions,
    }),
    credentials,
    assets,
  }
}

describe('AI image service', () => {
  it('uses the images endpoint and explicit low quality for GPT Image', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=', revised_prompt: 'revised' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const stages: string[] = []
    const result = await service.generate(4, {
      requestId: 'r1', group: '生图分组', model: 'gpt-image-2', prompt: '一张图', size: '1024x1024',
    }, { onStage: (stage) => { stages.push(stage) } })
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/images/generations')
    const body = JSON.parse(String(init?.body))
    expect(body).toMatchObject({ model: 'gpt-image-2', quality: 'low', n: 1 })
    expect(body).not.toHaveProperty('response_format')
    expect(String(url)).not.toContain('chat/completions')
    // The submitted prompt is stored beside the provider's rewrite: it is what
    // the user will search the library for later.
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'aGVsbG8=', { revisedPrompt: 'revised', prompt: '一张图' })
    expect(stages).toEqual(['processing', 'downloading', 'saving'])
    expect(JSON.stringify(result)).not.toContain('sk-secret')
  })

  // 聊天页自定义尺寸填错了（表单 F5）：界面拦在前面，主进程按型号表再核一次，不解析密钥、不发请求，免得被中转取整后照样扣钱。
  it('rejects a size the model cannot draw before resolving a key or sending anything', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, credentials, assets } = setup(fetchImpl)
    for (const size of ['1000x1000', 'x1024', '4112x1024']) {
      await expect(service.generate(4, {
        requestId: `bad-${size}`, group: '生图分组', model: 'gpt-image-2', prompt: '一张图', size,
      })).rejects.toMatchObject({ code: 'invalid-image-size' })
      await expect(service.edit(4, {
        requestId: `bad-edit-${size}`, group: '生图分组', model: 'gpt-image-2', prompt: '改成夜景',
        sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7, size,
      })).rejects.toMatchObject({ code: 'invalid-image-size' })
    }
    await expect(service.generate(4, {
      requestId: 'bad-jimeng', group: '生图分组', model: 'jimeng_high_aes_general_v21_L', prompt: '一张图', size: '2048x1024',
    })).rejects.toMatchObject({ code: 'invalid-image-size' })
    expect(credentials.resolveCredential).not.toHaveBeenCalled()
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('uses Chat Completions for Gemini image generation and stores its Markdown data URL', async () => {
    const fetchImpl = vi.fn(async () => response({
      choices: [{
        message: {
          role: 'assistant',
          content: '已生成\n![image](data:image/jpeg;base64,aGVsbG8=)',
        },
      }],
    })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await service.generate(4, {
      requestId: 'gemini-image', group: '生图分组', model: 'gemini-3.1-flash-image',
      prompt: '生成极简图标', size: '1280x720', quality: 'high', imageResolution: '2K',
    })

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/chat/completions')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'gemini-3.1-flash-image',
      messages: [{ role: 'user', content: '生成极简图标' }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '16:9', image_size: '2K' } } },
    })
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'data:image/jpeg;base64,aGVsbG8=', { prompt: '生成极简图标' })
    expect(assets.storeRemoteUrl).not.toHaveBeenCalled()
  })

  it('sends newer Gemini image models through Chat Completions like Gemini 3.1 Flash Image', async () => {
    const fetchImpl = vi.fn(async () => response({
      choices: [{ message: { content: '![image](data:image/jpeg;base64,aGVsbG8=)' } }],
    })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await service.generate(4, {
      requestId: 'nano-banana-pro', group: '图片模型', model: 'nano-banana-pro', prompt: '海边', size: '1024x1024', imageResolution: '2K',
    })

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/chat/completions')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'nano-banana-pro', extra_body: { google: { image_config: { aspect_ratio: '1:1', image_size: '2K' } } },
    })
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'data:image/jpeg;base64,aGVsbG8=', { prompt: '海边' })
  })

  it('sends other vendors\' image models to the images endpoint without size or quality and keeps a returned URL', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://images.example/seedream.jpeg' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await service.generate(4, {
      requestId: 'seedream', group: '图片模型', model: 'doubao-seedream-4-0-250828', prompt: '海边', size: '1024x1024', quality: 'high',
    })

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/images/generations')
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'doubao-seedream-4-0-250828', prompt: '海边', n: 1 })
    expect(assets.storeRemoteUrl).toHaveBeenCalledWith(7, 'https://images.example/seedream.jpeg', { prompt: '海边' })
    // These go out as plain generations only: an edit is refused before anything is sent.
    await expect(service.edit(4, {
      requestId: 'seedream-edit', group: '图片模型', model: 'doubao-seedream-4-0-250828', prompt: '改成夜景',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7,
    })).rejects.toThrow('当前模型不支持图片编辑')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects unsupported Gemini inline media without exposing it as an image asset', async () => {
    const fetchImpl = vi.fn(async () => response({
      choices: [{ message: { content: '![image](data:image/svg+xml;base64,aGVsbG8=)' } }],
    })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await expect(service.generate(4, {
      requestId: 'gemini-unsupported-media', group: '生图分组', model: 'gemini-3.1-flash-image', prompt: '图',
    })).rejects.toThrow('结果不明确')
    expect(assets.storeBase64).not.toHaveBeenCalled()
  })

  it('omits quality and maps dimensions for Jimeng', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://images.example/result.jpg' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    await service.generate(4, {
      requestId: 'r2', group: '生图分组', model: 'jimeng_high_aes_general_v21_L', prompt: '一张图', size: '1024x1024',
    })
    const body = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0][1]?.body))
    expect(body).not.toHaveProperty('quality')
    expect(body).not.toHaveProperty('size')
    expect(body).not.toHaveProperty('response_format')
    expect(body.extra_fields).toEqual({ width: 1024, height: 1024 })
    expect(assets.storeRemoteUrl).toHaveBeenCalledWith(7, 'https://images.example/result.jpg', { prompt: '一张图' })
  })

  it('requests inline Grok output and accepts a data URL returned through the url field', async () => {
    const dataUrl = 'data:image/png;base64,aGVsbG8='
    const fetchImpl = vi.fn(async () => response({ data: [{ url: dataUrl }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)

    await service.generate(4, {
      requestId: 'grok-inline', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    })

    const body = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0][1]?.body))
    expect(body).toMatchObject({ response_format: 'b64_json' })
    expect(assets.storeBase64).toHaveBeenCalledWith(7, dataUrl, { prompt: '图' })
    expect(assets.storeRemoteUrl).not.toHaveBeenCalled()
  })

  it('keeps valid results in order without looking past eight entries to replace rejected inline pictures', async () => {
    const first = 'https://images.example/first.png'
    const last = 'https://images.example/last.png'
    const fetchImpl = vi.fn(async () => response({ data: [
      { url: first, revised_prompt: 'first' },
      ...Array.from({ length: 6 }, () => ({ b64_json: pngHeader(8, 8).toString('base64') })),
      { url: last, revised_prompt: 'last' },
      { url: 'https://images.example/ninth.png' },
    ] }))
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeBase64).mockResolvedValue(null)
    const result = await service.generate(4, { requestId: 'mixed', group: '图片模型', model: 'gpt-image-2', prompt: '图' })
    expect(result.map((asset) => asset.revisedPrompt)).toEqual(['first', 'last'])
    expect(assets.storeBase64).toHaveBeenCalledTimes(6)
    expect(vi.mocked(assets.storeRemoteUrl).mock.calls.map((call) => call[1])).toEqual([first, last])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('does not report success or resubmit when all inline Markdown images are rejected', async () => {
    const fetchImpl = vi.fn(async () => response({
      choices: [{ message: { content: '![one](data:image/jpeg;base64,/9g=)\n![two](data:image/jpeg;base64,/9g=)' } }],
    }))
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeBase64).mockResolvedValue(null)
    await expect(service.generate(4, {
      requestId: 'all-invalid', group: '图片模型', model: 'gemini-3.1-flash-image', prompt: '图',
    })).rejects.toThrow(/结果不明确.*请勿立即重复提交/)
    expect(assets.storeBase64).toHaveBeenCalledTimes(2)
    expect(assets.storeRemoteUrl).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('distinguishes a generated remote image download failure from an output write failure', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://imgen.x.ai/result.jpg' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeRemoteUrl).mockRejectedValue(
      Object.assign(new Error('图片下载失败，服务返回 403'), { code: 'AI_IMAGE_DOWNLOAD_FAILED' }),
    )

    await expect(service.generate(4, {
      requestId: 'remote-download-failed', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    })).rejects.toThrow(/已生成但下载失败.*请勿立即重复提交.*检查网络/)

    const writeFailure = new Error('无法写入 output 目录')
    vi.mocked(assets.storeRemoteUrl).mockRejectedValue(writeFailure)
    const error = await service.generate(4, {
      requestId: 'remote-write-failed', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    }).then(() => null, (reason: unknown) => reason)
    expect((error as Error).message).toMatch(/本地保存失败.*请勿立即重复提交.*磁盘的可用空间/)
    // The run log records the store's own reason under the sentence the person reads (S-1).
    expect((error as Error).cause).toBe(writeFailure)
  })

  it('logs why a paid image link did not download, with the relay request id and without the link itself', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ url: 'https://download.example/a.png?token=signed' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-oneapi-request-id': '20261125192800123abc' },
    })) as unknown as typeof fetch
    const logged: AiImageDownloadFailureLog[] = []
    const { service, assets } = setup(fetchImpl, { onRemoteDownloadFailed: (entry) => logged.push(entry) })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValue(Object.assign(
      new Error('图片下载失败，服务返回 404'),
      { code: 'AI_IMAGE_DOWNLOAD_FAILED', attempts: 5, host: 'download.example' },
    ))

    await expect(service.edit(4, {
      requestId: 'canvas-edit-1', group: '图片模型', model: 'gpt-image-2', prompt: '换姿势', sourceAssetIds: ['a'.repeat(43)],
    })).rejects.toThrow(/已生成但下载失败/)

    expect(logged).toEqual([{
      requestId: 'canvas-edit-1',
      relayRequestId: '20261125192800123abc',
      attempts: 5,
      host: 'download.example',
      reason: '图片下载失败，服务返回 404',
    }])
  })

  it('keeps a link out of the logged reason and logs nothing for failures that are not downloads', () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED https://download.example/a.png?token=signed'), {
      code: 'AI_IMAGE_DOWNLOAD_FAILED', attempts: 2, host: 'download.example', networkCode: 'ECONNREFUSED',
    })
    expect(buildImageDownloadFailureLog(failure, 'r1', null)).toEqual({
      requestId: 'r1', attempts: 2, host: 'download.example', networkCode: 'ECONNREFUSED', reason: 'connect ECONNREFUSED [远程地址]',
    })
    expect(buildImageDownloadFailureLog(new Error('磁盘已满'), 'r1', 'id')).toBeNull()
  })

  it('still reports the download failure when the log hook throws', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl, { onRemoteDownloadFailed: () => { throw new Error('log full') } })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValue(Object.assign(new Error('图片下载超时'), { code: 'AI_IMAGE_DOWNLOAD_FAILED' }))

    await expect(service.generate(4, {
      requestId: 'remote-log-throws', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow(/已生成但下载失败/)
  })

  // 「重新下载」（yoyo 2026-12-01 回「重下按钮改」）：扣过费没下下来的链接记在主进程里，按请求号再下一次。
  function linkDownloadFailure(status?: number): Error {
    return Object.assign(new Error(status ? `图片下载失败，服务返回 ${status}` : '图片下载超时'), {
      code: 'AI_IMAGE_DOWNLOAD_FAILED', attempts: 5, host: 'download.example', ...(status ? { httpStatus: status } : {}),
    })
  }

  it('holds a repeatedly truncated JPEG for manual recovery without another generation', async () => {
    const url = 'https://download.example/paid?token=signed'
    const generate = vi.fn(async () => response({ data: [{ url }] }))
    const { service, assets } = setup(generate)
    const partial = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8])
    const download = vi.fn(async () => new Response(partial))
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-download-'))
    try {
      const store = new AiAssetStore({ outputRoot, fetchImpl: download, dnsLookup: async () => ['93.184.216.34'], downloadRetryDelaysMs: [0] })
      vi.mocked(assets.storeRemoteUrl).mockImplementation(store.storeRemoteUrl.bind(store))
      await expect(service.generate(4, {
        requestId: 'short-jpeg', group: '图片模型', model: 'gpt-image-2', prompt: '一只猫',
      })).rejects.toThrow(aiImageDownloadMessages.failed)
      expect(download).toHaveBeenCalledTimes(2)
      expect(service.hasHeldDownload(7, 'short-jpeg')).toBe(true)

      await expect(service.retryDownload(7, 'short-jpeg')).rejects.toThrow(aiImageDownloadMessages.retryFailed)
      expect(download).toHaveBeenCalledTimes(3)
      expect(service.hasHeldDownload(7, 'short-jpeg')).toBe(true)
      expect(fs.readdirSync(outputRoot)).toEqual([])

      download.mockResolvedValueOnce(new Response(encodePng({ width: 2, height: 3, channels: 3, pixels: Buffer.alloc(18) })))
      await expect(service.retryDownload(7, 'short-jpeg')).resolves.toEqual([expect.objectContaining({ width: 2, height: 3 })])
      expect(service.hasHeldDownload(7, 'short-jpeg')).toBe(false)
      expect(download).toHaveBeenCalledTimes(4)
      expect(generate).toHaveBeenCalledOnce()
    } finally {
      fs.rmSync(outputRoot, { recursive: true, force: true })
    }
  })

  it('keeps a paid link that did not download and downloads it again without a new paid request', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png?token=signed', revised_prompt: '改写' }] })) as unknown as typeof fetch
    const logged: AiImageDownloadFailureLog[] = []
    const { service, assets } = setup(fetchImpl, { onRemoteDownloadFailed: (entry) => logged.push(entry) })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure())

    await expect(service.generate(4, {
      requestId: 'chat-image-1', group: '图片模型', model: 'gpt-image-2', prompt: '一只猫',
    })).rejects.toThrow(aiImageDownloadMessages.failed)
    expect(service.hasHeldDownload(7, 'chat-image-1')).toBe(true)
    // Another account, another project or another request never sees it.
    expect(service.hasHeldDownload(8, 'chat-image-1')).toBe(false)
    expect(service.hasHeldDownload(7, 'chat-image-1', 'project-a')).toBe(false)
    expect(service.hasHeldDownload(7, 'chat-image-2')).toBe(false)

    const assetsBack = await service.retryDownload(7, 'chat-image-1')

    expect(assetsBack).toEqual([expect.objectContaining({ assetId: 'asset-url' })])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // The person's own click asks once: the generation round already waited out the retry pauses.
    expect(assets.storeRemoteUrl).toHaveBeenLastCalledWith(7, 'https://download.example/a.png?token=signed', { revisedPrompt: '改写', prompt: '一只猫' }, { retry: false })
    expect(service.hasHeldDownload(7, 'chat-image-1')).toBe(false)
    await expect(service.retryDownload(7, 'chat-image-1')).rejects.toThrow(aiImageDownloadMessages.expired)
    expect(logged).toHaveLength(1)
  })

  it('keeps the link through a failure that may clear up and lets go of it once the server says it is gone', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png' }] })) as unknown as typeof fetch
    const logged: AiImageDownloadFailureLog[] = []
    const { service, assets } = setup(fetchImpl, { onRemoteDownloadFailed: (entry) => logged.push(entry) })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure(404))
    await expect(service.generate(4, { requestId: 'r-held', group: '图片模型', model: 'gpt-image-2', prompt: '图' })).rejects.toThrow(aiImageDownloadMessages.failed)

    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.retryDownload(7, 'r-held')).rejects.toThrow(aiImageDownloadMessages.retryFailed)
    expect(service.hasHeldDownload(7, 'r-held')).toBe(true)

    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure(410))
    await expect(service.retryDownload(7, 'r-held')).rejects.toThrow(aiImageDownloadMessages.expired)
    expect(service.hasHeldDownload(7, 'r-held')).toBe(false)
    expect(logged.map((entry) => entry.manualRetry)).toEqual([undefined, true, true])
    expect(JSON.stringify(logged)).not.toContain('a.png')
  })

  it('lets go of a link the storage refuses with 403, which is how a signed link past its expiry answers', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png?X-Amz-Expires=600' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.generate(4, { requestId: 'r-signed', group: '图片模型', model: 'gpt-image-2', prompt: '图' })).rejects.toThrow(aiImageDownloadMessages.failed)

    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure(403))
    await expect(service.retryDownload(7, 'r-signed')).rejects.toThrow(aiImageDownloadMessages.expired)
    // The button goes with it: another click would only be refused the same way.
    expect(service.hasHeldDownload(7, 'r-signed')).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('refuses another account and shares one download between two clicks', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.edit(4, {
      requestId: 'canvas-run:attempt-1', group: '图片模型', model: 'gpt-image-2', prompt: '换姿势', sourceAssetIds: ['a'.repeat(43)], projectId: 'project-a',
    })).rejects.toThrow(aiImageDownloadMessages.failed)

    await expect(service.retryDownload(8, 'canvas-run:attempt-1', 'project-a')).rejects.toThrow(aiImageDownloadMessages.accountChanged)
    await expect(service.retryDownload(7, 'canvas-run:attempt-1')).rejects.toThrow(aiImageDownloadMessages.expired)

    let release!: () => void
    vi.mocked(assets.storeRemoteUrl).mockImplementationOnce(async (_userId, _url, metadata) => {
      await new Promise<void>((resolve) => { release = resolve })
      return { assetId: 'asset-again', localUrl: 'xingmang-asset://image/asset-again', mimeType: 'image/png', fileName: 'c.png', ...metadata }
    })
    const first = service.retryDownload(7, 'canvas-run:attempt-1', 'project-a')
    const second = service.retryDownload(7, 'canvas-run:attempt-1', 'project-a')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await expect(first).resolves.toEqual([expect.objectContaining({ assetId: 'asset-again', projectId: 'project-a' })])
    await expect(second).resolves.toEqual(await first)
    expect(assets.storeRemoteUrl).toHaveBeenCalledTimes(2)
  })

  it('hands back the whole set once the last held link of an answer downloads', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/1.png' }, { url: 'https://download.example/2.png' }, { url: 'https://download.example/3.png' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    let stored = 0
    function storedAsset(): GeneratedAiAsset {
      stored += 1
      return { assetId: `asset-${stored}`, localUrl: `xingmang-asset://image/asset-${stored}`, mimeType: 'image/png', fileName: `${stored}.png` }
    }
    vi.mocked(assets.storeRemoteUrl)
      .mockImplementationOnce(async () => storedAsset())
      .mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.generate(4, { requestId: 'r-set', group: '图片模型', model: 'gpt-image-2', prompt: '图' })).rejects.toThrow(aiImageDownloadMessages.failed)

    vi.mocked(assets.storeRemoteUrl)
      .mockImplementationOnce(async () => storedAsset())
      .mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.retryDownload(7, 'r-set')).rejects.toThrow(aiImageDownloadMessages.retryFailed)

    vi.mocked(assets.storeRemoteUrl).mockImplementationOnce(async () => storedAsset())
    await expect(service.retryDownload(7, 'r-set')).resolves.toEqual([
      expect.objectContaining({ assetId: 'asset-1' }),
      expect.objectContaining({ assetId: 'asset-2' }),
      expect.objectContaining({ assetId: 'asset-3' }),
    ])
    expect(vi.mocked(assets.storeRemoteUrl).mock.calls.map((call) => call[1])).toEqual([
      'https://download.example/1.png', 'https://download.example/2.png', 'https://download.example/2.png', 'https://download.example/3.png', 'https://download.example/3.png',
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('forgets a held link after a day', async () => {
    let clock = 1_000
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl, { now: () => clock })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(linkDownloadFailure())
    await expect(service.generate(4, { requestId: 'r-day', group: '图片模型', model: 'gpt-image-2', prompt: '图' })).rejects.toThrow(aiImageDownloadMessages.failed)

    clock += 24 * 60 * 60 * 1000 - 1
    expect(service.hasHeldDownload(7, 'r-day')).toBe(true)
    clock += 1
    expect(service.hasHeldDownload(7, 'r-day')).toBe(false)
    await expect(service.retryDownload(7, 'r-day')).rejects.toThrow(aiImageDownloadMessages.expired)
    expect(assets.storeRemoteUrl).toHaveBeenCalledTimes(1)
  })

  it('holds nothing for an output write failure, which is not a download', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://download.example/a.png' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(new Error('无法写入 output 目录'))
    await expect(service.generate(4, { requestId: 'r-write', group: '图片模型', model: 'gpt-image-2', prompt: '图' })).rejects.toThrow(/本地保存失败/)
    expect(service.hasHeldDownload(7, 'r-write')).toBe(false)
  })

  it('tells the person not to regenerate when the paid image was set aside (S-1)', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://imgen.x.ai/result.jpg' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const setAside = Object.assign(new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服'), { code: 'AI_IMAGE_KEPT_UNSAVED' })
    vi.mocked(assets.storeRemoteUrl).mockRejectedValue(setAside)

    const error = await service.generate(4, {
      requestId: 'remote-set-aside', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    }).then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe(aiImageKeptUnsavedMessage)
    expect(aiImageKeptUnsavedMessage).toBe('图片已生成并已扣费，但未能存入作品库，已为您临时保存。请勿重新生成，释放部分空间后将自动存入作品库。')
    expect((error as Error).cause).toBe(setAside)
  })

  it('warns that quitting loses a paid image the stash could only hold in memory (A02)', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const heldInMemory = Object.assign(new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服'), { code: 'AI_IMAGE_KEPT_IN_MEMORY' })
    vi.mocked(assets.storeBase64).mockRejectedValue(heldInMemory)

    const error = await service.generate(4, {
      requestId: 'memory-set-aside', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    }).then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe(aiImageKeptInMemoryMessage)
    expect(aiImageKeptInMemoryMessage).toBe('图片已生成并已扣费，但本机暂时无法保存，已临时保存在星芒中，退出后将丢失。请勿重新生成，也请暂勿退出星芒，释放部分空间后将自动存入作品库。')
    expect((error as Error).cause).toBe(heldInMemory)
  })

  it('treats a successful response without images as ambiguous and never retries it', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [] })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: 'r3', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow('结果不明确')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('warns not to resubmit when a generated image cannot be stored locally', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.storeBase64).mockRejectedValue(new Error('disk full'))

    await expect(service.generate(4, {
      requestId: 'store-failed', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow(/已生成.*请勿立即重复提交/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('treats a rejected paid POST as ambiguous and never replays it', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('socket reset') }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: 'ambiguous-post', group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7,
    })).rejects.toThrow(/结果不明确.*请勿立即重复提交/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  // 深查 W-1：两条线路都没走通、请求根本没出这台电脑时，以前也说「结果不明确，请勿立即重复提交」。
  // Electron's net.fetch rejects with a bare Error carrying only the net:: text (no code, no cause).
  it.each([
    ['the name does not resolve', 'net::ERR_NAME_NOT_RESOLVED', networkFailureMessages.dns],
    ['the connection is refused', 'net::ERR_CONNECTION_REFUSED', networkFailureMessages.refused],
    ['a company proxy refuses the tunnel', 'net::ERR_TUNNEL_CONNECTION_FAILED', networkFailureMessages.proxy],
    ['the proxy software is not running', 'net::ERR_PROXY_CONNECTION_FAILED', networkFailureMessages.proxy],
  ])('names the network cause instead of an ambiguous charge when %s before the POST left', async (_label, failure, expected) => {
    const fetchImpl = vi.fn(async () => { throw new Error(failure) }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    const result = service.generate(4, {
      requestId: `unsent-${failure}`, group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7,
    })
    await expect(result).rejects.toThrow(expected)
    await expect(result).rejects.not.toThrow(/不明确|重复提交|扣费/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('retracts the image dispatch on proxy authentication even if the 407 body breaks', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('net::ERR_TUNNEL_CONNECTION_FAILED')) } })
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 407 }))
    const { service } = setup(send)
    const dispatched: boolean[] = []
    const result = service.edit(4, {
      requestId: 'proxy-edit', group: '生图分组', model: 'gpt-image-2', prompt: '改一下', sourceAssetIds: ['a'.repeat(43)],
    }, { onStage: () => undefined, onRelayDispatch: (sent) => { dispatched.push(sent) } })
    await expect(result).rejects.toThrow(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    await expect(result).rejects.not.toThrow(/不明确|重复提交|扣费/)
    expect(dispatched).toEqual([true, false])
    expect(send).toHaveBeenCalledOnce()
  })

  it.each([
    ['a login page', () => new Response('<!DOCTYPE html><title>private</title>')],
    ['a forbidden page', () => new Response('private', { status: 403, headers: { 'content-type': 'text/html' } })],
    ['a redirect', () => new Response(null, { status: 302 })],
    ['a redirect blocked by Electron', () => { throw new Error('Attempted to redirect, but redirect policy was \'error\'') }],
    ['a proxy error without a response', () => { throw new Error('net::ERR_PROXY_AUTH_REQUESTED') }],
  ] as const)('keeps the image charge warning when network authentication returns %s', async (_label, answer) => {
    const send = vi.fn<typeof fetch>(async () => answer())
    const { service } = setup(send)
    const dispatched: boolean[] = []
    const result = service.generate(4, {
      requestId: 'intercepted-image', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    }, { onStage: () => undefined, onRelayDispatch: (sent) => { dispatched.push(sent) } })
    await expect(result).rejects.toThrow(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    await expect(result).rejects.toThrow(/结果不明确.*请勿立即重复提交/)
    await expect(result).rejects.not.toThrow(/private/)
    expect(dispatched).toEqual([true])
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][1]?.redirect).toBe('error')
  })

  it('keeps valid image receipts and model refusals even with a misleading HTML content type', async () => {
    const headers = { 'content-type': 'text/html' }
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"data":[{"b64_json":"aGVsbG8="}]}', { headers }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"forbidden"}}', { status: 403, headers }))
      .mockResolvedValueOnce(new Response('<html>maintenance</html>', { status: 503, headers }))
    const { service } = setup(send)
    const input = { requestId: 'receipt', group: '生图分组', model: 'gpt-image-2', prompt: '图' }
    await expect(service.generate(4, input)).resolves.toMatchObject([{ assetId: 'asset-b64' }])
    await expect(service.generate(4, input)).rejects.toThrow('暂无该生图模型权限')
    await expect(service.generate(4, input)).rejects.toThrow(/^生图提交结果不明确/)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('reports offline and retracts the dispatch when generation stops before sending', async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'))
    const routed = createRelayLineFetch({
      route: () => ({ line: 'direct', automatic: true }), reportFailure: vi.fn(), subscribe: vi.fn(),
    }, send, { isOnline: () => false })
    const dispatched: boolean[] = []
    await expect(setup(routed).service.generate(4, {
      requestId: 'offline-image', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    }, { onStage: () => undefined, onRelayDispatch: (sent) => { dispatched.push(sent) } }))
      .rejects.toThrow(networkFailureMessages.offline)
    expect(send).not.toHaveBeenCalled()
    expect(dispatched).toEqual([true, false])
  })

  it('names the network cause for an image edit that never left either', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED') }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.edit(4, {
      requestId: 'unsent-edit', group: '生图分组', model: 'gpt-image-2', prompt: '改一下', sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7,
    })).rejects.toThrow(networkFailureMessages.dns)
  })

  it.each([
    ['the connection is reset after it was made', new Error('net::ERR_CONNECTION_RESET')],
    ['the TLS handshake is cut mid-way', new Error('net::ERR_SSL_PROTOCOL_ERROR')],
    ['the request times out', new Error('net::ERR_TIMED_OUT')],
    ['a caller deadline passes', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['the network changes mid-request', new Error('net::ERR_NETWORK_CHANGED')],
    ['the network disconnects while waiting for a reply', new Error('net::ERR_INTERNET_DISCONNECTED')],
  ])('still warns against resubmitting when %s, because the POST may have been charged', async (label, failure) => {
    const fetchImpl = vi.fn(async () => { throw failure }) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: `maybe-sent-${label}`, group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7,
    })).rejects.toThrow(/结果不明确.*请勿立即重复提交/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('does not let the request timeout interrupt downloading an image that was already generated', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ url: 'https://imgen.x.ai/result.jpg' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl, { timeoutMs: 5 })
    const storeRemoteUrl = assets.storeRemoteUrl
    vi.mocked(assets.storeRemoteUrl).mockImplementation(async (_userId, _url, metadata) => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return {
        assetId: 'asset-url', localUrl: 'xingmang-asset://image/asset-url', mimeType: 'image/jpeg', fileName: 'b.jpg', ...metadata,
      }
    })
    await expect(service.generate(4, {
      requestId: 'slow-download', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    })).resolves.toMatchObject([{ assetId: 'asset-url' }])
    expect(storeRemoteUrl).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('warns against resubmission when a dispatched image request times out', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl, { timeoutMs: 5 })
    await expect(service.generate(4, {
      requestId: 'timeout-post', group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7,
    })).rejects.toThrow(/超时.*请勿立即重复提交/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('rejects image generation for a changed account before paid dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: 'account-switch', group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 8,
    })).rejects.toThrow('登录账号已变化')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stops before paid dispatch when the save location cannot be written', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const unwritable = new Error('保存位置无法写入，本次未扣费。请联系客服协助处理。')
    Object.assign(unwritable, { code: 'AI_OUTPUT_UNWRITABLE' })
    assets.assertWritable = vi.fn(async () => { throw unwritable })

    await expect(service.generate(4, {
      requestId: 'unwritable', group: '生图分组', model: 'gpt-image-2', prompt: '图', projectId: 'project-1',
    })).rejects.toBe(unwritable)
    expect(assets.assertWritable).toHaveBeenCalledWith(7, 'project-1')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(assets.storeBase64).not.toHaveBeenCalled()
  })

  it('probes the save location before image edits read sources or dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    assets.assertWritable = vi.fn(async () => { throw new Error('保存位置无法写入，本次未扣费。') })

    await expect(service.edit(4, {
      requestId: 'unwritable-edit', group: '生图分组', model: 'gpt-image-2', prompt: '改一下',
      sourceAssetIds: ['a'.repeat(43)],
    })).rejects.toThrow('本次未扣费')
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects a model missing from the selected group before paid dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl)
    credentials.resolveCredential.mockResolvedValue({
      userId: 7, group: '生图分组', models: ['gpt-image-2'], keyCreated: false,
      apiKey: 'sk-secret-never-return', keyId: 1, keyName: 'image',
    })

    await expect(service.generate(4, {
      requestId: 'unavailable-model', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '图',
    })).rejects.toThrow('当前分组「生图分组」不提供模型')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    [400, { error: { message: relayQuotaFailureMessages.balance } }],
    [422, { message: '内部说明，请向其他地方付款' }],
    [403, { error: [], message: '内部说明 /private/notes' }],
  ] as const)('uses a local fallback for an unrecognized image refusal on HTTP %d', async (status, payload) => {
    const fetchImpl = vi.fn(async () => response(payload, status))
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: 'unknown-refusal', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow('生图请求未被接受，请检查生成设置后重试')
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('redacts upstream secrets and remote URLs', async () => {
    const fetchImpl = vi.fn(async () => response({
      error: { message: 'Bearer sk-super-secret-value failed at https://private.example/path' },
    }, 400)) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: 'r4', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.not.toThrow(/sk-super|private\.example/)
  })

  it('sends image edits as multipart with repeated image fields and no manual content type', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const ids = ['a'.repeat(43), 'b'.repeat(43)]
    vi.mocked(assets.readOwned).mockImplementation(async (_userId, assetId) => ({
      asset: {
        assetId, localUrl: `xingmang-asset://image/${assetId}`,
        mimeType: assetId === ids[0] ? 'image/png' : 'image/jpeg',
        fileName: assetId === ids[0] ? 'source-a.png' : 'source-b.jpg',
      },
      bytes: Buffer.from(assetId === ids[0] ? 'source-a' : 'source-b'),
    }))

    await service.edit(4, {
      requestId: 'edit-1', group: '生图分组', model: 'gpt-image-2', prompt: '改成夜景',
      sourceAssetIds: ids, expectedUserId: 7, size: '1024x1024', quality: 'high',
    })

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/images/edits')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({ Accept: 'application/json', Authorization: 'Bearer sk-secret-never-return' })
    expect(init?.headers).not.toHaveProperty('Content-Type')
    expect(init?.body).toBeInstanceOf(FormData)
    const form = init?.body as FormData
    expect(form.get('model')).toBe('gpt-image-2')
    expect(form.get('prompt')).toBe('改成夜景')
    expect(form.get('n')).toBe('1')
    expect(form.get('size')).toBe('1024x1024')
    expect(form.get('quality')).toBe('high')
    expect(form.getAll('image')).toHaveLength(2)
    expect(form.getAll('image').map((value) => (value as File).name)).toEqual(['source-a.png', 'source-b.jpg'])
    expect(assets.readOwned).toHaveBeenNthCalledWith(1, 7, ids[0])
    expect(assets.readOwned).toHaveBeenNthCalledWith(2, 7, ids[1])
  })

  it('sends a masked edit as one image plus a mask file once the source size matches', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const id = 'a'.repeat(43)
    vi.mocked(assets.readOwned).mockResolvedValue({
      asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png', fileName: 'source.png' },
      bytes: pngHeader(64, 48),
    })
    const maskBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const png = vi.fn(async () => maskBytes)
    await service.edit(4, {
      requestId: 'mask-1', group: '生图分组', model: 'gpt-image-2', prompt: '换成红色',
      sourceAssetIds: [id], expectedUserId: 7, mask: { width: 64, height: 48, png },
    })
    const form = vi.mocked(fetchImpl).mock.calls[0][1]?.body as FormData
    expect(form.getAll('image')).toHaveLength(1)
    const mask = form.get('mask') as File
    expect(mask.name).toBe('mask.png')
    expect(mask.type).toBe('image/png')
    expect(new Uint8Array(await mask.arrayBuffer())).toEqual(maskBytes)
    expect(png).toHaveBeenCalledOnce()
  })

  it('refuses a masked edit whose source is another size, or has more than one source, before dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const id = 'a'.repeat(43)
    // The record says 64 x 48; the bytes going out are 65 x 48, and those are what the relay compares.
    vi.mocked(assets.readOwned).mockResolvedValue({
      asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png', fileName: 'source.png', width: 64, height: 48 },
      bytes: pngHeader(65, 48),
    })
    const png = vi.fn(async () => new Uint8Array(8))
    const input = { requestId: 'mask-2', group: '生图分组', model: 'gpt-image-2', prompt: '换成红色', expectedUserId: 7, mask: { width: 64, height: 48, png } }
    await expect(service.edit(4, { ...input, sourceAssetIds: [id] })).rejects.toThrow('原图像素尺寸与蒙版不一致')
    await expect(service.edit(4, { ...input, requestId: 'mask-3', sourceAssetIds: [id, 'b'.repeat(43)] })).rejects.toThrow('局部修改只能用一张原图')
    expect(png).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('G22: refuses non-empty masks on every model without supportsMask before asset reads or network dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const id = 'a'.repeat(43)
    const png = vi.fn(async () => new Uint8Array(8))
    const unsupportedModels = [
      'gemini-3.1-flash-image',
      'nano-banana-pro',
      'nano-banana-3',
      'grok-imagine-image',
      'jimeng_high_aes_general_v21_L',
      'gpt-image-2.5-flare',
      'gpt-image-2.6-flare',
      'dall-e-3',
    ]
    for (const [index, model] of unsupportedModels.entries()) {
      await expect(service.edit(4, {
        requestId: `mask-g22-${index}`,
        group: '生图分组',
        model,
        prompt: '局部重绘',
        sourceAssetIds: [id],
        expectedUserId: 7,
        mask: { width: 64, height: 48, png },
      }), model).rejects.toThrow('当前模型尚未接通蒙版局部修改，请选择支持的 GPT Image 模型；不会改为整图生成')
    }
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(png).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects image edits across accounts and invalid asset lists before network dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const id = 'a'.repeat(43)
    await expect(service.edit(4, {
      requestId: 'edit-account', group: 'g', model: 'gpt-image-2', prompt: 'p', sourceAssetIds: [id], expectedUserId: 8,
    })).rejects.toThrow('登录账号已变化')
    await expect(service.edit(4, {
      requestId: 'edit-duplicate', group: 'g', model: 'gpt-image-2', prompt: 'p', sourceAssetIds: [id, id],
    })).rejects.toThrow('不能重复')
    await expect(service.edit(4, {
      requestId: 'edit-too-many', group: 'g', model: 'gpt-image-2', prompt: 'p',
      sourceAssetIds: ['a', 'b', 'c', 'd', 'e'].map((prefix) => prefix.repeat(43)),
    })).rejects.toThrow('1-4')
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects providers without image-edit support before asset reads or network dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    await expect(service.edit(4, {
      requestId: 'edit-unsupported', group: '生图分组', model: 'jimeng_high_aes_general_v21_L', prompt: '改成夜景',
      sourceAssetIds: ['a'.repeat(43)],
    })).rejects.toThrow('不支持图片编辑')
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  // yoyo 12-10：创作页选 gemini-3-pro-image，参考图按钮是灰的。中转的改图接口不收 Gemini，参考图跟着它出图的对话请求发。
  it('sends Gemini edits to Chat Completions with the references read for the account as image parts', async () => {
    const fetchImpl = vi.fn(async () => response({
      choices: [{ message: { content: '![image](data:image/png;base64,aGVsbG8=)' } }],
    })) as unknown as typeof fetch
    const prepared = Buffer.concat([pngHeader(2048, 1536), Buffer.from('shrunk')])
    const prepareReference = vi.fn((bytes: Buffer) => bytes.length > 100 ? prepared : bytes)
    const { service, assets } = setup(fetchImpl, { prepareReference })
    const ids = ['a'.repeat(43), 'b'.repeat(43)]
    const small = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])
    // A 4K picture from the library, recorded as PNG: it goes out as what the shrink handed back.
    const large = Buffer.concat([pngHeader(4096, 3072), Buffer.alloc(200)])
    vi.mocked(assets.readOwned).mockImplementation(async (_userId, assetId) => ({
      asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: assetId === ids[0] ? 'image/jpeg' : 'image/png', fileName: `${assetId}.img` },
      bytes: assetId === ids[0] ? small : large,
    }))

    await service.edit(4, {
      requestId: 'edit-gemini', group: '图片模型', model: 'nano-banana-pro', prompt: '换成夜景',
      sourceAssetIds: ids, expectedUserId: 7, projectId: 'project-1', size: '1280x720', imageResolution: '2K',
    })

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://xm.solov.cc/v1/chat/completions')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-never-return', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'nano-banana-pro',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '换成夜景' },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${small.toString('base64')}` } },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${prepared.toString('base64')}` } },
        ],
      }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '16:9', image_size: '2K' } } },
    })
    expect(assets.readOwned).toHaveBeenNthCalledWith(1, 7, ids[0], 'project-1')
    expect(assets.readOwned).toHaveBeenNthCalledWith(2, 7, ids[1], 'project-1')
    expect(prepareReference).toHaveBeenCalledTimes(2)
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'data:image/png;base64,aGVsbG8=', { projectId: 'project-1', prompt: '换成夜景' })
  })

  it('refuses a Gemini edit with a mask, or a reference that is not a picture, before anything is paid', async () => {
    const fetchImpl = vi.fn(async () => response({ choices: [{ message: { content: '![image](data:image/png;base64,aGVsbG8=)' } }] })) as unknown as typeof fetch
    const { service, assets, credentials } = setup(fetchImpl)
    const png = vi.fn(async () => new Uint8Array(8))
    await expect(service.edit(4, {
      requestId: 'edit-gemini-mask', group: '图片模型', model: 'gemini-3.1-flash-image', prompt: '换成红色',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7, mask: { width: 64, height: 48, png },
    })).rejects.toThrow('蒙版局部修改')
    expect(credentials.resolveCredential).not.toHaveBeenCalled()
    // The default reader hands back bytes that are not an image at all.
    await expect(service.edit(4, {
      requestId: 'edit-gemini-not-image', group: '图片模型', model: 'gemini-3.1-flash-image', prompt: '改一下',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7,
    })).rejects.toThrow('图片内容无效')
    expect(assets.readOwned).toHaveBeenCalledOnce()
    expect(png).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stops a Gemini edit before dispatch when shrinking a reference fails', async () => {
    const fetchImpl = vi.fn(async () => response({ choices: [{ message: { content: '![image](data:image/png;base64,aGVsbG8=)' } }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl, { prepareReference: () => { throw new Error('该图片无法打开，请更换图片后重试') } })
    vi.mocked(assets.readOwned).mockResolvedValue({
      asset: { assetId: 'a'.repeat(43), localUrl: `xingmang-asset://image/${'a'.repeat(43)}`, mimeType: 'image/png', fileName: 'source.png' },
      bytes: pngHeader(64, 48),
    })
    await expect(service.edit(4, {
      requestId: 'edit-gemini-shrink', group: '图片模型', model: 'gemini-3.1-flash-image', prompt: '改一下',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7,
    })).rejects.toThrow('该图片无法打开')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('allows Grok image editing and omits unsupported size and quality fields', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await service.edit(3, {
      requestId: 'edit-grok', group: '生图分组', model: 'grok-imagine-image-2.0', prompt: '改成夜景',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7, size: '1024x1024', quality: 'high',
    })

    const form = vi.mocked(fetchImpl).mock.calls[0][1]?.body as FormData
    expect(form.get('model')).toBe('grok-imagine-image-2.0')
    expect(form.get('response_format')).toBe('b64_json')
    expect(form.get('size')).toBeNull()
    expect(form.get('quality')).toBeNull()
  })

  it('enforces the aggregate edit-source size before dispatch', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.readOwned).mockResolvedValue({
      asset: {
        assetId: 'a'.repeat(43), localUrl: `xingmang-asset://image/${'a'.repeat(43)}`,
        mimeType: 'image/png', fileName: 'large.png',
      },
      bytes: Buffer.alloc(64 * 1024 * 1024 + 1),
    })
    await expect(service.edit(4, {
      requestId: 'edit-large', group: 'g', model: 'gpt-image-2', prompt: 'p', sourceAssetIds: ['a'.repeat(43)],
    })).rejects.toThrow('64 MB')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reports cancellation during local asset validation as not dispatched', async () => {
    let release!: (value: Awaited<ReturnType<AiImageAssetWriter['readOwned']>>) => void
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    vi.mocked(assets.readOwned).mockImplementation(() => new Promise((resolve) => { release = resolve }))
    const pending = service.edit(4, {
      requestId: 'edit-cancel-local', group: 'g', model: 'gpt-image-2', prompt: 'p', sourceAssetIds: ['a'.repeat(43)],
    })
    await vi.waitFor(() => expect(assets.readOwned).toHaveBeenCalled())
    expect(service.cancel(4, 'edit-cancel-local')).toEqual({ canceled: true, mayStillComplete: false })
    release({
      asset: {
        assetId: 'a'.repeat(43), localUrl: `xingmang-asset://image/${'a'.repeat(43)}`,
        mimeType: 'image/png', fileName: 'source.png',
      },
      bytes: Buffer.from('source'),
    })
    await expect(pending).rejects.toThrow('已取消生图请求')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    [400, { error: { message: "Invalid size '1025x1024'" } }, '不支持这个图片尺寸'],
    // 参考图文件太大不是尺寸不对，审核的英文原话也不上屏（#1101 第4条）。
    [400, { error: { message: 'Invalid image: file size must be less than 20 MB.' } }, '参考图过大，服务端无法接收。请更换较小的图片或压缩后重试。'],
    [400, { error: { message: 'Your request was rejected as a result of our safety system.', code: 'moderation_blocked' } },
      '本次描述或参考图未通过安全审核，未生成图片。请调整描述或更换图片后重试。'],
    [400, { error: { message: 'Request rejected', code: 'content_policy_violation' } }, '本次描述或参考图未通过安全审核'],
    [403, { error: { message: 'Project does not have access to model' } }, '暂无该生图模型权限'],
    [403, { error: { message: '用户额度不足, 剩余额度: ＄0.000000 (request id: r1)', code: 'insufficient_user_quota' } }, '当前账号余额不足，请充值后重试'],
    [403, { error: { message: 'token quota is not enough, token remain quota: ＄0.001000, need quota: ＄0.050000', code: 'pre_consume_token_quota_failed' } }, '额度上限已用完'],
    [401, { error: { message: '无效的令牌 (request id: r2)', type: 'new_api_error', code: '' } }, '密钥已失效，重新发送后将自动更换新密钥'],
    [429, { error: { message: 'API key 额度已用完', type: 'insufficient_quota', code: 'insufficient_quota' } }, '额度上限已用完'],
    [429, { error: { message: 'rate limited' } }, '生图服务繁忙'],
    [503, { error: { message: 'upstream unavailable' } }, '结果不明确'],
  ])('maps HTTP %s image failures to an actionable message', async (status, payload, expected) => {
    const fetchImpl = vi.fn(async () => response(payload, status)) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, {
      requestId: `failure-${status}`, group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow(expected)
  })

  // 历史账号站提交前计费复查没过（#1240）：英文原话不上屏，换成余额不足那句，聊天页据此给「前往充值」。
  it('points the history-account site to recharging when the billing re-check fails', async () => {
    const payload = { error: { message: 'insufficient balance', type: 'billing_error' } }
    const fetchImpl = vi.fn(async () => response(payload, 403)) as unknown as typeof fetch
    const { service } = setup(fetchImpl, { backend: 'sub2api' })
    await expect(service.generate(4, {
      requestId: 'sub2api-balance', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.toThrow(relayQuotaFailureMessages.balance)
    // xm 站出现同一句只可能是渠道上游转回来的，那不是客户该充值的事。
    const relayed = setup(vi.fn(async () => response(payload, 403)) as unknown as typeof fetch)
    await expect(relayed.service.generate(4, {
      requestId: 'new-api-relayed', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })).rejects.not.toThrow(relayQuotaFailureMessages.balance)
  })

  it('cancels only an owned request and warns that it may still complete', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    const pending = service.generate(4, {
      requestId: 'r5', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    expect(service.cancel(5, 'r5')).toEqual({ canceled: false, mayStillComplete: false })
    expect(service.cancel(4, 'r5')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('服务端可能仍在生成')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('bounds concurrency and cancels queued work without resolving credentials or fetching', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl, { maxActive: 1, maxQueued: 1 })
    const running = service.generate(4, {
      requestId: 'bounded-running', group: '生图分组', model: 'gpt-image-2', prompt: '图一',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    const queued = service.generate(4, {
      requestId: 'bounded-queued', group: '生图分组', model: 'gpt-image-2', prompt: '图二',
    })

    expect(service.cancel(4, 'bounded-queued')).toEqual({ canceled: true, mayStillComplete: false })
    await expect(queued).rejects.toThrow('已取消生图请求')
    expect(credentials.resolveCredential).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    expect(service.cancel(4, 'bounded-running')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(running).rejects.toThrow('服务端可能仍在生成')
  })

  it('lets the canvas stop a request that is still queued or preparing before the account is known', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl, { maxActive: 1, maxQueued: 1 })
    let releaseCredential: () => void = () => undefined
    const credentialGate = new Promise<void>((resolve) => { releaseCredential = resolve })
    const resolveCredential = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementationOnce(async (group: string) => {
      await credentialGate
      return resolveCredential(group)
    })
    const preparing = service.generate(4, {
      requestId: 'canvas-preparing', group: '生图分组', model: 'gpt-image-2', prompt: '图一', expectedUserId: 7,
    })
    const queued = service.generate(4, {
      requestId: 'canvas-queued', group: '生图分组', model: 'gpt-image-2', prompt: '图二', expectedUserId: 7,
    })
    await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledTimes(1))

    expect(service.cancel(4, 'canvas-queued', 8)).toEqual({ canceled: false, mayStillComplete: false })
    expect(service.cancel(4, 'canvas-queued', 7)).toEqual({ canceled: true, mayStillComplete: false })
    expect(service.cancel(4, 'canvas-preparing', 7)).toEqual({ canceled: true, mayStillComplete: false })
    releaseCredential()

    await expect(queued).rejects.toThrow('已取消生图请求')
    await expect(preparing).rejects.toThrow('已取消生图请求')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'reject'])('cancels preparing and queued pictures only for the submitting account before credentials %s', async (outcome) => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] }))
    const { service, credentials, assets } = setup(fetchImpl, { maxActive: 1, maxQueued: 2 })
    assets.prepareProject = vi.fn(async () => undefined)
    assets.assertWritable = vi.fn(async () => undefined)
    let releaseCredential!: () => void
    const gate = new Promise<void>((resolve) => { releaseCredential = resolve })
    const resolveCredential = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementationOnce(async (group) => {
      await gate
      if (outcome === 'reject') throw new Error('凭据准备失败')
      return { ...await resolveCredential(group), userId: 8 }
    })
    const input = { group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 8 }
    const preparing = service.edit(4, { ...input, requestId: 'preparing', projectId: 'project-8', sourceAssetIds: ['a'.repeat(43)] })
    const queued = service.generate(4, { ...input, requestId: 'queued' })
    const other = service.generate(4, { ...input, requestId: 'other', expectedUserId: 7 })
    await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledTimes(1))

    expect(service.cancelUser(9)).toBe(0)
    const canceled = service.cancelUser(8)
    releaseCredential()
    const outcomes = await Promise.allSettled([preparing, queued, other])
    expect(canceled).toBe(2)
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: new Error('已取消生图请求') },
      { status: 'rejected', reason: new Error('已取消生图请求') },
      { status: 'fulfilled', value: [{ assetId: 'asset-b64' }] },
    ])
    await service.whenIdle()
    expect(credentials.resolveCredential).toHaveBeenCalledTimes(2)
    expect(assets.prepareProject).toHaveBeenCalledExactlyOnceWith(7, undefined)
    expect(assets.assertWritable).toHaveBeenCalledExactlyOnceWith(7, undefined)
    expect(assets.readOwned).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'aGVsbG8=', { prompt: '图' })
  })

  it('requires a known owner for account-scoped stops but still lets the sender stop an unbound picture', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [] }))
    const { service } = setup(fetchImpl)
    const pending = service.generate(4, { requestId: 'unbound', group: '生图分组', model: 'gpt-image-2', prompt: '图' })
    expect(service.cancelUser(7)).toBe(0)
    const scoped = service.cancel(4, 'unbound', 7)
    const bySender = service.cancel(4, 'unbound')
    const [outcome] = await Promise.allSettled([pending])
    expect(scoped).toEqual({ canceled: false, mayStillComplete: false })
    expect(bySender).toEqual({ canceled: true, mayStillComplete: false })
    expect(outcome).toMatchObject({ status: 'rejected', reason: new Error('已取消生图请求') })
    await service.whenIdle()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects work beyond maxQueued without starting credentials or fetch', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service, credentials } = setup(fetchImpl, { maxActive: 1, maxQueued: 1 })
    const running = service.generate(4, {
      requestId: 'full-running', group: '生图分组', model: 'gpt-image-2', prompt: '图一',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    const queued = service.generate(4, {
      requestId: 'full-queued', group: '生图分组', model: 'gpt-image-2', prompt: '图二',
    })

    await expect(service.generate(4, {
      requestId: 'full-overflow', group: '生图分组', model: 'gpt-image-2', prompt: '图三',
    })).rejects.toThrow('队列已满')
    expect(credentials.resolveCredential).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    expect(service.cancelAll()).toBe(2)
    await expect(running).rejects.toThrow('服务端可能仍在生成')
    await expect(queued).rejects.toThrow('已取消生图请求')
  })

  it('shutdown aborts active work, rejects queued work, and closes the service queue', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl, { maxActive: 1, maxQueued: 1 })
    const running = service.generate(4, {
      requestId: 'shutdown-running', group: '生图分组', model: 'gpt-image-2', prompt: '图一',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    const queued = service.generate(4, {
      requestId: 'shutdown-queued', group: '生图分组', model: 'gpt-image-2', prompt: '图二',
    })

    expect(service.shutdown()).toBe(2)
    await expect(running).rejects.toThrow('服务端可能仍在生成')
    await expect(queued).rejects.toThrow('已取消生图请求')
    await expect(service.generate(4, {
      requestId: 'shutdown-rejected', group: '生图分组', model: 'gpt-image-2', prompt: '图三',
    })).rejects.toThrow('队列已关闭')
    expect(service.shutdown()).toBe(0)
  })

  it('cancels pending image requests by sender, account, or application lifecycle', async () => {
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)

    const bySender = service.generate(4, {
      requestId: 'sender-request', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    expect(service.cancelSender(5)).toBe(0)
    expect(service.cancelSender(4)).toBe(1)
    await expect(bySender).rejects.toThrow('服务端可能仍在生成')

    const byUser = service.generate(6, {
      requestId: 'user-request', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    expect(service.cancelUser(8)).toBe(0)
    expect(service.cancelUser(7)).toBe(1)
    await expect(byUser).rejects.toThrow('服务端可能仍在生成')

    const byApplication = service.generate(7, {
      requestId: 'app-request', group: '生图分组', model: 'gpt-image-2', prompt: '图',
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3))
    expect(service.cancelAll()).toBe(1)
    await expect(byApplication).rejects.toThrow('服务端可能仍在生成')
    expect(service.cancelAll()).toBe(0)
  })
})

// #1394 第 6 条：画布那份停止、关窗、换号时不掐断已经发出去的请求，图照样存进付钱的账号并打标签。
describe('canvas image service after a stop', () => {
  function heldFetch() {
    const requests: Array<{ signal: AbortSignal; resolve(value: Response): void }> = []
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const signal = init?.signal as AbortSignal
      requests.push({ signal, resolve })
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    return { fetchImpl, requests }
  }

  function canvasSetup(fetchImpl: typeof fetch, extra: { timeoutMs?: number; maxActive?: number; maxQueued?: number } = {}) {
    const base = setup(fetchImpl, extra)
    const addTag = vi.fn(async () => undefined)
    const onFinishedAfterStop = vi.fn()
    const assets: AiImageAssetWriter = { ...base.assets, addTag }
    const service = createAiImageService({
      baseUrl: 'https://xm.solov.cc',
      credentials: base.credentials,
      assets,
      fetchImpl,
      finishDispatchedAfterStop: true,
      onFinishedAfterStop,
      ...extra,
    })
    return { ...base, service, addTag, onFinishedAfterStop }
  }

  const projectId = '11111111-1111-1111-1111-111111111111'

  it('releases the caller on stop but lets the paid request finish into the paying account library with the stop tag', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, assets, addTag, onFinishedAfterStop } = canvasSetup(fetchImpl)
    const stages: string[] = []
    const pending = service.generate(4, {
      requestId: 'canvas-run:stopped', group: '生图分组', model: 'gpt-image-2', prompt: '一只猫', expectedUserId: 7, projectId,
    }, { onStage: (stage) => { stages.push(stage) } })
    await vi.waitFor(() => expect(requests).toHaveLength(1))

    expect(service.cancel(4, 'canvas-run:stopped', 7)).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('已停止等待；服务端可能仍在生成图片')
    expect(requests[0].signal.aborted).toBe(false)
    expect(service.cancel(4, 'canvas-run:stopped', 7)).toEqual({ canceled: false, mayStillComplete: false })
    await service.whenIdle()

    requests[0].resolve(response({ data: [{ b64_json: 'aGVsbG8=' }] }))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalledWith({ requestId: 'canvas-run:stopped', stored: 1 }))
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'aGVsbG8=', { projectId, prompt: '一只猫' })
    expect(addTag).toHaveBeenCalledWith(7, ['asset-b64'], chargedAfterStopAssetTag, projectId)
    expect(chargedAfterStopAssetTag).toBe('已停止，但已扣费')
    // The run is already recorded as stopped; nothing of the late result may report into it.
    expect(stages).toEqual([])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('counts a paid picture still coming in after a stop as pending, so an update restart asks first (D10)', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, onFinishedAfterStop } = canvasSetup(fetchImpl)
    expect(service.hasPendingWork()).toBe(false)
    const pending = service.generate(4, {
      requestId: 'canvas-run:pending', group: '生图分组', model: 'gpt-image-2', prompt: '一只猫', expectedUserId: 7, projectId,
    })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(service.hasPendingWork()).toBe(true)
    service.cancel(4, 'canvas-run:pending', 7)
    await expect(pending).rejects.toThrow('已停止等待')
    expect(service.hasPendingWork()).toBe(true)
    requests[0].resolve(response({ data: [{ b64_json: 'aGVsbG8=' }] }))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalled())
    await vi.waitFor(() => expect(service.hasPendingWork()).toBe(false))
  })

  it('still cancels requests that have not gone out, so nothing is paid for them', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, credentials, assets, addTag } = canvasSetup(fetchImpl, { maxActive: 1, maxQueued: 1 })
    let releaseCredential: () => void = () => undefined
    const credentialGate = new Promise<void>((resolve) => { releaseCredential = resolve })
    const resolveCredential = credentials.resolveCredential.getMockImplementation()!
    credentials.resolveCredential.mockImplementationOnce(async (group: string) => {
      await credentialGate
      return resolveCredential(group)
    })
    const preparing = service.generate(4, {
      requestId: 'canvas-preparing', group: '生图分组', model: 'gpt-image-2', prompt: '图一', expectedUserId: 7, projectId,
    })
    const queued = service.generate(4, {
      requestId: 'canvas-queued', group: '生图分组', model: 'gpt-image-2', prompt: '图二', expectedUserId: 7, projectId,
    })
    await vi.waitFor(() => expect(credentials.resolveCredential).toHaveBeenCalledTimes(1))

    expect(service.cancel(4, 'canvas-queued', 7)).toEqual({ canceled: true, mayStillComplete: false })
    expect(service.cancelSender(4)).toBe(1)
    releaseCredential()
    await expect(queued).rejects.toThrow('已取消生图请求')
    await expect(preparing).rejects.toThrow('已取消生图请求')
    await service.whenIdle()
    expect(requests).toHaveLength(0)
    expect(assets.storeBase64).not.toHaveBeenCalled()
    expect(addTag).not.toHaveBeenCalled()
  })

  it('keeps paid requests running through a window close and an account switch without holding up the switch', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, credentials, assets, addTag, onFinishedAfterStop } = canvasSetup(fetchImpl, { maxActive: 3 })
    const closed = service.generate(4, {
      requestId: 'canvas-closed', group: '生图分组', model: 'gpt-image-2', prompt: '关窗', expectedUserId: 7, projectId,
    })
    const switched = service.generate(5, {
      requestId: 'canvas-switched', group: '生图分组', model: 'gpt-image-2', prompt: '换号', expectedUserId: 7, projectId,
    })
    await vi.waitFor(() => expect(requests).toHaveLength(2))

    expect(service.cancelSender(4)).toBe(1)
    await expect(closed).rejects.toThrow('服务端可能仍在生成')
    // main.ts quiesces an account switch with cancelAll() and then waits for whenIdle().
    expect(service.cancelAll()).toBe(1)
    await expect(switched).rejects.toThrow('服务端可能仍在生成')
    await service.whenIdle()
    expect(requests.every((request) => !request.signal.aborted)).toBe(true)

    // The next account signs in before the late answers arrive.
    credentials.resolveCredential.mockImplementation(async (group: string) => ({
      userId: 9, group, models: ['gpt-image-2'], keyCreated: false, apiKey: 'sk-next-account', keyId: 2, keyName: 'image',
    }))
    requests[0].resolve(response({ data: [{ b64_json: 'aGVsbG8=' }] }))
    requests[1].resolve(response({ data: [{ url: 'https://images.example/late.png' }] }))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalledTimes(2))
    expect(assets.storeBase64).toHaveBeenCalledWith(7, 'aGVsbG8=', { projectId, prompt: '关窗' })
    expect(assets.storeRemoteUrl).toHaveBeenCalledWith(7, 'https://images.example/late.png', { projectId, prompt: '换号' })
    expect(addTag).toHaveBeenCalledWith(7, ['asset-b64'], chargedAfterStopAssetTag, projectId)
    expect(addTag).toHaveBeenCalledWith(7, ['asset-url'], chargedAfterStopAssetTag, projectId)
    expect(JSON.stringify([vi.mocked(assets.storeBase64).mock.calls, vi.mocked(assets.storeRemoteUrl).mock.calls, addTag.mock.calls])).not.toContain('9')
  })

  it('still ends a stopped request at the original total timeout and stores nothing', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, assets, addTag, onFinishedAfterStop } = canvasSetup(fetchImpl, { timeoutMs: 1_000 })
    const pending = service.generate(4, {
      requestId: 'canvas-timeout', group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7, projectId,
    })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(service.cancel(4, 'canvas-timeout')).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('服务端可能仍在生成')

    await vi.waitFor(
      () => expect(onFinishedAfterStop).toHaveBeenCalledWith({ requestId: 'canvas-timeout', error: '生图请求超时' }),
      { timeout: 5_000 },
    )
    expect(requests[0].signal.aborted).toBe(true)
    expect(assets.storeBase64).not.toHaveBeenCalled()
    expect(addTag).not.toHaveBeenCalled()
  })

  it('logs a failed late answer without tagging anything and keeps the queue slot until it ends', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, addTag, onFinishedAfterStop } = canvasSetup(fetchImpl, { maxActive: 1 })
    const stopped = service.generate(4, {
      requestId: 'canvas-failed', group: '生图分组', model: 'gpt-image-2', prompt: '图', expectedUserId: 7, projectId,
    })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    service.cancel(4, 'canvas-failed')
    await expect(stopped).rejects.toThrow('服务端可能仍在生成')

    // The paid request still holds the only slot, so the next one waits for it.
    const next = service.generate(4, {
      requestId: 'canvas-next', group: '生图分组', model: 'gpt-image-2', prompt: '下一张', expectedUserId: 7, projectId,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toHaveLength(1)

    requests[0].resolve(response({ error: { message: 'Project does not have access to model' } }, 403))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalledWith({
      requestId: 'canvas-failed', error: '当前账号暂无该生图模型权限，请切换其他模型',
    }))
    expect(addTag).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    requests[1].resolve(response({ data: [{ b64_json: 'aGVsbG8=' }] }))
    await expect(next).resolves.toHaveLength(1)
    expect(addTag).not.toHaveBeenCalled()
  })

  // 发版前复查 C4-28：停了以后接着收的那张图没下下来，链接照样记着；只告诉点停止的那个页面，重新下载的图照样打「已停止，但已扣费」。
  it('keeps the link of a picture that did not download after a stop, tells the page that stopped it, and tags it once downloaded again', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, assets, addTag, onFinishedAfterStop } = canvasSetup(fetchImpl)
    const pending = service.generate(4, { requestId: 'chat-image-stopped', group: '图片模型', model: 'gpt-image-2', prompt: '一只猫', expectedUserId: 7 })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(service.cancel(4, 'chat-image-stopped', 7)).toEqual({ canceled: true, mayStillComplete: true })
    await expect(pending).rejects.toThrow('已停止等待')
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(Object.assign(new Error('图片下载超时'), { code: 'AI_IMAGE_DOWNLOAD_FAILED', attempts: 5, host: 'download.example' }))

    requests[0].resolve(response({ data: [{ url: 'https://download.example/a.png' }] }))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalledWith({
      requestId: 'chat-image-stopped', error: aiImageDownloadMessages.failed, downloadHeld: { senderId: 4, userId: 7 },
    }))
    expect(service.hasHeldDownload(7, 'chat-image-stopped')).toBe(true)
    expect(addTag).not.toHaveBeenCalled()

    await expect(service.retryDownload(7, 'chat-image-stopped')).resolves.toEqual([expect.objectContaining({ assetId: 'asset-url' })])
    expect(addTag).toHaveBeenCalledWith(7, ['asset-url'], chargedAfterStopAssetTag, undefined)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('builds the page notice only for a stop whose picture is waiting to be downloaded again', () => {
    expect(buildImageDownloadHeldNotice({ requestId: 'r1', error: aiImageDownloadMessages.failed, downloadHeld: { senderId: 4, userId: 7 } }))
      .toEqual({ senderId: 4, event: { requestId: 'r1', type: 'image-download-held' } })
    expect(buildImageDownloadHeldNotice({ requestId: 'r1', error: aiImageDownloadMessages.failed })).toBeNull()
    expect(buildImageDownloadHeldNotice({ requestId: 'r1', stored: 1 })).toBeNull()
  })

  it('never tells the next account about a picture that did not download after an account switch', async () => {
    const { fetchImpl, requests } = heldFetch()
    const { service, assets, onFinishedAfterStop } = canvasSetup(fetchImpl)
    const pending = service.generate(4, { requestId: 'chat-image-switched', group: '图片模型', model: 'gpt-image-2', prompt: '一只猫', expectedUserId: 7 })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(service.cancelUser(7)).toBe(1)
    await expect(pending).rejects.toThrow('已停止等待')
    vi.mocked(assets.storeRemoteUrl).mockRejectedValueOnce(Object.assign(new Error('图片下载超时'), { code: 'AI_IMAGE_DOWNLOAD_FAILED', attempts: 5, host: 'download.example' }))

    requests[0].resolve(response({ data: [{ url: 'https://download.example/a.png' }] }))
    await vi.waitFor(() => expect(onFinishedAfterStop).toHaveBeenCalledWith({ requestId: 'chat-image-switched', error: aiImageDownloadMessages.failed }))
    // The paying account can still have it downloaded again; only the page is not told.
    expect(service.hasHeldDownload(7, 'chat-image-switched')).toBe(true)
  })
})

// AI 对话页那份不开这个选项：停止、关窗、换号照旧掐断，什么都不存（#1394 第 6 条要求的回归）。
describe('chat image service stop behaviour', () => {
  it.each([
    ['stop', (service: ReturnType<typeof setup>['service']) => service.cancel(4, 'chat-request').canceled],
    ['window close', (service: ReturnType<typeof setup>['service']) => service.cancelSender(4) === 1],
    ['account switch', (service: ReturnType<typeof setup>['service']) => service.cancelAll() === 1],
  ])('aborts a dispatched request on %s and stores nothing', async (_label, stop) => {
    const requests: AbortSignal[] = []
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      requests.push(init?.signal as AbortSignal)
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as unknown as typeof fetch
    const { service, assets } = setup(fetchImpl)
    const pending = service.generate(4, { requestId: 'chat-request', group: '生图分组', model: 'gpt-image-2', prompt: '图' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))

    expect(stop(service)).toBe(true)
    await expect(pending).rejects.toThrow('已停止等待；服务端可能仍在生成图片')
    expect(requests[0].aborted).toBe(true)
    await service.whenIdle()
    expect(assets.storeBase64).not.toHaveBeenCalled()
    expect(assets.storeRemoteUrl).not.toHaveBeenCalled()
  })
})

describe('AI image service relay billing', () => {
  it('reports the request leaving and the request id the relay answered with', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: 'aGVsbG8=' }] }), {
      headers: { 'content-type': 'application/json', 'x-oneapi-request-id': '20261110130000123456789abcdef' },
    })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    const reports: unknown[] = []
    await service.generate(4, { requestId: 'billed', group: '生图分组', model: 'gpt-image-2', prompt: '一张图' }, {
      onStage: () => undefined,
      onRelayDispatch: (sent) => { reports.push(['dispatch', sent]) },
      onRelayAnswer: (id) => { reports.push(['answer', id]) },
    })
    expect(reports).toEqual([['dispatch', true], ['answer', '20261110130000123456789abcdef']])
  })

  it('takes back the dispatch of a request that never left, and reports a refused answer too', async () => {
    const unsent = vi.fn(async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED') }) as unknown as typeof fetch
    const reports: unknown[] = []
    const observer = {
      onStage: () => undefined,
      onRelayDispatch: (sent: boolean) => { reports.push(['dispatch', sent]) },
      onRelayAnswer: (id: string | null) => { reports.push(['answer', id]) },
    }
    await expect(setup(unsent).service.generate(4, { requestId: 'unsent', group: '生图分组', model: 'gpt-image-2', prompt: '图' }, observer)).rejects.toThrow(networkFailureMessages.dns)
    expect(reports).toEqual([['dispatch', true], ['dispatch', false]])
    reports.length = 0
    const refused = vi.fn(async () => new Response(JSON.stringify({ error: { message: '图片内容审核未通过' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'req-refused' },
    })) as unknown as typeof fetch
    await expect(setup(refused).service.generate(4, { requestId: 'refused', group: '生图分组', model: 'gpt-image-2', prompt: '图' }, observer)).rejects.toThrow()
    expect(reports).toEqual([['dispatch', true], ['answer', 'req-refused']])
  })

  it('never lets a broken billing observer break the request', async () => {
    const fetchImpl = vi.fn(async () => response({ data: [{ b64_json: 'aGVsbG8=' }] })) as unknown as typeof fetch
    const { service } = setup(fetchImpl)
    await expect(service.generate(4, { requestId: 'broken', group: '生图分组', model: 'gpt-image-2', prompt: '图' }, {
      onStage: () => undefined,
      onRelayDispatch: () => { throw new Error('boom') },
      onRelayAnswer: () => { throw new Error('boom') },
    })).resolves.toHaveLength(1)
  })
})
