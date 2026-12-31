import { describe, expect, it } from 'vitest'
import type { ChatErrorCode } from '../../../core/chat-contract'
import { describeRecharged, describeStop } from './stop-notice'

function buttons(code: ChatErrorCode, hasProgress: boolean): ReadonlyArray<string> {
  return describeStop({ code, hasProgress, providerName: 'Codex' }).actions.map(({ id }) => id)
}

describe('why an answer stopped', () => {
  it('offers network settings for an authenticated portal notice without losing the retry charge warning', () => {
    const customerMessage = '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。'
    const cause = { code: 'NETWORK_ERROR', providerName: 'Codex', customerMessage, canOpenNetworkSettings: true, hasProgress: false } as const
    const sent = describeStop({ ...cause, requestSent: true })
    expect(sent.title).toBe('当前网络需要先登录认证，或请求被网络拦截')
    expect(sent.detail).toContain('重试可能再次扣费')
    expect(sent.actions.map(action => action.label)).toEqual(['网络设置', '重试'])
    const started = describeStop({ ...cause, hasProgress: true })
    expect(started.detail).toContain('已保留')
    expect(started.actions.map(action => action.label)).toEqual(['网络设置', '继续'])
    const unsent = describeStop({ ...cause, unsent: true, canOpenNetworkSettings: false })
    expect(unsent.detail).toContain('消息未发送')
    expect(unsent.detail).toContain('网络设置')
    expect(unsent.actions.map(action => action.label)).toEqual(['重试'])
    const unknown = describeStop({ ...cause, customerMessage: customerMessage + 'private' })
    expect(unknown.title).toBe('网络连接已断开')
    expect(JSON.stringify(unknown)).not.toMatch(/private|网络设置/)
  })

  it('asks to check a missing turn before continuing without claiming to have recovered it', () => {
    const stopped = { providerName: 'Codex', hasProgress: true, requestSent: true, historyMissing: true }
    for (const reason of ['network-disconnected', 'app-restarted', 'tool-exited'] as const) {
      const notice = describeStop({ ...stopped, reason })
      expect(notice.detail).toContain('未读到本轮记录')
      expect(notice.detail).toContain('继续前请先核对')
      expect(notice.detail).not.toContain('已保留')
      expect(notice.actions.map(action => action.id)).toEqual(['continue'])
    }
    expect(describeStop({ ...stopped, historyMissing: false, reason: 'network-disconnected' }).detail).toContain('已保留')
  })

  it('keeps the reason on a temporary model failure even when there is progress', () => {
    const notice = describeStop({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', providerName: 'Codex', hasProgress: true })
    expect(notice.title).toBe('回答已中断')
    expect(notice.detail).toContain('模型暂时用不了')
    expect(notice.detail).toContain('进度')
    expect(notice.actions.map(action => action.id)).toEqual(['continue'])
  })

  it('explains an unavailable group without disclosing its name or asking for setup', () => {
    const customerMessage = '当前账号不能使用这个分组，请换一个分组或模型后重试。'
    const cause = { providerName: 'Codex', customerMessage, hasProgress: false, inConversation: true } as const
    for (const code of ['MODEL_UNAVAILABLE', 'TOOL_NOT_CONFIGURED'] as const) {
      const notice = describeStop({ ...cause, code })
      expect(notice.title).toContain('分组')
      expect(notice.actions.map(action => action.id)).toEqual(['change-model', 'retry'])
      const empty = describeStop({ ...cause, code, canChangeModel: false })
      expect(empty.title).toContain('分组')
      expect(empty.detail).toMatch(/其他 AI|客服/)
      expect(empty.actions).toEqual([])
      expect(JSON.stringify(describeStop({ ...cause, code, customerMessage: customerMessage + 'private' }))).not.toContain('private')
    }
  })

  it.each(['当前账号没有可供这个工具使用的模型。', '当前账号与这个工具没有共同可用的模型。'])('shows %s without a configure or select action', customerMessage => {
    for (const code of ['MODEL_UNAVAILABLE', 'TOOL_NOT_CONFIGURED'] as const) {
      const notice = describeStop({ code, providerName: 'Claude Code', customerMessage, hasProgress: false, inConversation: true })
      expect(notice.title).toContain('可用模型')
      expect(notice.detail).toMatch(/其他 AI|客服/)
      expect(notice.actions).toEqual([])
    }
  })

  it('requires a compact handler before offering to compact and continue', () => {
    const cause = { hasProgress: false, providerName: 'DeepSeek', reason: 'context-full' } as const
    const notice = describeStop(cause)
    expect(JSON.stringify(notice)).not.toContain('压缩')
    expect(notice.actions.map(action => action.id)).toEqual(['new-conversation'])
    expect(describeStop({ ...cause, canCompact: true }).actions.map(action => action.id)).toEqual(['compact', 'new-conversation'])
  })

  it('only sends customers to reinstall for the known local repair instruction', () => {
    const cause = { code: 'PROVIDER_UNAVAILABLE', providerName: 'Codex', hasProgress: true } as const
    const customerMessage = '请在星芒里重新安装 Codex。'
    const notice = describeStop({ ...cause, customerMessage })
    expect(notice.title).toContain('重新安装')
    expect(notice.actions.map(action => action.id)).toEqual(['install'])
    const unknown = describeStop({ ...cause, customerMessage: customerMessage + 'private' })
    expect(JSON.stringify(unknown)).not.toMatch(/重新安装|private/)
    expect(unknown.actions.map(action => action.id)).toEqual(['continue'])
  })

  it('describes a guard rejection without echoing the request or telling customers to repeat it', () => {
    const notice = describeStop({ code: 'BACKEND_GUARD_BLOCKED', providerName: 'Codex', hasProgress: false, customerMessage: 'private' })
    expect(notice.title).toMatch(/拦截|拦下/)
    expect(notice.detail).toBeTruthy()
    expect(JSON.stringify(notice)).not.toContain('private')
    expect(notice.actions).toEqual([])
  })

  it.each(['NETWORK_ERROR', 'SEND_UNCONFIRMED'] as const)('never passes arbitrary %s details through to the notice', code => {
    const notice = describeStop({ code, providerName: 'Codex', unsent: true, hasProgress: false, customerMessage: 'private' })
    expect(JSON.stringify(notice)).not.toContain('private')
  })

  it('distinguishes reselecting an existing folder from a missing one without bypassing a move in progress', () => {
    const customerMessage = '请重新选择这段对话的工作文件夹，再继续。'
    const cause = { code: 'PROJECT_FOLDER_NOT_FOUND', unsent: true, providerName: 'Codex', hasProgress: false, customerMessage } as const
    expect(describeStop({ ...cause, canChooseFolder: true })).toMatchObject({ detail: customerMessage, actions: [{ id: 'choose-folder' }] })
    expect(describeStop({ ...cause, canChooseFolder: false })).toMatchObject({ actions: [] })
    expect(describeStop({ ...cause, canChooseFolder: true, movingFolder: true })).toMatchObject({ tone: 'busy', actions: [] })
    expect(describeStop({ ...cause, canChooseFolder: true, hasReplacement: true })).toMatchObject({ actions: [{ id: 'fork' }] })
  })

  it('passes on a refusal without retrying a non-retryable provider or displaying raw tool errors', () => {
    const cause = { code: 'PROVIDER_UNAVAILABLE', unsent: true, hasProgress: false, providerName: 'Codex', retryable: false } as const
    expect(describeStop({ ...cause, customerMessage: '当前对话服务暂不可用，请稍后再试。' }).actions).toEqual([])
    const install = describeStop({ ...cause, actionHint: 'install-tool', customerMessage: 'private details' })
    expect(install.actions.map(action => action.id)).toEqual(['install'])
    expect(JSON.stringify(install)).not.toMatch(/private|重试|无响应/)
    expect(describeStop({ ...cause, retryable: true }).actions.map(action => action.id)).toEqual(['retry'])
  })

  it('offers the key list for a disabled chat key without offering an automatic replacement', () => {
    const customerMessage = '对话用的 API Key 被你停用了'
    const cause = { code: 'TOOL_NOT_CONFIGURED', providerName: 'Codex', hasProgress: false, unsent: true } as const
    const notice = describeStop({ ...cause, customerMessage })
    expect(notice.title).toBe(customerMessage)
    expect(notice.actions).toEqual([
      { id: 'enable-key', label: '去启用', primary: true },
      { id: 'retry', label: '重试', primary: false },
    ])
    expect(describeStop({ ...cause, customerMessage: customerMessage + ' private' }).actions.map(action => action.id)).toEqual(['configure'])
  })

  it('offers a manual retry after switching models and never restarts completed work', () => {
    const card = { code: 'MODEL_UNAVAILABLE', providerName: 'Codex', inConversation: true, requestSent: true } as const
    const stopped = describeStop({ ...card, hasProgress: false })
    expect(stopped.actions.map(action => action.id)).toEqual(['change-model', 'retry'])
    expect(stopped.detail).toContain('重试可能再次扣费')
    expect(describeStop({ ...card, hasProgress: true }).actions.map(action => action.id)).toEqual(['change-model', 'continue'])
    expect(buttons('MODEL_UNAVAILABLE', false)).toEqual(['change-model'])
  })

  it('distinguishes an invalid chat key from other missing configuration', () => {
    const cause = { providerName: 'Codex', code: 'TOOL_NOT_CONFIGURED', requestSent: true, hasProgress: false } as const
    const customerMessage = '当前账号的密钥已失效，重新发送后将自动更换新密钥'
    const notice = describeStop({ ...cause, customerMessage })
    expect(notice.title).toContain('密钥已失效')
    expect(notice.detail).toContain('重新核对')
    expect(notice.detail).not.toContain('自动更换')
    expect(describeStop({ ...cause, customerMessage: '当前账号的密钥已失效，重新发送时会重新核对密钥' })).toEqual(notice)
    expect(notice.detail).toContain('重试可能再次扣费')
    expect(notice.actions.map(action => action.id)).toEqual(['retry'])
    expect(describeStop({ ...cause, customerMessage, hasProgress: true }).actions.map(action => action.id)).toEqual(['continue'])
    const other = describeStop({ ...cause, customerMessage: customerMessage + ' private' })
    expect(other.title).toBe('Codex 未完成配置')
    expect(other.actions.map(action => action.id)).toEqual(['configure'])
    expect(JSON.stringify(other)).not.toContain('private')
  })

  it.each(['5小时', '每日', '每周', '每月'])('shows when a %s key cap recovers instead of raising the total', period => {
    const customerMessage = '对话密钥（尾号 X7a9）的' + period + '限额已用完，下一周期开始时自动恢复。'
    const notice = describeStop({ code: 'CHAT_ALLOWANCE_LIMIT', hasProgress: false, requestSent: true, providerName: 'Codex', customerMessage })
    expect(notice.title).toContain('尾号 X7a9')
    expect(notice.title).toContain(period)
    expect(notice.detail).toContain('恢复')
    expect(notice.detail).toContain('重试可能再次扣费')
    expect(JSON.stringify(notice)).not.toMatch(/改额度|调高|充值/)
  })

  it('does not describe a small remaining allowance or a missing subscription as exhausted', () => {
    const cause = { providerName: 'Claude', hasProgress: false }
    const remaining = describeStop({ ...cause, code: 'CHAT_ALLOWANCE_LIMIT', customerMessage: '对话密钥的剩余额度不足以支付本次请求。' })
    expect(remaining.title).toContain('剩余额度不足')
    expect(remaining.title).not.toContain('已用完')
    const missing = describeStop({ ...cause, code: 'SUBSCRIPTION_LIMIT', customerMessage: '没有生效的订阅，请检查订阅或调整扣费顺序。' })
    expect(missing.title).toContain('没有生效的订阅')
    expect(missing.detail).toContain('调整扣费顺序')
    const daily = describeStop({ ...cause, code: 'SUBSCRIPTION_LIMIT', customerMessage: '订阅的每日限额已用完，下一周期开始时自动恢复。' })
    expect(daily.detail).toContain('下一周期开始时自动恢复，也可以调整扣费顺序')
    const unknown = describeStop({ ...cause, code: 'SUBSCRIPTION_LIMIT', customerMessage: 'private details' })
    expect(JSON.stringify(unknown)).not.toMatch(/已用完|private/)
    expect(unknown.detail).toContain('订阅')
    expect(unknown.detail).toContain('调整扣费顺序')
  })

  it('offers a top-up only for wallet failures and never replays completed work', () => {
    const cause = { providerName: 'Codex', hasProgress: false, requestSent: true }
    expect(buttons('INSUFFICIENT_BALANCE', false)).toEqual(['recharge'])
    const key = describeStop({ ...cause, code: 'CHAT_ALLOWANCE_LIMIT' })
    expect(key.title).toContain('对话密钥')
    expect(key.detail).toContain('改额度')
    const named = describeStop({ ...cause, code: 'CHAT_ALLOWANCE_LIMIT', customerMessage: '对话密钥（尾号 X7a9）的额度上限已用完，请调高上限。' })
    expect(named.title).toContain('尾号 X7a9')
    const untrusted = describeStop({ ...cause, code: 'CHAT_ALLOWANCE_LIMIT', customerMessage: 'private account details' })
    expect(JSON.stringify(untrusted)).not.toContain('private')
    const subscription = describeStop({ ...cause, code: 'SUBSCRIPTION_LIMIT' })
    expect(subscription.title).toContain('订阅额度')
    const model = describeStop({ ...cause, code: 'MODEL_TEMPORARILY_UNAVAILABLE' })
    expect(model.title).toBe('这个模型暂时用不了，换一个模型试试')
    expect(model.actions.map(action => action.label)).toEqual(['更换模型', '重试'])
    expect(model.detail).toContain('重试可能再次扣费')
    for (const code of ['CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const) {
      expect(JSON.stringify(describeStop({ ...cause, code }))).not.toMatch(/余额不足|充值|recharge/)
      expect(buttons(code, true)).not.toContain('retry')
    }
  })

  const occupied = { code: 'CONVERSATION_IN_USE', providerName: 'Codex', hasProgress: false, unsent: true } as const

  it('offers to start over only when nothing was done yet', () => {
    for (const code of ['PROVIDER_RESPONSE_FAILED', 'PROVIDER_UNAVAILABLE', 'NETWORK_ERROR', 'APP_RESTARTED', 'TOOL_EXITED', 'UNSUPPORTED'] as const) {
      expect(buttons(code, false), code).toEqual(['retry'])
      expect(buttons(code, true), code).toEqual(['continue'])
    }
    expect(describeRecharged('$1.00', true).actions[0]?.id).toBe('continue')
  })

  it('only offers to continue when a recovered quota failure already has work to keep', () => {
    for (const cause of [
      { code: 'MODEL_TEMPORARILY_UNAVAILABLE' }, { code: 'INSUFFICIENT_BALANCE' }, { reason: 'insufficient-balance' },
    ] as const) {
      const notice = describeStop({ ...cause, hasProgress: true, requestSent: true, providerName: 'Codex' })
      expect(notice.actions.map(action => action.label)).toEqual(['继续'])
      expect(JSON.stringify(notice)).not.toMatch(/余额不足|充值|重试|换一个模型/)
    }
  })

  it('never offers to resend when it is unknown whether the message arrived', () => {
    expect(buttons('SEND_UNCONFIRMED', false)).toEqual([])
    expect(buttons('SEND_UNCONFIRMED', true)).toEqual([])
  })

  it('only offers to fork an unsent message in a standalone Codex conversation', () => {
    expect(describeStop({ ...occupied, canFork: true })).toMatchObject({
      title: '这段对话正在 Codex 里打开着',
      detail: '完全退出 Codex 后可以重试，也可以接着这些内容新开一条',
      actions: [
        { id: 'fork', label: '新开一条接着聊', primary: true },
        { id: 'retry', label: '重试', primary: false },
      ],
    })
  })

  it('offers only retry for an unsent message when Codex occupies a coding cell', () => {
    expect(describeStop({ ...occupied, canFork: false })).toMatchObject({
      title: '这段对话正在 Codex 里打开着',
      detail: '完全退出 Codex 后可以重试',
      actions: [{ id: 'retry', label: '重试', primary: true }],
    })
  })

  it('shows no actions for an occupied conversation when busy or after delivery or progress', () => {
    expect(describeStop(occupied).actions).toEqual([])
    for (const canFork of [false, true]) {
      for (const change of [{ unsent: false }, { requestSent: true }, { hasProgress: true }]) {
        expect(describeStop({ ...occupied, canFork, ...change })).toMatchObject({ title: '这段对话正在 Codex 里打开着', actions: [] })
      }
    }
    expect(buttons('CONVERSATION_IN_USE', false)).toEqual([])
  })

  it('offers another folder when the project folder is gone, and only a retry where none can be chosen', () => {
    const gone = { code: 'PROJECT_FOLDER_NOT_FOUND', hasProgress: false, unsent: true, providerName: 'Codex' } as const
    expect(describeStop({ ...gone, canChooseFolder: true })).toMatchObject({ title: '找不到工作文件夹', actions: [{ id: 'choose-folder', label: '重新选择文件夹', primary: true }, { id: 'retry' }] })
    expect(describeStop({ ...gone, unsent: true, canChooseFolder: true, hasReplacement: true })).toMatchObject({
      title: '项目已换到新文件夹', actions: [{ id: 'fork', label: '在新文件夹里接着聊', primary: true }],
    })
    expect(describeStop({ ...gone, canChooseFolder: true, checkingFolder: true })).toMatchObject({ tone: 'busy', title: '正在核对工作文件夹', actions: [] })
    expect(describeStop(gone)).toMatchObject({ title: '找不到工作文件夹', actions: [{ id: 'retry', primary: true }] })
    // 正在换的时候没有别的可点，不能同时又重试。
    expect(describeStop({ ...gone, canChooseFolder: true, movingFolder: true })).toMatchObject({ tone: 'busy', title: '正在换到新文件夹', actions: [] })
    // 没选过文件夹的，不说“项目”，也不说“重新”。
    expect(describeStop({ ...gone, canChooseFolder: true, inDefaultWorkspace: true })).toMatchObject({ title: '找不到默认工作文件夹', actions: [{ id: 'choose-folder', label: '选择文件夹', primary: true }, { id: 'retry', primary: false }] })
    expect(describeStop({ ...gone, inDefaultWorkspace: true })).toMatchObject({ title: '找不到默认工作文件夹', actions: [{ id: 'retry', primary: true }] })
  })

  it('only offers a new conversation once this one no longer fits', () => {
    for (const hasProgress of [true, false]) expect(buttons('ATTACHMENT_LIMIT_EXCEEDED', hasProgress)).toEqual(['new-conversation'])
  })

  it('goes by the stop reason when there is no error code', () => {
    expect(describeStop({ reason: 'insufficient-balance', hasProgress: false, providerName: 'Codex' }).title).toBe('余额不足')
    expect(describeStop({ reason: 'tool-exited', hasProgress: true, providerName: 'Codex' }).detail).toBe('Codex 已退出，未完成的部分需要手动继续')
  })

  it('never shows an error code to the customer', () => {
    const codes: ReadonlyArray<ChatErrorCode> = ['INVALID_INPUT', 'TURN_MISMATCH', 'MODEL_UNAVAILABLE', 'CONTEXT_FULL', 'ATTACHMENT_LIMIT_EXCEEDED', 'UNAUTHENTICATED']
    for (const code of codes) {
      const { title, detail = '' } = describeStop({ code, hasProgress: false, providerName: 'Codex' })
      expect(`${title}${detail}`).not.toMatch(/[A-Z]{3,}|_/)
    }
  })

  it('repeats what the app said about a message that never left, and only then', () => {
    const cause = { code: 'NETWORK_ERROR', providerName: 'Codex', hasProgress: false, customerMessage: '网络断了，没有发出去。连上网后再试。' } as const
    expect(describeStop({ ...cause, unsent: true })).toMatchObject({ title: '网络连接已断开', detail: cause.customerMessage })
    expect(describeStop(cause).detail).toBeUndefined()
  })

  it('warns about a second charge only where trying again is offered', () => {
    const cause = { code: 'NETWORK_ERROR', providerName: 'Codex', requestSent: true } as const
    expect(describeStop({ ...cause, hasProgress: false }).detail).toBe('重试可能再次扣费')
    expect(describeStop({ ...cause, hasProgress: true }).detail).not.toContain('扣费')
    expect(describeStop({ ...cause, requestSent: undefined, hasProgress: false }).detail).toBeUndefined()
  })
})
