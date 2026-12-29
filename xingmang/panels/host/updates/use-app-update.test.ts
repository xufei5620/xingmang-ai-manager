import { describe, expect, it } from 'vitest'
import type { UiUpdateSnapshot, UiUpdateState } from '../../../core/updates-contract'
import { describeChangedUpdate, readInstallOutcome, readReadyUpdate } from './use-app-update'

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

  it('counts a restart as failed whether the installer refused or the package has to be downloaded again', () => {
    expect(readInstallOutcome('1.0.1', snapshot({ status: 'failed', version: '1.0.1', message: '安装失败', failedStep: 'install' }))).toBe('failed')
    expect(readInstallOutcome('1.0.1', snapshot({ status: 'failed', version: '1.0.1', message: '未找到已下载的安装包' }))).toBe('failed')
  })

  it('stops following a restart once the update moved on, so a later background failure stays quiet', () => {
    expect(readInstallOutcome('1.0.1', snapshot({ status: 'ready', version: '1.0.1' }, '重启后会弹密码框'))).toBe('waiting')
    const downloading = { status: 'downloading', version: '1.0.1', percent: 1, transferredBytes: 1, totalBytes: 100, bytesPerSecond: null } as const
    for (const state of [{ status: 'current' }, { status: 'checking' }, { status: 'available', version: '1.0.1' }, downloading, { status: 'ready', version: '1.0.2' }, { status: 'failed', version: '1.0.2', message: '下载失败' }] as const) expect(readInstallOutcome('1.0.1', snapshot(state))).toBe('over')
  })

  it('accepts installation retries only for the same retryable version', () => {
    const failed = { status: 'failed', failedStep: 'install', version: '1.0.1', message: '安装未完成' } as const
    expect(describeChangedUpdate('1.0.1', snapshot(failed), true)).toBeNull()
    expect(describeChangedUpdate('1.0.1', snapshot({ ...failed, version: '1.0.2' }), true)).toMatch(/1\.0\.2.*重新安装/)
    expect(describeChangedUpdate('1.0.1', snapshot({ ...failed, manualInstallOnly: true }), true)).not.toBeNull()
    expect(describeChangedUpdate('1.0.1', snapshot({ status: 'outdated', version: '1.0.1' }), true)).toMatch(/检查更新/)
    expect(describeChangedUpdate('1.0.1', snapshot({ status: 'available', version: '1.0.2' }), true)).toMatch(/1\.0\.2/)
    expect(describeChangedUpdate('1.0.1', snapshot({ status: 'current' }), true)).toMatch(/不能安装/)
  })

  it('installs only the version the customer agreed to', () => {
    expect(describeChangedUpdate('1.0.1', snapshot({ status: 'ready', version: '1.0.1' }))).toBeNull()
    expect(describeChangedUpdate('1.0.1', snapshot({ status: 'ready', version: '1.0.2' }))).toBe('更新已换成 1.0.2，请重新点击“重启更新”')
    for (const state of [snapshot({ status: 'current' }), snapshot({ status: 'failed', version: '1.0.1', message: '下载失败' }), null]) expect(describeChangedUpdate('1.0.1', state)).toBe('1.0.1 已不能安装，当前版本可继续使用')
  })
})
