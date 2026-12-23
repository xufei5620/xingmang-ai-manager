import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { projectHostSetupStateCopy } from './automation-run-error-copy'

describe('projectHostSetupStateCopy', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it.each([
    [
      'not-set-up',
      'The project is not set up on the selected automation host.',
      '项目尚未在所选自动化主机上完成设置'
    ],
    [
      'setting-up',
      'The project is still being set up on the selected automation host.',
      '项目仍在所选自动化主机上进行设置'
    ],
    [
      'error',
      'Project setup failed on the selected automation host.',
      '项目在所选自动化主机上设置失败'
    ],
    [
      'unsupported',
      'The selected automation host does not support this project.',
      '所选自动化主机不支持此项目'
    ]
  ])('maps %s setupState to localized runFailures copy', async (state, en, zh) => {
    expect(projectHostSetupStateCopy(state)).toBe(en)
    await setRendererUiLanguage('zh')
    expect(projectHostSetupStateCopy(state)).toBe(zh)
  })

  it('returns null for unknown states', () => {
    expect(projectHostSetupStateCopy('future-state')).toBeNull()
  })
})
