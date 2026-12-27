import type { AgentControl, AgentWindow } from './protocol'
import { displayScreenText } from './screen-text'

/**
 * 把读到的控件写成给 AI 看的几行字。名字和内容一律去掉换行、加引号：窗口里的字再怎么写，
 * 也冒充不了另一个控件，冒充不了星芒说的话。
 */

const roleNames: Readonly<Record<AgentControl['role'], string>> = {
  button: '按钮', 'split-button': '按钮', 'menu-item': '菜单项', link: '链接', 'check-box': '勾选框', 'radio-button': '单选', 'combo-box': '下拉框', edit: '输入框',
  password: '密码框', document: '正文', 'list-item': '一行', 'data-item': '一行', cell: '格子', tab: '标签页', 'tree-item': '树节点', header: '表头', spinner: '数字框',
  slider: '滑块', 'scroll-bar': '滚动条', text: '文字', image: '图片', container: '区域', custom: '其他',
}

function quote(value: string, maximum: number): string {
  return JSON.stringify(displayScreenText(value, maximum))
}

function describeControl({ ref, depth, role, name, value, enabled, focused }: AgentControl): string {
  const parts = [`${'  '.repeat(Math.min(depth, 8))}${ref} ${roleNames[role]} ${quote(name, 120)}`]
  if (value !== null && value !== name) parts.push(`内容 ${quote(value, 120)}`)
  if (!enabled) parts.push('灰的')
  if (focused) parts.push('光标在这里')
  return parts.join(' ')
}

/** 名字、内容都没有的区域只占地方，不写。 */
function isWorthTelling({ role, name, value }: AgentControl): boolean {
  return (role !== 'container' && role !== 'custom') || Boolean(name.trim() || value?.trim())
}

export function describeScreen(window: AgentWindow, popup: AgentWindow | null, snapshotId: string, nodes: readonly AgentControl[], truncated: boolean): string {
  const lines = nodes.filter(isWorthTelling).map(describeControl)
  return [
    `窗口 ${quote(window.title, 120)}`,
    ...(popup ? [`前面弹出来一个小窗口 ${quote(popup.title, 120)}，下面是它里面的`] : []),
    `snapshot ${snapshotId}`,
    ...lines,
    ...(truncated ? ['还有一些没列出来，滚动一下再看。'] : []),
    ...(lines.length === 0 ? ['没有读到控件，可以看图。'] : []),
  ].join('\n')
}

/** 做不了的也列出来、写明做不了：不写的话 AI 会当成没开着，请客户去打开一个本来就开着的软件。 */
export function describeAppList(apps: readonly { readonly id: string, readonly name: string, readonly webPage: boolean }[]): string {
  const lines = apps.map(({ id, name, webPage }) => `${id} ${quote(name, 40)}${webPage ? ' 里面是网页，不支持操作' : ''}`)
  return [...lines, ...(apps.some(({ webPage }) => !webPage) ? [] : ['现在没有开着能操作的软件，请客户先打开。'])].join('\n')
}
