import { describe, expect, it } from 'vitest'
import { windowsElevationCancelledMessage, windowsElevationDeniedMessage } from '../windows-elevation'
import { classifyInstallFailure, describeDiskSpace } from './install-failure'

describe('classifyInstallFailure', () => {
  it.each([
    ['network', new Error('npm 官方源：无法解析下载源地址（错误码 ENOTFOUND）')],
    ['network', new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })],
    ['network', new Error('Node.js 自动安装失败：下载安装包时网络不通。请检查网络后点击「重试」。')],
    ['elevation-declined', new Error(`Node.js 自动安装失败：${windowsElevationCancelledMessage('Node.js ', 'administrator')}`)],
    ['elevation-declined', new Error(windowsElevationCancelledMessage('Node.js ', 'standard'))],
    ['elevation-declined', new Error(windowsElevationDeniedMessage('Node.js ', 'standard'))],
    ['disk-space', new Error('C 盘空间不足，只剩 200 MB，至少需要 1.0 GB，请先清理 C 盘再试')],
    ['disk-space', Object.assign(new Error('write'), { code: 'ENOSPC' })],
    ['antivirus-or-permission', Object.assign(new Error('rename'), { code: 'EPERM' })],
    ['antivirus-or-permission', new Error('DeepSeek Harness 主程序校验失败，请重新安装')],
    ['integrity-or-trust', new Error('DeepSeek Harness 官方安装包校验失败，已停止安装')],
    ['integrity-or-trust', new Error('Node.js 自动安装失败：下载的安装包未通过校验，已删除。')],
    ['unknown', new Error('something else')],
    ['unknown', null],
  ])('maps to %s (%#)', (kind, error) => {
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind })
  })

  it('recognises the restart request', () => {
    expect(classifyInstallFailure(new Error('请重启电脑后再安装 DeepSeek Harness'))).toEqual({ restart: true })
  })

  it('names only the drive', () => {
    const reading = { availableBytes: 1, totalBytes: 2, deviceId: 1 }
    expect(describeDiskSpace({ ...reading, measuredPath: 'd:\\Users\\a' }, 5)).toEqual({ requiredBytes: 5, availableBytes: 1, volumeLabel: 'D 盘' })
    expect(describeDiskSpace({ ...reading, measuredPath: '/Users/a' }, 5).volumeLabel).toBeNull()
  })
})
