import { defineHostPage } from './define'
import { HostTeamwork } from './teamwork/HostTeamwork'

/** 从首页打开「多 AI 分工」发出第一句、或者在历史对话里点开，才会进来，左侧栏没有单独的入口。 */
export const teamworkPage = defineHostPage({ id: 'teamwork', requires: ['teamwork', 'taskRollback'], Page: HostTeamwork })
