import { describe, expect, it } from 'vitest'
import type { UiUpdateSnapshot, UiUpdateState } from '../../core/updates-contract'
import { readRequiredUpdate } from './RequiredUpdate'

function snapshot(state: UiUpdateState): UiUpdateSnapshot {
  return { state, currentVersion: '1.0.9', required: true, releases: [], needsSystemInstaller: false, installNote: null }
}

const available = { status: 'available', version: '1.0.10' } as const
const ready = { ...available, status: 'ready' } as const
const downloading = { ...available, status: 'downloading', percent: 52, transferredBytes: 52, totalBytes: 100, bytesPerSecond: null } as const
const failed = { ...available, status: 'failed', message: '未能下载' } as const
const installFailed = { ...failed, failedStep: 'install', message: '未能安装' } as const

describe('required update', () => {
  it('only blocks for a confirmed, actionable upgrade', () => {
    expect(readRequiredUpdate(null, true)).toBeNull()
    const manual = { ...installFailed, manualInstallOnly: true, canOpenDownloadPage: true }
    for (const state of [available, downloading, ready, failed, installFailed, manual]) {
      expect(readRequiredUpdate(snapshot(state), true)).toEqual(state)
      expect(readRequiredUpdate({ ...snapshot(state), required: false }, true)).toBeNull()
      expect(readRequiredUpdate(snapshot(state), false)).toBeNull()
    }
  })

  it('keeps the app usable without a confirmed upgrade or an available installer', () => {
    for (const state of [
      { status: 'idle' }, { status: 'checking' }, { status: 'current' },
      { status: 'check-failed', message: '无法连接' },
      { status: 'check-failed', message: '当前安装方式不支持自动更新' },
      { status: 'outdated', version: '1.0.10' },
      { status: 'outdated', version: '1.0.10', blockedMessage: '请退出后重新打开' },
      { ...failed, manualInstallOnly: true }, { ...installFailed, manualInstallOnly: true },
    ] as const) expect(readRequiredUpdate(snapshot(state), true)).toBeNull()
  })

  it('does not force a rollback, a reinstall or an unrecognised version', () => {
    for (const version of ['', 'invalid', '0.9.99', '1.0.9', 'v1.0.9-beta.1']) {
      expect(readRequiredUpdate(snapshot({ ...ready, version }), true)).toBeNull()
    }
    expect(readRequiredUpdate({ ...snapshot(ready), currentVersion: 'unknown' }, true)).toBeNull()
    expect(readRequiredUpdate({ ...snapshot(ready), pausedAfterRollback: true }, true)).toBeNull()
    expect(readRequiredUpdate({ ...snapshot(ready), currentVersion: 'v1.0.9', needsSystemInstaller: true }, true)).toEqual(ready)
  })
})
