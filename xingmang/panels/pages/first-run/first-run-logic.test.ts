import { describe, expect, it } from 'vitest'
import type { FirstRunInstallState, FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import { advanceBird, aimBird, hiddenBird, jumpHeight, resolveBirdMood, resolveBirdOffset } from './bird-motion'
import { countBirds, describeInstall, describeSendFailure, describeStage, formatGigabytes, readInstallView } from './install-copy'
import { mergePendingAttachments, mergePendingText, readPendingMessage, readSendFailure } from './pending-send'
import type { InstallFailure, InstallView } from './types'

function installState(patch: Partial<FirstRunInstallState>): FirstRunInstallState {
  return {
    providerId: 'dsh', phase: 'installing-tool', failureKind: null, requiresElevationConfirmation: false, elevationPrompt: null,
    restartRequired: false, retryable: false, actionHint: 'none', customerMessage: '', updatedAt: '2026-12-26T00:00:00.000Z', ...patch,
  }
}

function pendingSend(patch: Partial<FirstRunPendingSendSnapshot>): FirstRunPendingSendSnapshot {
  return {
    pendingSendId: 'p1', phase: 'queued-for-install', dispatchedConversationId: null, dispatchedTurnId: null, canEdit: true, canWithdraw: true,
    canRetryInstall: false, canRetryDispatch: false, failureCode: null, failureMessage: null, actionHint: 'none', restoreToComposer: false, customerMessage: '',
    draft: { providerId: 'dsh', billingSourceKind: 'api', text: '生成周报', attachmentIds: ['a'], skillIds: [], folderId: null, modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null },
    ...patch,
  } as FirstRunPendingSendSnapshot
}

describe('reading the install state', () => {
  it.each([
    ['sign-in', '请先登录', '去登录'], ['topup', '余额不足', '去充值'],
  ] as const)('shows the %s action instead of another installation attempt', (actionHint, title, label) => {
    const state = installState({ phase: 'failed', failureKind: 'unknown', actionHint, customerMessage: '请先处理账号。' })
    const view = readInstallView(state, false)
    expect(describeInstall(view!, 'Codex', 'windows')).toMatchObject({ title, actions: [{ id: actionHint, label }] })
  })

  it('passes the host problem code only for a failed installation and never derives it from the message', () => {
    const problemCode = 'P01-ds-dl-cut'
    const failed = installState({ phase: 'failed', failureKind: 'network', customerMessage: '网络连接中断' })
    expect(readInstallView({ ...failed, problemCode }, false)).toEqual({ status: 'failed', failure: 'network', percent: null, problemCode })
    expect(readInstallView(failed, false)).not.toHaveProperty('problemCode')
    expect(readInstallView({ ...failed, phase: 'ready', problemCode }, false)).toEqual({ status: 'ready' })
  })

  it('keeps the pending cancellation visible on the home page', () => {
    const view = readInstallView(installState({ phase: 'installing-runtime', step: 'cancelling' }), false)
    expect(view).toEqual({ status: 'installing', stage: 'cancelling', percent: null })
    expect(describeStage('cancelling')).toBe('已取消，正在等待系统安装结束')
  })

  it('uses only a host timeout flag for the network timeout wording', () => {
    const failed = installState({ phase: 'failed', failureKind: 'network', retryable: true, networkTimeout: true })
    const view = readInstallView(failed, false)
    expect(view).toMatchObject({ status: 'failed', failure: 'network', networkTimeout: true })
    expect(describeInstall(view!, 'Codex', 'windows').title).toContain('连接超时')
    const older = installState({ phase: 'failed', failureKind: 'network', problemCode: 'P01-cx-dl-time', customerMessage: 'ETIMEDOUT 连接超时' })
    expect(describeInstall(readInstallView(older, false)!, 'Codex', 'windows').title).toBe('网络连接中断')
    expect(readInstallView({ ...failed, phase: 'ready' }, false)).toEqual({ status: 'ready' })
  })

  it('shows a percentage only when the main process really has one', () => {
    expect(readInstallView(installState({}), false)).toEqual({ status: 'installing', stage: 'download', percent: null })
    expect(readInstallView(installState({ progressPercent: Number.NaN }), false)).toMatchObject({ percent: null })
    expect(readInstallView(installState({ progressPercent: 36 }), false)).toEqual({ status: 'installing', stage: 'download', percent: 36 })
    expect(readInstallView(installState({ progressPercent: 180 }), false)).toMatchObject({ percent: 100 })
  })

  it('names the step the main process reports instead of guessing it from the number', () => {
    expect(readInstallView(installState({ step: 'download', progressPercent: 96 }), false)).toEqual({ status: 'installing', stage: 'download', percent: 96 })
    expect(readInstallView(installState({ step: 'install' }), false)).toEqual({ status: 'installing', stage: 'install', percent: null })
    expect(readInstallView(installState({ phase: 'checking', step: 'runtime' }), false)).toMatchObject({ stage: 'runtime' })
    expect(describeStage('download')).toBe('正在下载')
  })

  it('says an install was cut off by quitting, and offers to go on', () => {
    const view = readInstallView(installState({ phase: 'idle', interrupted: true }), true)
    expect(view).toEqual({ status: 'missing', interrupted: true })
    expect(describeInstall(view!, 'DeepSeek', 'windows')).toMatchObject({ title: 'DeepSeek 上次没装完', actions: [{ id: 'install', label: '继续安装' }] })
  })

  it('says nothing while idle, unless the tool the customer chose was uninstalled', () => {
    expect(readInstallView(installState({ phase: 'idle' }), false)).toBeUndefined()
    expect(readInstallView(installState({ phase: 'idle' }), true)).toEqual({ status: 'missing' })
  })

  it('tells apart asking for permission and waiting for the system window', () => {
    expect(readInstallView(installState({ phase: 'waiting-elevation', requiresElevationConfirmation: true }), false)).toEqual({ status: 'needs-authorization' })
    expect(readInstallView(installState({ phase: 'waiting-elevation' }), false)).toEqual({ status: 'authorizing' })
  })

  it('rounds the needed space up and the free space down', () => {
    const gigabyte = 1024 ** 3
    expect(formatGigabytes(1.01 * gigabyte, 'up')).toBe('1.1 GB')
    expect(formatGigabytes(0.49 * gigabyte, 'down')).toBe('0.4 GB')
    const view = readInstallView(installState({ phase: 'failed', failureKind: 'disk-space', diskSpace: { requiredBytes: 1.2 * gigabyte, availableBytes: 0.44 * gigabyte, volumeLabel: 'C 盘' } }), false)
    expect(view).toMatchObject({ failure: 'disk', disk: { volume: 'C 盘', required: '1.2 GB', available: '0.4 GB' } })
  })
})

describe('install wording', () => {
  const failures: InstallFailure[] = [
    'network', 'blocked', 'disk', 'authorization', 'administrator', 'damaged', 'unknown',
    'file-busy', 'file-access', 'permission-check', 'permission-timeout', 'runtime-timeout',
  ]
  const views: InstallView[] = [
    { status: 'missing' }, { status: 'queued' }, { status: 'installing', stage: 'runtime', percent: null }, { status: 'needs-authorization' },
    { status: 'authorizing' }, { status: 'restart' }, { status: 'ready' }, ...failures.map((failure) => ({ status: 'failed', failure, percent: null }) as const),
  ]

  it('never names Windows on other systems', () => {
    for (const view of views) {
      expect(JSON.stringify(describeInstall(view, 'DeepSeek', 'macos'))).not.toContain('Windows')
      expect(JSON.stringify(describeInstall(view, 'DeepSeek', 'linux'))).not.toContain('Windows')
    }
    expect(describeInstall({ status: 'authorizing' }, 'DeepSeek', 'windows').title).toBe('等待 Windows 授权')
  })

  it('says why permission is needed and what happens without it', () => {
    const { title, detail } = describeInstall({ status: 'needs-authorization' }, 'DeepSeek', 'windows')
    expect(title).toBe('安装 DeepSeek 需要 Windows 授权')
    expect(detail).toBe('要先装好运行环境。不安装时，仍可使用其他已安装的 AI。')
    expect(describeInstall({ status: 'needs-authorization' }, 'DeepSeek', 'macos').title).toBe('安装 DeepSeek 需要系统授权')
  })

  it('offers a retry instead of an install while a tool is only out of reach', () => {
    const view = readInstallView(installState({ phase: 'idle', retryable: true, actionHint: 'retry' }), false)
    expect(describeInstall(view!, 'DeepSeek', 'windows')).toMatchObject({ title: 'DeepSeek 暂时无法连接', actions: [{ id: 'install', label: '重试' }] })
  })

  it.each([
    ['unknown', '安装未完成，请重试。', '安装未完成', '请重试。'],
    [null, '', '安装未完成', '请重试。'],
    ['integrity-or-trust', '', '安装文件不完整', '已清理，请重试。'],
  ] as const)('retries a shared %s failure on the home page without navigating away', (failureKind, customerMessage, title, detail) => {
    const view = readInstallView(installState({ phase: 'failed', failureKind, customerMessage, retryPage: 'agents', retryable: true }), true)
    expect(describeInstall(view!, 'DeepSeek', 'windows')).toMatchObject({ title, detail, actions: [{ id: 'install', label: '重试' }] })
    expect(view).not.toHaveProperty('onAgentsPage')
  })

  it('still directs a shared network failure to the tool card', () => {
    const view = readInstallView(installState({ phase: 'failed', failureKind: 'network', retryPage: 'agents', retryable: true }), true)
    expect(view).toMatchObject({ status: 'failed', onAgentsPage: true })
    expect(describeInstall(view!, 'Codex', 'windows').actions).toEqual([{ id: 'install', label: '去安装' }])
  })

  it('names what is still missing instead of blaming the service', () => {
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', failureCode: 'MODEL_UNAVAILABLE' }), [])?.failure).toBe('model')
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', failureCode: 'PERMISSION_MODE_REQUIRED' }), [])?.failure).toBe('permission')
    for (const failureCode of ['SKILL_UNAVAILABLE', 'SKILL_UNSUPPORTED']) expect(readSendFailure({ phase: 'dispatch-failed', failureCode, actionHint: 'none' })).toBe('skill')
    expect(describeSendFailure('skill')).toEqual({ title: '没有找到所选的技能', detail: '消息没有发送，请撤回后重新选择技能。' })
  })

  it('sends an account without administrator rights to one that has them', () => {
    const view = readInstallView(installState({ phase: 'failed', failureKind: 'elevation-declined', retryable: false }), false)
    expect(view).toMatchObject({ failure: 'administrator' })
    const copy = describeInstall(view!, 'DeepSeek', 'windows')
    expect(copy.detail).toContain('管理员账号登录 Windows 安装一次')
    expect(copy.actions).toEqual([{ id: 'install', label: '重试' }])
  })

  it('shows the next step the main process knows when the reason has no kind of its own', () => {
    const view = readInstallView(installState({ phase: 'failed', failureKind: 'unknown', retryable: true, customerMessage: '请重启电脑后重试。' }), false)
    expect(describeInstall(view!, 'DeepSeek', 'windows')).toMatchObject({ title: '安装未完成', detail: '请重启电脑后重试。' })
  })

  it('gives every failure a way to go on', () => {
    for (const failure of failures) expect(describeInstall({ status: 'failed', failure, percent: null }, 'DeepSeek', 'windows').actions[0]?.id).toBe('install')
  })

  it('names the disk only when it is known', () => {
    expect(describeInstall({ status: 'failed', failure: 'disk', percent: null, disk: { volume: 'C 盘', required: '1.2 GB', available: '0.4 GB' } }, 'DeepSeek', 'windows')).toMatchObject({ title: 'C 盘空间不足', detail: '需要 1.2 GB，剩余 0.4 GB。' })
    expect(describeInstall({ status: 'failed', failure: 'disk', percent: null }, 'DeepSeek', 'windows').title).toBe('磁盘空间不足')
    expect(describeInstall({ status: 'failed', failure: 'disk', percent: null, disk: { volume: 'Data', required: '1.2 GB', available: '0.4 GB' } }, 'DeepSeek', 'macos').title).toBe('Data 空间不足')
  })
})

describe('birds', () => {
  it('brings out one more bird at every step, whatever the number of that step, and all of them when ready', () => {
    for (const percent of [null, 0, 100]) {
      expect((['runtime', 'download', 'install', 'configure'] as const).map((stage) => countBirds({ status: 'installing', stage, percent }))).toEqual([1, 2, 3, 4])
    }
    expect(countBirds({ status: 'ready' })).toBe(4)
    expect(countBirds({ status: 'missing' })).toBe(0)
  })

  it('ducks when something failed and jumps only when it is done', () => {
    expect(resolveBirdOffset(true, resolveBirdMood({ status: 'failed', failure: 'network', percent: 38 }))).toBe(16)
    expect(jumpHeight('calm', 0.3, 0)).toBe(0)
    expect(jumpHeight('cheer', 0.3, 0)).toBeGreaterThan(0)
    expect(jumpHeight('cheer', 2, 0)).toBe(0)
  })

  it('goes straight to its place when motion is reduced', () => {
    const aim = { ...aimBird({ x: 0, y: 0 }, { x: 300, y: 0 }, 'calm'), offset: 0 }
    expect(advanceBird(hiddenBird(), aim, true, true)).toEqual(aim)
    expect(advanceBird(hiddenBird(), aim, true, false).offset).toBeCloseTo(79.2)
  })
})

describe('the one waiting message', () => {
  it('adds a follow-up to the same message instead of making a second one', () => {
    expect(mergePendingText('生成周报 ', ' 销售额按商品分类 ')).toBe('生成周报\n销售额按商品分类')
    expect(mergePendingText('生成周报', '   ')).toBe('生成周报')
    expect(mergePendingAttachments(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c'])
  })

  it('stops showing once it was sent, withdrawn, or belongs to another account', () => {
    for (const phase of ['none', 'dispatched', 'withdrawn', 'discarded-on-account-change'] as const) expect(readPendingMessage(pendingSend({ phase }), [])).toBeUndefined()
  })

  it('says which skills go with it', () => {
    const { draft } = pendingSend({})
    expect(readPendingMessage(pendingSend({ draft: { ...draft!, skillIds: ['周报整理', 'PDF 处理'] } }), [])).toMatchObject({ text: '生成周报', skillNames: ['周报整理', 'PDF 处理'] })
  })

  it('asks for a recharge only when the site said the balance ran out', () => {
    const files = [{ id: 'a', name: '订单.xlsx' }, { id: 'b', name: '别的.xlsx' }]
    expect(readPendingMessage(pendingSend({}), files)).toEqual({ text: '生成周报', attachments: [files[0]] })
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', actionHint: 'topup' }), files)?.failure).toBe('balance')
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', failureCode: 'NETWORK_ERROR' }), files)?.failure).toBe('network')
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', failureCode: 'SOMETHING_NEW' }), files)?.failure).toBe('service')
    expect(readPendingMessage(pendingSend({ phase: 'dispatch-failed', failureCode: 'DISPATCH_UNCONFIRMED' }), files)?.failure).toBe('unconfirmed')
  })
})
