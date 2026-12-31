import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { InstallBar, SwitchedProviderBar } from './InstallBar'
import { InstallMark } from './InstallMark'
import { InstallOthersStrip } from './InstallOthersStrip'
import { PendingConversation, type PendingConversationProps } from './PendingConversation'
import { readSendFailure } from './pending-send'
import type { InstallActions, InstallTarget } from './types'
import { describeKept, placeNotice } from '../upgrade/UpgradeNotice'

const target: InstallTarget = { id: 'dsh', name: 'DeepSeek', logo: 'deepseek' }
function nothing() {}
const actions: InstallActions = { onInstall: nothing, onRestart: nothing }

function renderConversation(patch: Partial<PendingConversationProps>): string {
  return renderToStaticMarkup(
    <PendingConversation
      platform="windows"
      target={target}
      install={{ status: 'installing', stage: 'install', percent: 80 }}
      installActions={actions}
      message={{ text: '生成周报', attachments: [{ id: 'a', name: '订单.xlsx' }] }}
      editing={false}
      sending={false}
      onSend={nothing}
      onRecheck={nothing}
      onEdit={nothing}
      onSaveEdit={nothing}
      onCancelEdit={nothing}
      onWithdraw={nothing}
      {...patch}
    />,
  )
}

describe('install bar', () => {
  it.each([
    ['proxy-auth', 'network', '代理需要认证'],
    ['network-login', 'network', '上网认证'],
    ['content-mismatch', 'damaged', '下载内容不符'],
  ] as const)('offers network checks and local steps for %s on the home bar and waiting card', (downloadIssue, failure, title) => {
    const view = { status: 'failed', failure, downloadIssue, percent: null } as const
    const installActions = { ...actions, onCheckNetwork: nothing }
    const bar = renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={installActions} />)
    for (const html of [bar, renderConversation({ install: view, installActions })]) {
      expect(html).toContain(title)
      expect(html).toContain('>检测网络</button>')
      expect(html).toContain('>查看步骤</button>')
      expect(html).not.toMatch(/网络连接中断|安装文件不完整|已清理/)
    }
  })

  it('explains the free space needed before a DeepSeek install on the home bar and pending card', () => {
    for (const [view, title, label] of [
      [{ status: 'missing' }, '本机尚未安装 DeepSeek', '安装'],
      [{ status: 'missing', interrupted: true }, 'DeepSeek 上次没装完', '继续安装'],
      [{ status: 'needs-authorization' }, '安装 DeepSeek 需要 Windows 授权', '继续安装'],
    ] as const) {
      const bar = renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={actions} />)
      for (const html of [bar, renderConversation({ install: view })]) {
        expect(html).toContain('至少 1 GB 可用空间')
        expect(html).toContain(title)
        expect(html).toContain(`>${label}</button>`)
        if (view.status === 'needs-authorization') expect(html).toContain('要先装好运行环境。不安装时，仍可使用其他已安装的 AI')
      }
    }
  })

  it('uses the target id for free space and removes the hint after installation starts', () => {
    const missing = { status: 'missing' } as const
    const other = { ...target, id: 'codex' }
    expect(renderConversation({ target: other, install: missing })).not.toContain('1 GB')
    expect(renderToStaticMarkup(<InstallBar target={other} view={missing} platform="windows" actions={actions} />)).not.toContain('1 GB')
    expect(renderConversation({ target: { ...target, name: 'DeepSeek Harness' }, install: missing })).toContain('至少 1 GB 可用空间')
    expect(renderConversation({})).not.toContain('1 GB')
    expect(renderConversation({ install: { status: 'ready' } })).not.toContain('1 GB')
  })

  it('shows the problem code with the original explanation and actions on both installation surfaces', () => {
    const view = { status: 'failed', failure: 'network', percent: null, problemCode: 'P01-ds-dl-cut' } as const
    const installActions = { ...actions, onCheckNetwork: nothing }
    const bar = renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={installActions} />)
    const card = renderConversation({ install: view, installActions })
    for (const html of [bar, card]) {
      for (const text of ['网络连接中断', '恢复连接后可继续安装', '重试', '检测网络', view.problemCode, 'aria-label="复制问题编号"']) {
        expect(html).toContain(text)
      }
    }
    expect(renderConversation({ install: view, message: { text: '周报', attachments: [], failure: 'network' } })).not.toContain(view.problemCode)
  })

  it('shows connection timeouts with retry and network checks on the home bar and waiting card', () => {
    const view = { status: 'failed', failure: 'network', networkTimeout: true, percent: null, problemCode: 'P01-cx-dl-time' } as const
    const installActions = { ...actions, onCheckNetwork: nothing }
    const codex = { id: 'codex', name: 'Codex', logo: 'openai' } as const
    const bar = renderToStaticMarkup(<InstallBar target={codex} view={view} platform="windows" actions={installActions} />)
    const card = renderConversation({ target: codex, install: view, installActions })
    for (const html of [bar, card]) {
      for (const text of ['连接超时', '重试', '检测网络', view.problemCode, 'aria-label="复制问题编号"']) expect(html).toContain(text)
      expect(html).not.toMatch(/网络连接中断|安装文件不完整|已清理/)
    }
  })

  it('keeps the copy action hidden when an older host returns only the failure reason', () => {
    const view = { status: 'failed', failure: 'network', percent: null } as const
    const bar = renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={actions} />)
    for (const html of [bar, renderConversation({ install: view })]) expect(html).not.toContain('复制问题编号')
  })

  it('writes no number when the size is unknown', () => {
    const html = renderToStaticMarkup(<InstallBar target={target} view={{ status: 'installing', stage: 'download', percent: null }} platform="windows" actions={actions} />)
    expect(html).toContain('正在安装 DeepSeek')
    expect(html).toContain('indeterminate')
    expect(html).not.toContain('aria-valuenow')
    expect(html).not.toContain('first-run-percent')
    expect(html).toContain('role="status">正在下载<')
  })

  it('leaves out buttons whose page is not open yet', () => {
    const view = { status: 'failed', failure: 'network', percent: 38 } as const
    expect(renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={actions} />)).not.toContain('检测网络')
    expect(renderToStaticMarkup(<InstallBar target={target} view={view} platform="windows" actions={{ ...actions, onCheckNetwork: nothing }} />)).toContain('检测网络')
  })

  it('says which tool is used instead', () => {
    expect(renderToStaticMarkup(<SwitchedProviderBar from={target} toName="Codex" />)).toContain('DeepSeek 暂未开通，已切换为 Codex')
  })
})

describe('waiting conversation', () => {
  it.each([
    ['CHAT_ALLOWANCE_LIMIT', '对话密钥', '额度'],
    ['SUBSCRIPTION_LIMIT', '订阅', '扣费顺序'],
    ['MODEL_TEMPORARILY_UNAVAILABLE', '模型暂时不可用', '换一个模型'],
    ['TOOL_NOT_CONFIGURED', '配置未完成', '先重新配置'],
  ])('explains a pending %s without suggesting a wallet recharge', (failureCode, reason, step) => {
    for (const actionHint of ['none', 'topup'] as const) {
      const failure = readSendFailure({ phase: 'dispatch-failed', failureCode, actionHint })
      const html = renderConversation({ install: { status: 'ready' }, message: { text: '生成周报', attachments: [], failure }, onRecharge: nothing })
      for (const text of ['生成周报', '未发送', reason, step, '>重新发送<']) expect(html).toContain(text)
      expect(html).not.toMatch(/服务暂时不可用|余额不足|充值|自动发送/)
    }
  })

  it('says the waiting message will not survive a restart', () => {
    const html = renderConversation({ install: { status: 'restart' } })
    expect(html).toContain('待发送的内容会放回首页输入框')
    expect(html).toContain('立即重启')
  })

  it('shows the message, its files, and both ways to change it', () => {
    const html = renderConversation({})
    for (const text of ['生成周报', '订单.xlsx', '待发送', '修改', '撤回', '完成后自动发送']) expect(html).toContain(text)
  })

  it('does not mention the balance when it could not be read', () => {
    expect(renderConversation({})).not.toContain('余额')
    expect(renderConversation({ message: { text: '生成周报', attachments: [], failure: 'balance' } })).not.toContain('$')
  })

  it('offers the send button only after the recharge arrived', () => {
    const message = { text: '生成周报', attachments: [], failure: 'balance' } as const
    const before = renderConversation({ message, balance: { amount: '0.00', state: 'empty' }, onRecharge: nothing })
    expect(before).toContain('未发送')
    expect(before).toContain('>充值<')
    expect(before).not.toContain('>发送<')
    expect(renderConversation({ message, balance: { amount: '100.00', state: 'recharged' }, onRecharge: nothing })).toContain('>发送<')
  })

  it('takes away the edit buttons once the message is on its way', () => {
    const html = renderConversation({ sending: true, install: { status: 'ready' } })
    expect(html).toContain('正在发送')
    expect(html).not.toContain('撤回')
  })

  it('waits for the edit to be saved even if the tool is ready', () => {
    const html = renderConversation({ editing: true, install: { status: 'ready' } })
    expect(html).toContain('保存后自动发送')
    expect(html).not.toContain('正在发送')
  })
})

describe('unconfirmed message', () => {
  const message = { text: '生成周报', attachments: [], failure: 'unconfirmed' } as const

  it('can be checked or read but not edited, and never claims it was not sent', () => {
    const html = renderConversation({ message, install: { status: 'ready' }, onViewConversation: nothing })
    for (const text of ['未能确认是否已发送', '>核对对话<', '>查看对话<', '>放回输入框<', '>未能确认<']) expect(html).toContain(text)
    for (const text of ['修改', '重新发送', '未发送', '撤回']) expect(html).not.toContain(text)
    expect(renderConversation({ message, install: { status: 'ready' } })).not.toContain('查看对话')
  })

  it('says on the button that saving also sends once the tool is ready', () => {
    expect(renderConversation({ editing: true, install: { status: 'ready' } })).toContain('>保存并发送<')
    expect(renderConversation({ editing: true })).toContain('>保存<')
  })
})

describe('smaller parts', () => {
  it('hides the strip when nothing is missing', () => {
    expect(renderToStaticMarkup(<InstallOthersStrip missing={[]} onInstall={nothing} />)).toBe('')
    expect(renderToStaticMarkup(<InstallOthersStrip missing={[target]} onInstall={nothing} />)).toContain('安装后可由多个 AI 同时执行并互相检查')
  })

  it.each([
    ['topup', '余额不足', '去充值'], ['sign-in', '请先登录', '去登录'],
  ] as const)('shows the account block in the sidebar and beside the queued message for %s', (actionHint, title, button) => {
    const view = { status: 'failed', failure: 'unknown', percent: null, actionHint } as const
    expect(renderToStaticMarkup(<InstallMark name="DeepSeek" view={view} />)).toContain(title)
    const html = renderConversation({ install: view, installActions: { ...actions, onSignIn: nothing, onTopup: nothing } })
    expect(html).toContain('生成周报')
    expect(html).toContain(button)
    expect(html).not.toContain('重试')
  })

  it('marks the sidebar only while installing or after a failure', () => {
    expect(renderToStaticMarkup(<InstallMark name="DeepSeek" view={{ status: 'ready' }} />)).toBe('')
    expect(renderToStaticMarkup(<InstallMark name="DeepSeek" view={{ status: 'installing', stage: 'download', percent: 36 }} />)).toContain('正在安装 DeepSeek 36%')
    expect(renderToStaticMarkup(<InstallMark name="DeepSeek" view={{ status: 'failed', failure: 'disk', percent: 12 }} />)).toContain('DeepSeek 安装未完成')
  })

  it('writes no count it does not know and keeps the notice inside the window', () => {
    expect(describeKept(3, true)).toBe('3 个 AI 工具和 API Key 已保留。')
    expect(describeKept(undefined, false)).toBe('AI 工具已保留。')
    expect(placeNotice({ right: 224, top: 734, height: 38 }, 900)).toEqual({ left: 240, bottom: 74, arrow: 66 })
    expect(placeNotice({ right: 56, top: 520, height: 34 }, 560).bottom).toBe(8)
    // 提示贴到底边以后，箭头改成自己往下跟，仍对着那一行的中间。
    expect(placeNotice({ right: 56, top: 476, height: 28 }, 560)).toEqual({ left: 72, bottom: 8, arrow: 55 })
  })
})
