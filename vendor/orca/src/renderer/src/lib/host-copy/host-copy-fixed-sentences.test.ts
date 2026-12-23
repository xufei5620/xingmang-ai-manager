import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { HOST_COPY } from '../../../../shared/host-copy/host-copy'
import { hostCopyMessageText, hostCopyStatusRowText } from './host-copy-text'

const PROVIDER_FRAME = { kind: 'unknown_content', payload: { head: '{}' } }

describe('fixed journal and command sentences', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it('keeps the English hosts stored and sent before', () => {
    expect(HOST_COPY.claudeUnrenderableContent).toBe('Claude sent content Orca cannot display yet')
    expect(HOST_COPY.commandNotStarted).toBe('The command has not started yet.')
    expect(HOST_COPY.piDialogTooLarge).toBe(
      'Pi requested a dialog that was too large or exceeded the open dialog limit, so Orca cancelled it.'
    )
  })

  it('reads the fallback row and the Pi warning in the UI language', async () => {
    const fallbackRow = { text: HOST_COPY.claudeUnrenderableContent, providerFrame: PROVIDER_FRAME }
    const piWarning = { text: HOST_COPY.piDialogTooLarge, tone: 'warning' }
    expect(hostCopyStatusRowText(fallbackRow)).toBe(HOST_COPY.claudeUnrenderableContent)
    expect(hostCopyStatusRowText(piWarning)).toBe(HOST_COPY.piDialogTooLarge)
    await setRendererUiLanguage('zh')
    expect(hostCopyStatusRowText(fallbackRow)).toBe('Claude 发送了 Orca 暂时无法显示的内容')
    expect(hostCopyStatusRowText(piWarning)).toBe(
      'Pi 请求的对话框过大或超出了可同时打开的对话框上限，因此 Orca 已将其取消。'
    )
  })

  it('leaves every other status row as the host wrote it', async () => {
    await setRendererUiLanguage('zh')
    // The same words outside their row: an agent's own text, or another tone.
    expect(hostCopyStatusRowText({ text: HOST_COPY.claudeUnrenderableContent })).toBeNull()
    expect(hostCopyStatusRowText({ text: HOST_COPY.piDialogTooLarge, tone: 'error' })).toBeNull()
    expect(
      hostCopyStatusRowText({
        text: HOST_COPY.piDialogTooLarge,
        tone: 'warning',
        providerFrame: PROVIDER_FRAME
      })
    ).toBeNull()
    expect(hostCopyStatusRowText({ text: 'Pi is thinking', tone: 'warning' })).toBeNull()
  })

  it('reads the not-started command reply and passes other replies through', async () => {
    await setRendererUiLanguage('zh')
    expect(hostCopyMessageText(HOST_COPY.commandNotStarted)).toBe('命令尚未开始。')
    expect(hostCopyMessageText('Compaction failed: context too small')).toBe(
      'Compaction failed: context too small'
    )
  })
})
