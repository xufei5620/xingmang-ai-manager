import { describe, expect, it } from 'vitest'
import { buildInstallNotice } from './install-notice'

describe('install notice', () => {
  it('names the tool and how it ended', () => {
    const describeNotice = (name: string, task: 'install' | 'update', succeeded: boolean) => {
      const { kind, title, body } = buildInstallNotice({ name, task, succeeded })
      return [kind, title, body]
    }
    expect(describeNotice('Codex', 'install', true)).toEqual(['install', 'Codex 已安装', '请返回星芒开始使用。'])
    expect(describeNotice('Codex 桌面端', 'update', true)).toEqual(['install', 'Codex 桌面端已更新', '请返回星芒开始使用。'])
    expect(describeNotice('Claude Code', 'install', false)).toEqual(['install', 'Claude Code 未能安装', '请返回星芒查看原因。'])
  })

  it('tells the same tool again the next time', () => {
    const finished = { name: 'Codex', task: 'update', succeeded: true } as const
    expect(buildInstallNotice(finished).key).not.toBe(buildInstallNotice(finished).key)
  })
})
