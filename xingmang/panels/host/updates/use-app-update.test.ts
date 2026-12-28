import { describe, expect, it } from 'vitest'
import type { UiUpdateSnapshot, UiUpdateState } from '../../../core/updates-contract'
import { isInstallFailure, readReadyUpdate } from './use-app-update'

function snapshot(state: UiUpdateState, installNote: string | null = null): UiUpdateSnapshot {
  return { state, currentVersion: '1.0.0', releases: [], required: false, needsSystemInstaller: false, installNote }
}

describe('app update', () => {
  it('offers a restart only for a version that is already downloaded', () => {
    const downloading = { status: 'downloading', version: '1.0.1', percent: 99, transferredBytes: 99, totalBytes: 100, bytesPerSecond: null } as const
    for (const state of [{ status: 'current' }, { status: 'available', version: '1.0.1' }, downloading, { status: 'failed', version: '1.0.1', message: '下载失败' }] as const) expect(readReadyUpdate(snapshot(state))).toBeNull()
    expect(readReadyUpdate(null)).toBeNull()
    expect(readReadyUpdate(snapshot({ status: 'ready', version: '1.0.1' }, '重启后会弹密码框'))).toEqual({ version: '1.0.1', note: '重启后会弹密码框' })
  })

  it('tells a failed install apart from a failed download, which the customer did not just ask for', () => {
    expect(isInstallFailure(snapshot({ status: 'failed', version: '1.0.1', message: '安装失败', failedStep: 'install' }))).toBe(true)
    expect(isInstallFailure(snapshot({ status: 'failed', version: '1.0.1', message: '下载失败' }))).toBe(false)
  })
})
