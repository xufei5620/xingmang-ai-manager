import { afterEach, describe, expect, it, vi } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'

const toastError = vi.hoisted(() => vi.fn())
const toastSuccess = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({
  toast: { error: toastError, success: toastSuccess }
}))

import { toastBrowserPasswordImportResult } from './browser-password-import-toast'

describe('toastBrowserPasswordImportResult', () => {
  afterEach(async () => {
    toastError.mockReset()
    toastSuccess.mockReset()
    await setRendererUiLanguage('en')
  })

  it.each([
    ['too-large', 'The file is too large to import.', '文件过大，无法导入。'],
    ['malformed-csv', 'The CSV file is not valid.', 'CSV 文件格式无效。'],
    [
      'missing-columns',
      'The CSV file is missing required columns. It needs URL, username and password columns.',
      'CSV 文件缺少必需列。需要包含 url、username 和 password 列。'
    ],
    ['too-many-rows', 'The CSV file has too many rows.', 'CSV 文件行数过多。']
  ])('maps CSV failure code %s to localized copy', async (code, expectedEn, expectedZh) => {
    toastBrowserPasswordImportResult({ ok: false, reason: 'failed', message: code })
    expect(toastError).toHaveBeenLastCalledWith('Could not import passwords', {
      description: expectedEn
    })

    await setRendererUiLanguage('zh')
    toastBrowserPasswordImportResult({ ok: false, reason: 'failed', message: code })
    expect(toastError).toHaveBeenLastCalledWith('无法导入密码', {
      description: expectedZh
    })
  })

  it('passes through non-code failure messages and ignores cancel', () => {
    toastBrowserPasswordImportResult({ ok: false, reason: 'failed', message: 'Keychain locked' })
    expect(toastError).toHaveBeenCalledWith('Could not import passwords', {
      description: 'Keychain locked'
    })
    toastError.mockReset()

    toastBrowserPasswordImportResult({ ok: false, reason: 'canceled', message: 'too-large' })
    expect(toastError).not.toHaveBeenCalled()
  })
})
