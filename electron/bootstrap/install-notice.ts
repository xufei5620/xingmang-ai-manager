import { randomUUID } from 'node:crypto'
import type { InstallFinished } from '../agents/agents-service'
import type { CustomerNotification } from '../desktop-notifications'
import { requestUiPage } from '../platform/renderer-delivery-bridge'

/** 装好、更新好、没装成的那条桌面通知。同一个工具可以装很多次，每次都说。 */
export function buildInstallNotice({ name, task, succeeded }: InstallFinished): CustomerNotification {
  // 「Codex 已安装」「Codex 桌面端已安装」：英文名后面空一格，中文名直接接。
  const subject = /[A-Za-z]$/.test(name) ? `${name} ` : name
  const verb = task === 'update' ? '更新' : '安装'
  return {
    key: `install:${randomUUID()}`,
    kind: 'install',
    title: succeeded ? `${subject}已${verb}` : `${subject}未能${verb}`,
    body: succeeded ? '请返回星芒开始使用。' : '请返回星芒查看原因。',
    onClick: () => requestUiPage(succeeded ? 'agents' : 'help'),
  }
}
