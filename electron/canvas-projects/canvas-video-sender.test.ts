import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createAiVideoService } from '../ai-video-service'
import type { ChatCredentialCoordinator } from '../chat-credential-coordinator'
import { GenerationNotSubmitted } from '../generation-desk'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { solidPng } from './canvas-fixture.test-support'
import { relayAnswer } from './canvas-service.test-support'
import { createCanvasVideoSender } from './canvas-video-sender'

type Credential = Awaited<ReturnType<ChatCredentialCoordinator['resolveCredential']>>

function world(answer: () => Response, change: Partial<Credential> | Error = {}, frames: readonly Buffer[] = [], readKey: () => Promise<string | undefined> = async () => 'sk-unit-test') {
  const relay = vi.fn<typeof fetch>(async () => answer())
  const shared = {
    baseUrl: 'https://relay.test', fetchImpl: relay,
    credentials: {
      resolveCredential: async (group: string): Promise<Credential> => {
        if (change instanceof Error) throw change
        return { userId: 7, group, models: ['minimax-h3-base'], keyCreated: false, apiKey: 'sk-unit-test', keyId: 1, keyName: 'video', ...change }
      },
    },
  }
  return {
    relay,
    /** The same service as the classic canvas runs it, with its own words. */
    async classic(): Promise<string> {
      const service = createAiVideoService({
        ...shared,
        tasks: {
          list: async () => [], reserve: async () => 'r', commitReservation: async () => undefined, releaseReservation: async () => undefined, remove: async () => undefined,
          finish: async () => undefined, findFinished: async () => null, markUnconfirmed: async () => false, clearUnconfirmed: async () => undefined, findUnconfirmed: async () => null,
        },
        assets: {
          storeMp4: () => Promise.reject(new Error('unused')), readImageDataUri: () => Promise.reject(new Error('unused')),
          readOwned: async (_userId, assetId) => ({ asset: { mimeType: 'image/png' }, bytes: frames[Number(assetId[0])] }),
        },
      })
      const imageAssetIds = frames.map((_bytes, index) => String(index).padEnd(43, 'a'))
      return service.generate(1, {
        requestId: 'classic', group: '视频', model: 'minimax-h3-base', prompt: '海浪', seconds: '5', mode: imageAssetIds.length ? 'i2va' : 't2va', imageAssetIds, expectedUserId: 7,
      }).then(() => 'made', (error: Error) => error.message)
    },
    send: () => createCanvasVideoSender({ ...shared, readKey }).send(
      { userId: 7, model: { id: 'minimax-h3-base', group: '视频', providerId: 'minimax' }, prompt: '海浪', seconds: 5, ratio: '16:9', resolution: '480p', frames },
      { projectId: randomUUID(), requestId: randomUUID(), signal: new AbortController().signal, note: async () => undefined },
    ),
  }
}

const refused = (message: string | undefined, status: number) => () => relayAnswer({ error: message === undefined ? {} : { message } }, status)
const mismatch = 'MiniMax 视频渠道协议配置错误：当前渠道仍在使用旧 Hailuo 接口，请管理员改为 Sora/OpenAI Video 透传后重试；本次未创建任务'
const unaccepted = '这一段没有被接受，请换一下时长、比例或首尾帧再生成。'

describe('canvas video sender', () => {
  it.each([
    [402, {}, '这个模型暂时用不了'],
    [403, { message: '用户额度不足, 剩余额度: 0' }, '这个模型暂时用不了'],
    [403, { message: '订阅额度不足', code: 'insufficient_user_quota' }, '订阅额度暂不可用'],
    [403, { message: '用户额度不足', code: 'provider_error' }, '这个模型暂时用不了'],
    [400, { message: relayQuotaFailureMessages.balance }, '视频请求未被接受'],
    [429, { message: '上游渠道额度不足', code: 'insufficient_quota' }, '这个模型暂时用不了'],
  ] as const)('keeps video payment errors off the wallet path in both canvases for HTTP %s %j', async (status, error, reason) => {
    const { relay, send, classic } = world(() => relayAnswer({ error }, status))
    expect(await classic()).toContain(reason)
    relay.mockClear()
    expect(await send()).toMatchObject({ reply: { kind: 'failed' }, failure: { kind: 'other', message: expect.stringContaining(reason) } })
    expect(relay).toHaveBeenCalledOnce()
  })

  it.each([
    ['a channel that is set up wrong', refused('Invalid URL (POST /v1/video_generation)', 404), mismatch, '这个模型现在生成不了视频，请换一个模型，或联系客服。', 'other'],
    ['settings refused without a word', refused(undefined, 422), '视频参数或参考素材不合法，请检查生成模式和素材数量', unaccepted, 'other'],
    ['settings refused in code', refused('ref2va requires media', 422), '视频参数或参考素材不合法：ref2va requires media', unaccepted, 'other'],
    ['settings refused in plain words', refused('首帧画面太暗', 422), '视频参数或参考素材不合法：首帧画面太暗', '这一段没有被接受：首帧画面太暗', 'other'],
    ['pictures that are too large', refused(undefined, 413), '视频参考素材超过接口大小限制，请压缩或减少素材后重试', '首帧或尾帧的图片太大了，请换一张小一点的再生成。', 'other'],
    ['too many at once', refused(undefined, 429), '视频并发已满或资源正在冷却后重试', '现在生成视频的人太多，请稍后再试。', 'other'],
    ['too many at once, with a time', () => new Response('{"error":{}}', { status: 429, headers: { 'retry-after': '12' } }),
      '视频并发已满或资源正在冷却，请等待 12 秒后重试', '现在生成视频的人太多，请等 12 秒再试。', 'other'],
    ['a refusal with the number of the request', refused('描述太短 (request id: 20261228001122abcDEF)', 400), '描述太短 (request id: 20261228001122abcDEF)', '描述太短', 'other'],
    ['a refusal that carries a code', refused('上游渠道返回错误 upstream_error', 400), '上游渠道返回错误 upstream_error', '没有做出来，请稍后再试。', 'other'],
    ['a refusal in plain words', refused('描述太短', 400), '描述太短', '描述太短', 'other'],
    ['a model the account may not use', refused(undefined, 403), '当前账号暂无该视频模型权限，请切换其他模型', '当前账号暂无该视频模型权限，请切换其他模型', 'other'],
    ['a safety refusal', refused('内容未通过安全审核', 400), '内容未通过安全审核', '内容未通过安全审核', 'rejected'],
    ['a safety refusal that carries a code', refused('内容未通过安全审核 content_policy_violation', 400), '内容未通过安全审核 content_policy_violation', '请改一下描述或首尾帧再生成。', 'rejected'],
    ['a balance that is used up', () => relayAnswer({ error: { message: '用户额度不足, 剩余额度: 0', code: 'insufficient_user_quota' } }, 403), '当前账号余额不足，请充值后重试，无需重新登录或重新填写密钥', '当前账号余额不足，请充值后重试，无需重新登录或重新填写密钥', 'insufficient-balance'],
  ])('puts %s in words of its own, sorts it the same way and leaves the classic words alone', async (_label, answer, classic, canvas, kind) => {
    const { relay, send, classic: ask } = world(answer)
    expect(await ask()).toBe(classic)
    relay.mockClear()
    expect(await send()).toEqual({ reply: { kind: 'failed', reason: classic }, failure: { kind, message: canvas } })
    expect(relay).toHaveBeenCalledOnce()
  })

  it.each([
    ['the model has left the group', { models: ['claude-sonnet-5'] }, '当前分组「视频」不提供模型「minimax-h3-base」，请重新选择可用模型', '这个模型现在用不了，请换一个再试。'],
    ['the group is gone', new Error('当前账号不可使用分组「视频」'), '当前账号不可使用分组「视频」', '这个模型现在用不了，请换一个再试。'],
    ['someone else signed in', { userId: 8 }, '登录账号已变化，请重新运行视频生成', '登录账号变了，请重新生成。'],
    ['the account was switched meanwhile', new Error('账号已切换，已停止本次 AI 聊天初始化'), '账号已切换，已停止本次 AI 聊天初始化', '登录账号变了，请重新生成。'],
    ['the key was replaced meanwhile', new Error('AI聊天分组密钥在初始化期间发生变更，请重试'), 'AI聊天分组密钥在初始化期间发生变更，请重试', '密钥刚刚换过，请重新生成。'],
    ['the reason is only a code', new Error('分组密钥 invalid_request'), '分组密钥 invalid_request', '这次没有发出去。'],
    ['the network asks for a login first', new Error('通常是校园网或公共 Wi-Fi 要求先完成上网认证。'), '通常是校园网或公共 Wi-Fi 要求先完成上网认证。', '通常是校园网或公共 Wi-Fi 要求先完成上网认证。'],
  ])('still counts as never sent when %s', async (_label, change, classic, canvas) => {
    const { relay, send, classic: ask } = world(refused(undefined, 500), change)
    expect(await ask()).toBe(classic)
    const problem = await send().catch((error: unknown) => error)
    expect(problem).toBeInstanceOf(GenerationNotSubmitted)
    expect(problem).toHaveProperty('message', canvas)
    expect(relay).not.toHaveBeenCalled()
  })

  it.each([
    ['is not on this computer', async () => undefined],
    ['is an older one', async () => 'sk-unit-older'],
    ['cannot be read', async () => { throw new Error('EBUSY') }],
  ])('sends nothing when the key that collects the video later %s', async (_label, readKey) => {
    const { relay, send } = world(refused(undefined, 500), {}, [], readKey)
    const problem = await send().catch((error: unknown) => error)
    expect(problem).toBeInstanceOf(GenerationNotSubmitted)
    expect(problem).toHaveProperty('message', '取回视频要用的密钥没能存到这台电脑上，这次没有提交，也没有扣费。请看一下系统盘是不是满了，腾出地方再试。')
    expect(relay).not.toHaveBeenCalled()
  })

  it('names the frame when it is too large to go out at all', async () => {
    const large = Buffer.concat([await solidPng(8, 8), Buffer.alloc(21 * 1024 * 1024)])
    const { relay, send, classic } = world(refused(undefined, 500), {}, [large])
    expect(await classic()).toBe('MiniMax 单个参考图片超过接口大小限制')
    const problem = await send().catch((error: unknown) => error)
    expect(problem).toBeInstanceOf(GenerationNotSubmitted)
    expect(problem).toHaveProperty('message', '首帧或尾帧的图片太大了，请换一张小一点的再生成。')
    expect(relay).not.toHaveBeenCalled()
  })
})
