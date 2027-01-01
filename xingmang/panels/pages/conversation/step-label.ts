import type { ChatActivityKind, ChatActivityRecord } from '../../../core/chat-contract'
import type { IconName } from '../../ui/Icon'
import { flattenStatement } from './format'
import type { StepItem } from './transcript'

const stepIcons: Readonly<Record<StepItem['kind'], IconName>> = {
  'read-file': 'file-text',
  'list-directory': 'folder-open',
  search: 'search',
  command: 'terminal',
  'edit-file': 'file-pen-line',
  web: 'globe',
  connector: 'puzzle',
  other: 'wand-sparkles',
}

export function iconForStep({ kind, status }: StepItem): IconName {
  return status === 'denied' ? 'ban' : stepIcons[kind]
}

export function filesOfStep(activities: ReadonlyArray<ChatActivityRecord>): ReadonlyArray<string> {
  return [...new Set(activities.flatMap(({ fileNames }) => fileNames ?? []))]
}

/** 去掉“已”“正在”以后的那半句，三种说法共用。 */
function describeAction({ kind, activities }: StepItem): { verb: string; rest: string } {
  const files = filesOfStep(activities).length
  const times = activities.length
  const [first] = activities
  switch (kind) {
    case 'read-file': return { verb: '读取', rest: files > 0 ? ` ${files} 个文件` : times > 1 ? ` ${times} 个文件` : '文件' }
    case 'list-directory': return { verb: '查看', rest: times > 1 ? ` ${times} 个文件夹` : '文件夹' }
    case 'search': return { verb: '搜索', rest: times > 1 ? ` ${times} 次` : '' }
    case 'command': return { verb: '运行', rest: times > 1 ? ` ${times} 条命令` : '命令' }
    case 'edit-file': return { verb: '修改', rest: files > 0 ? ` ${files} 个文件` : times > 1 ? ` ${times} 个文件` : '文件' }
    case 'web': return { verb: '浏览', rest: times > 1 ? ` ${times} 个网页` : '网页' }
    case 'connector': return { verb: '使用', rest: first?.connectorName ? ` ${flattenStatement(first.connectorName)}` : '外部服务（MCP）' }
    case 'other': return { verb: '完成', rest: '其他操作' }
  }
}

export function labelForStep(step: StepItem): string {
  const { verb, rest } = describeAction(step)
  if (step.status === 'running') return step.kind === 'other' ? '正在处理' : `正在${verb}${rest}`
  if (step.status === 'denied') {
    const label = flattenStatement(step.activities[0]?.label ?? '')
    if (label.startsWith('已拒绝')) return label
    if (step.activities[0]?.subagent) return `子智能体请求${verb}${rest}，未获批准`
    return `已拒绝${verb}${rest}`
  }
  // 分不出类别的，和星芒自己做的（例如建文件夹），主程序会写好一句中文；“已完成其他操作”等于没说。
  const own = step.activities.length === 1 && (step.kind === 'other' || step.kind === 'list-directory') ? flattenStatement(step.activities[0]?.label ?? '') : ''
  return own.startsWith('已') ? own : `已${verb}${rest}`
}

/** 内容还在写、步骤还没开始时的那句话。很快就写完的那几类不单独说。 */
export function labelForPreparing(kind: ChatActivityKind | undefined): string {
  if (kind === 'edit-file') return '正在写文件'
  return kind === 'command' ? '正在准备命令' : '正在处理'
}

/** 名字右边的浅灰小字。某一步没成，AI 多半会自己换办法，所以不用红色。 */
export function noteForStep({ status }: StepItem): string {
  if (status === 'failed') return '失败'
  return status === 'stopped' ? '已停止' : ''
}
