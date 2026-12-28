import { describe, expect, it } from 'vitest'
import { windowsElevationCancelledMessage, windowsElevationDeniedMessage } from '../windows-elevation'
import { administratorRequiredMessage, classifyInstallFailure, describeDiskSpace } from './install-failure'

describe('classifyInstallFailure', () => {
  it.each([
    ['network', new Error('npm 官方源：无法解析下载源地址（错误码 ENOTFOUND）')],
    ['network', new Error('Claude Code 安装失败：安装前需先在 npm 官方源核对安装清单，此步骤连接失败。请更换网络（如手机热点）后重试。')],
    ['network', new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })],
    ['network', new Error('Node.js 自动安装失败：下载安装包时网络不通。请检查网络后点击「重试」。')],
    ['elevation-declined', new Error(`Node.js 自动安装失败：${windowsElevationCancelledMessage('Node.js ', 'administrator')}`)],
    ['elevation-declined', new Error(windowsElevationDeniedMessage('Node.js ', 'unknown'))],
    ['elevation-declined', new Error('Windows Installer 拒绝了机器级安装（错误 1925）。请在管理员授权提示中选择“是”')],
    ['disk-space', new Error('C 盘空间不足，只剩 200 MB，至少需要 1.0 GB，请先清理 C 盘再试')],
    ['disk-space', Object.assign(new Error('write'), { code: 'ENOSPC' })],
    ['antivirus-or-permission', Object.assign(new Error('rename'), { code: 'EPERM' })],
    ['antivirus-or-permission', new Error('DeepSeek Harness 主程序校验失败，请重新安装')],
    ['integrity-or-trust', new Error('DeepSeek Harness 官方安装包校验失败，已停止安装')],
    ['integrity-or-trust', new Error('DeepSeek Harness 安装清单发生变化，已停止安装', { cause: new Error('ETIMEDOUT') })],
    ['integrity-or-trust', new Error('Node.js 自动安装失败：下载的安装包未通过校验，已删除。')],
    ['unknown', new Error('something else')],
    ['unknown', null],
  ])('maps to %s (%#)', (kind, error) => {
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind })
  })

  it.each([
    windowsElevationCancelledMessage('Node.js ', 'standard'),
    windowsElevationDeniedMessage('Node.js ', 'standard'),
  ])('tells an account without administrator rights what to do instead of asking it to authorize again (%#)', (message) => {
    expect(classifyInstallFailure(new Error(`Node.js 自动安装失败：${message}`))).toEqual({
      restart: false, kind: 'elevation-declined', message: administratorRequiredMessage, retryable: false,
    })
  })

  it.each([
    ['Windows 正在安装其他程序（错误 1618），Node.js 尚未安装。', 'Windows 正在安装其他程序，请在其完成后重试。'],
    ['Windows Installer 安装失败（错误 1603）。请先重启 Windows 完成挂起的更新', '请重启电脑后重试。'],
    ['Node.js 安装完成后仍未检测到可用的 npm，请重启本程序后再试', '请重启星芒 AI 后重试。'],
  ])('keeps the next step the installer already knows (%#)', (text, message) => {
    expect(classifyInstallFailure(new Error(text))).toEqual({ restart: false, kind: 'unknown', message })
  })

  it('goes by the last word of the install service, not by a source that failed earlier', () => {
    const earlier = Object.assign(new Error('getaddrinfo ENOTFOUND a'), { code: 'ENOTFOUND' })
    for (const text of ['Windows Installer 安装失败（错误 1603）。', '镜像源：下载安装包时网络不通；官方源：Windows Installer 安装失败（错误 1603）。']) {
      expect(classifyInstallFailure(new Error(text, { cause: earlier }))).toMatchObject({ kind: 'unknown', message: '请重启电脑后重试。' })
    }
  })

  it('recognises the restart request', () => {
    expect(classifyInstallFailure(new Error('安装完成后未找到可用的 Node.js。请重启电脑后再次检查；如仍无法使用，请联系客服。'))).toEqual({ restart: true })
    expect(classifyInstallFailure(new Error('请重启电脑后再安装 DeepSeek Harness'))).toEqual({ restart: true })
  })

  it('names only the drive', () => {
    const reading = { availableBytes: 1, totalBytes: 2, deviceId: 1 }
    expect(describeDiskSpace({ ...reading, measuredPath: 'd:\\Users\\a' }, 5)).toEqual({ requiredBytes: 5, availableBytes: 1, volumeLabel: 'D 盘' })
    expect(describeDiskSpace({ ...reading, measuredPath: '/Users/a' }, 5).volumeLabel).toBeNull()
  })
})
