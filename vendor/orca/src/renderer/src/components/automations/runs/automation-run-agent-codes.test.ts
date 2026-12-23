import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import {
  automationRunFailure,
  type AutomationAgentNamedFailureCode
} from '../../../../../shared/automations/history/automation-run-failure-copy'
import { automationRunErrorText } from './automation-run-error-copy'

// A name with replacement tokens proves substitution is one literal pass.
const agent = 'Codex $& {{agent}}'

// The exact English hosts stored before the codes; skip coalescing keys on it.
const SENT_ENGLISH: [AutomationAgentNamedFailureCode, string, string][] = [
  [
    'agentDidNotReceiveQueuedPrompt',
    `${agent} did not receive this queued prompt. Open the chat before running again.`,
    `${agent} 未收到这条排队中的提示词。请先打开聊天，再重新运行。`
  ],
  [
    'agentCouldNotConfirmPromptOpenChatRunningItAgain',
    `${agent} could not confirm this run's prompt. Open the chat before running it again.`,
    `${agent} 无法确认此次运行的提示词。请先打开聊天，再重新运行。`
  ],
  [
    'agentCouldNotConfirmPromptOpenChat',
    `${agent} could not confirm this run's prompt. Open the chat before running again.`,
    `${agent} 无法确认此次运行的提示词。请先打开聊天，再重新运行。`
  ],
  [
    'agentCouldNotConfirmPromptOpenRun',
    `${agent} could not confirm this run's prompt. Open the run before trying again.`,
    `${agent} 无法确认此次运行的提示词。请先打开此次运行，再重试。`
  ],
  [
    'agentInterruptedOpenChat',
    `${agent} was Interrupted. Open the chat or run the automation again.`,
    `${agent} 已中断。请打开聊天，或重新运行自动化。`
  ],
  [
    'agentDidNotComplete',
    `${agent} did not complete this run. Open the chat and try again.`,
    `${agent} 未完成此次运行。请打开聊天后重试。`
  ],
  [
    'agentDidNotStartSlept',
    `${agent} did not start (the machine may have slept or startup timed out), so it never received this run's prompt. Run the automation again.`,
    `${agent} 未启动（电脑可能进入了睡眠状态或启动超时），因此从未收到此次运行的提示词。请重新运行自动化。`
  ],
  [
    'agentResultNotRecorded',
    `Orca restarted before this run's result was recorded. Open ${agent}'s chat to see how it ended.`,
    `Orca 在记录此次运行的结果前已重启。请打开 ${agent} 的聊天查看结束情况。`
  ],
  [
    'agentNoResultWithin6h',
    `${agent} did not report a result within 6 hours. Open the chat before running again.`,
    `${agent} 在 6 小时内未返回结果。请先打开聊天，再重新运行。`
  ],
  [
    'agentUnconfirmedAfterRestart',
    `${agent} could not confirm this run after Orca restarted. Open its workspace before running again.`,
    `Orca 重启后，${agent} 无法确认此次运行。请先打开其工作区，再重新运行。`
  ],
  [
    'agentStoppedReporting',
    `${agent} stopped reporting this run's result. Open the chat before running again.`,
    `${agent} 已停止上报此次运行的结果。请先打开聊天，再重新运行。`
  ]
]

describe('automation run outcomes that name the agent', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it.each(SENT_ENGLISH)('%s keeps the English hosts already store', (code, english) => {
    expect(automationRunFailure(code, { agent })).toEqual({
      error: english,
      errorCode: code,
      errorParams: { agent }
    })
  })

  it.each(SENT_ENGLISH)('%s reads in the UI language', async (code, english, zh) => {
    const run = automationRunFailure(code, { agent })
    expect(automationRunErrorText(run)).toBe(english)
    await setRendererUiLanguage('zh')
    expect(automationRunErrorText(run)).toBe(zh)
  })

  it('keeps the missing command line in its English and translation', async () => {
    const missingCommandLine = 'claude --print'
    const run = automationRunFailure('agentCommandMissing', { missingCommandLine })
    expect(run.error).toBe(
      `Automation agent did not start; this host could not run its command (${missingCommandLine}).`
    )
    await setRendererUiLanguage('zh')
    expect(automationRunErrorText(run)).toBe(
      `自动化智能体未启动；此主机无法运行其命令（${missingCommandLine}）。`
    )
  })

  it('shows the stored English when the host sent no code or an unusable param', async () => {
    await setRendererUiLanguage('zh')
    const stored = `${agent} did not complete this run. Open the chat and try again.`
    expect(automationRunErrorText({ error: stored })).toBe(stored)
    expect(
      automationRunErrorText({ error: stored, errorCode: 'agentDidNotComplete', errorParams: {} })
    ).toBe(stored)
    expect(
      automationRunErrorText({
        error: stored,
        errorCode: 'agentDidNotComplete',
        errorParams: { agent: 7 }
      })
    ).toBe(stored)
  })
})
