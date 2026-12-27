import type { MessageCenterSnapshot, MessageSource } from '../../../core/messages-contract'
import type { FeatureId } from '../../app/features'

/** 消息来自哪一块，数字就写在左侧栏哪个入口旁边。对话和分工都在历史对话里。 */
const entries: Readonly<Partial<Record<MessageSource, FeatureId>>> = {
  bots: 'bots',
  groupChat: 'group-chat',
  mail: 'mail',
  chat: 'history',
  teamwork: 'history',
}

/** 左侧栏各入口等客户处理的件数，跟消息中心“待处理”、应用中心卡片上的是同一批。 */
export function countWaiting(snapshot: MessageCenterSnapshot | null): Readonly<Partial<Record<FeatureId, number>>> {
  const counts: Partial<Record<FeatureId, number>> = {}
  for (const { source, category } of snapshot?.items ?? []) {
    const entry = entries[source]
    if (entry && category === 'waiting') counts[entry] = (counts[entry] ?? 0) + 1
  }
  return counts
}
