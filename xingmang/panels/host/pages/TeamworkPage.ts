import { createElement } from 'react'
import { defineHostPage, type HostPageProps } from './define'
import { HostTeamwork } from './teamwork/HostTeamwork'
import { TeamworkStart } from './teamwork/TeamworkStart'

/** 从应用中心进来还没有哪一组，先写任务；从首页发出第一句、在历史对话里点开的，直接看那一组。 */
function HostTeamworkPage(props: HostPageProps<'teamwork' | 'taskRollback'>) {
  const { openedId, chat, chatState, teamworkEntrance, openFeatures, navigate, showToast } = props
  if (openedId === null && chat && chatState && teamworkEntrance) {
    const onOpenAgents = openFeatures.has('agents') ? () => navigate('agents') : undefined
    return createElement(TeamworkStart, { chat, state: chatState, entrance: teamworkEntrance, back: props.back, onNotify: (text) => showToast({ text }), onOpenAgents })
  }
  return createElement(HostTeamwork, props)
}

/** 左侧栏没有单独的入口。 */
export const teamworkPage = defineHostPage({ id: 'teamwork', requires: ['teamwork', 'taskRollback'], Page: HostTeamworkPage })
