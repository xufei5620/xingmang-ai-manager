import type { AppCenterAppId } from '../../../core/app-center-contract'
import type { FeatureId } from '../../app/features'
import canvasPicture from '../../assets/apps/canvas.webp'
import companionPicture from '../../assets/apps/companion.webp'
import comparePicture from '../../assets/apps/compare.webp'
import mailPicture from '../../assets/apps/mail.webp'
import remotePicture from '../../assets/apps/remote.webp'
import teamworkPicture from '../../assets/apps/teamwork.webp'
import workbenchPicture from '../../assets/apps/workbench.webp'
import type { IconName } from '../../ui/Icon'
import type { AppAttention, AppCenterItem } from './types'

export interface AppPresentation {
  readonly appId: AppCenterAppId
  readonly summary: string
  readonly icon: IconName
  /** 应用图标的底色，跟左侧栏里的一样。 */
  readonly background: string
  readonly pictureUrl: string
  /** 等客户处理的几项叫什么，例如“3 封待回复”。 */
  readonly waitingUnit: string
}

/**
 * 应用中心里的卡片和先后顺序。接口里另外三个不在这儿：对话在“历史对话”，自动任务和 AI 智能体
 * 在左侧栏各有自己的入口。
 */
export const appPresentations: ReadonlyArray<AppPresentation> = [
  { appId: 'workbench', summary: '多个 AI 在同一项目中协作编程', icon: 'terminal', background: 'linear-gradient(150deg, #3f6fb0, #142c52)', pictureUrl: workbenchPicture, waitingUnit: '项待确认' },
  { appId: 'canvas', summary: '图片生成、编辑与商品套图', icon: 'brush', background: 'linear-gradient(150deg, #ffbd85, #e4653f)', pictureUrl: canvasPicture, waitingUnit: '项待处理' },
  { appId: 'companion', summary: '按计划自动执行固定任务', icon: 'bird', background: 'linear-gradient(150deg, #f7c04a, #c9770c)', pictureUrl: companionPicture, waitingUnit: '项待处理' },
  { appId: 'compare', summary: '一次提问，多个 AI 同时作答', icon: 'messages-square', background: 'linear-gradient(150deg, #58bfa6, #1c7768)', pictureUrl: comparePicture, waitingUnit: '项待处理' },
  { appId: 'mail', summary: '每日汇总重要邮件与待办', icon: 'mail-open', background: 'linear-gradient(150deg, #86bdf0, #2f6fce)', pictureUrl: mailPicture, waitingUnit: '封待回复' },
  { appId: 'remote', summary: '通过飞书或微信远程管理任务', icon: 'smartphone', background: 'linear-gradient(150deg, #b6a0ee, #6a50bd)', pictureUrl: remotePicture, waitingUnit: '项待处理' },
]

/**
 * 分工不是接口里的应用，只借这里一张卡片：它的消息和旧任务都归“历史对话”，不放进左侧栏，也不标件数。
 */
export const teamworkCard = {
  name: '多 AI 分工',
  summary: '一项任务，由多个 AI 分头完成',
  icon: 'workflow',
  background: 'linear-gradient(150deg, #4fb9c6, #0d6a78)',
  pictureUrl: teamworkPicture,
} as const

export interface AppCard extends AppPresentation {
  readonly item: AppCenterItem
  /** 这台电脑用不了的写原因，不能打开，也不能放进左侧栏。 */
  readonly unavailableReason?: string
}

/** 主程序没报的应用不画，顺序只认这里的，不跟着接口返回的先后变。 */
export function buildAppCards(items: ReadonlyArray<AppCenterItem>): ReadonlyArray<AppCard> {
  return appPresentations.flatMap((presentation) => {
    const item = items.find(({ appId }) => appId === presentation.appId)
    if (!item) return []
    if (item.availability.status !== 'unsupported-platform') return [{ ...presentation, item }]
    return [{ ...presentation, item, unavailableReason: item.availability.reason || '当前系统暂不支持' }]
  })
}

/** 左侧栏和路由用的编号，跟接口里的应用编号对一下。不在应用中心里的几个没有。 */
const sidebarIds: Readonly<Partial<Record<AppCenterAppId, FeatureId>>> = {
  workbench: 'coding',
  canvas: 'canvas',
  companion: 'bots',
  compare: 'group-chat',
  mail: 'mail',
  remote: 'phone',
}

export function sidebarIdOf(appId: AppCenterAppId): FeatureId | undefined {
  return sidebarIds[appId]
}

export function describeAttention(presentation: AppPresentation, attention: AppAttention | undefined): string | null {
  if (!attention) return null
  if (attention.kind === 'error') return attention.message || null
  if (attention.count <= 0) return null
  const count = presentation.appId !== 'mail' && attention.count > 99 ? '99+' : attention.count
  return `${count} ${presentation.waitingUnit}`
}
