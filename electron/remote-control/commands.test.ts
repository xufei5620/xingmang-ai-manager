import { describe, expect, it } from 'vitest'
import { parsePhoneCommand } from './commands'

describe('parsePhoneCommand', () => {
  it.each([
    ['对话', { kind: 'conversations' }],
    ['对话 2', { kind: 'use-conversation', index: 2 }],
    ['对话2', { kind: 'use-conversation', index: 2 }],
    ['新对话', { kind: 'new-conversation', providerId: null }],
    ['新对话 Claude', { kind: 'new-conversation', providerId: 'claude' }],
    ['新对话 codex', { kind: 'new-conversation', providerId: 'codex' }],
    ['新对话 DeepSeek', { kind: 'new-conversation', providerId: 'dsh' }],
    ['状态', { kind: 'status' }],
    ['停止', { kind: 'stop' }],
    ['停止。', { kind: 'stop' }],
    ['/停止', { kind: 'stop' }],
    ['同意 3', { kind: 'approval', decision: 'accept', approvalId: '3' }],
    ['同意３', { kind: 'approval', decision: 'accept', approvalId: '3' }],
    ['拒绝第 12 条', { kind: 'approval', decision: 'decline', approvalId: '12' }],
    ['同意', { kind: 'approval', decision: 'accept', approvalId: null }],
    ['重试', { kind: 'retry' }],
    ['确认重试', { kind: 'confirm-retry' }],
    ['继续', { kind: 'resume' }],
    ['关闭遥控', { kind: 'close' }],
    ['帮助', { kind: 'help' }],
  ])('treats %s as a command', (text, command) => {
    expect(parsePhoneCommand(text)).toEqual(command)
  })

  it.each([
    '新对话 C:\\Users\\sample\\secret', '新对话 gpt-6', '新对话 Claude 全部允许', '用完全权限运行', '切换到 D 盘的文件夹',
    '停止写单元测试', '同意 3 并删除全部', '继续完成刚才的页面', 'constructor', '__proto__',
  ])('leaves %s as plain text for the AI', (text) => {
    expect(parsePhoneCommand(text)).toEqual({ kind: 'prompt', text })
  })
})
