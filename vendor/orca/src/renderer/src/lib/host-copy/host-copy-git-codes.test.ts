import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { HOST_COPY, type GitHostCopyCode } from '../../../../shared/host-copy/host-copy'
import { hostedReviewCreateFailureMessage } from '../../components/right-sidebar/hosted-review/provider-actions/hosted-review-create-failure-copy'
import { hostCopyCodedText } from './host-copy-text'

const ZH: [GitHostCopyCode, string][] = [
  ['gitAmInProgress', '提交前请先完成或中止正在进行的 git am。'],
  ['noMergeInProgress', '没有正在进行的合并。'],
  ['rebaseStateChanged', '检查期间变基状态已更改。']
]

describe('git and hosted-review failure codes', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it('keeps the English hosts sent before the codes', () => {
    expect(HOST_COPY.gitAmInProgress).toBe(
      'Finish or abort the git am in progress before committing.'
    )
    expect(HOST_COPY.noMergeInProgress).toBe('There is no merge in progress.')
    expect(HOST_COPY.rebaseStateChanged).toBe('Rebase state changed while checking.')
  })

  it.each(ZH)('reads %s in the UI language', async (code, zh) => {
    expect(hostCopyCodedText(code, HOST_COPY[code])).toBe(HOST_COPY[code])
    await setRendererUiLanguage('zh')
    expect(hostCopyCodedText(code, HOST_COPY[code])).toBe(zh)
  })

  it('shows the host English with no code, an unknown code, or git output', async () => {
    await setRendererUiLanguage('zh')
    expect(hostCopyCodedText(undefined, HOST_COPY.noMergeInProgress)).toBe(
      HOST_COPY.noMergeInProgress
    )
    expect(hostCopyCodedText('someFutureCode', 'future English')).toBe('future English')
    expect(hostCopyCodedText(undefined, 'error: pathspec did not match')).toBe(
      'error: pathspec did not match'
    )
  })

  it('words the base-and-title reason as the GitHub and GitLab hosts do', async () => {
    expect(hostedReviewCreateFailureMessage('base_and_title_required', 'github')).toBe(
      'Create PR failed: base branch and title are required.'
    )
    expect(hostedReviewCreateFailureMessage('base_and_title_required', 'gitlab')).toBe(
      'Create MR failed: base branch and title are required.'
    )
    await setRendererUiLanguage('zh')
    expect(hostedReviewCreateFailureMessage('base_and_title_required', 'github')).toBe(
      '创建 PR 失败：必须提供基础分支和标题。'
    )
  })
})
