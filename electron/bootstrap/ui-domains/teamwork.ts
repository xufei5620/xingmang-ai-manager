import path from 'node:path'
import { net, shell } from 'electron'
import { createHostedAgents, createTeamworkService, type TeamworkService } from '../../orchestration'
import { createTaskRollbackService, type TaskRollbackService } from '../../task-rollback'
import type { TaskRollbackDomainService } from '../../ui-bridge/core/task-rollback-contract'
import type { TeamworkDomainService } from '../../ui-bridge/core/teamwork-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

interface TeamworkParts {
  readonly teamwork: TeamworkService
  readonly rollback: TaskRollbackService
}

// 分工和撤销是两个领域，用的是同一份记录：谁先建，另一个就接着用。
const built = new WeakMap<UiDomainEnvironment, TeamworkParts | null>()

async function showInFolder(folder: string, file: string | null): Promise<void> {
  if (file !== null) shell.showItemInFolder(file)
  else if (await shell.openPath(folder)) throw new Error('文件夹没有打开。')
}

function buildParts(environment: UiDomainEnvironment): TeamworkParts | null {
  const chats = environment.hostedChats()?.port('teamwork')
  if (!chats) return null
  const getLease = () => environment.captureAccount()?.lease ?? null
  const rollback: TaskRollbackService = createTaskRollbackService({
    rootDirectory: path.join(environment.userDataDirectory, 'task-rollback'),
    getLease,
    trashItem: (file) => shell.trashItem(file),
    // 两边互相要用：真的有人点「由其他 AI 检查」时，分工那份早就建好了。
    reviewRunner: {
      listReviewers: (taskId) => teamwork.reviewRunner.listReviewers(taskId),
      start: (input) => teamwork.reviewRunner.start(input),
      stop: (reviewId) => teamwork.reviewRunner.stop(reviewId),
    },
  })
  const teamwork: TeamworkService = createTeamworkService({
    rootDirectory: path.join(environment.userDataDirectory, 'teamwork'),
    getLease,
    agents: createHostedAgents({ chats, isOnline: () => net.isOnline(), getLease, platform: environment.platform }),
    recorder: rollback.recorder,
    async resolveProject(folderId) {
      const lease = getLease()
      const found = lease ? await chats.inspectFolder({ lease, folderId }) : null
      return found?.ok ? { folder: found.data.projectPath, displayName: found.data.displayName } : null
    },
    showInFolder,
    onError: (event, error) => environment.runtimeLog.exception('main', `teamwork.${event}`, error),
  })
  return { teamwork, rollback }
}

function partsOf(environment: UiDomainEnvironment): TeamworkParts | null {
  const known = built.get(environment)
  if (known !== undefined) return known
  const parts = buildParts(environment)
  built.set(environment, parts)
  return parts
}

export function createTeamworkRuntime(environment: UiDomainEnvironment): UiDomainRuntime<TeamworkDomainService> | null {
  const parts = partsOf(environment)
  if (!parts) return null
  const { teamwork } = parts
  return {
    service: teamwork.domain,
    quiesce: () => teamwork.handleAccountChange(),
    activeWork: () => [{ label: '多 AI 分工', count: teamwork.getActiveCount(), mayCost: true }],
    prepareToQuit: () => teamwork.dispose(),
    dispose: () => { void teamwork.dispose() },
  }
}

export function createTaskRollbackRuntime(environment: UiDomainEnvironment): UiDomainRuntime<TaskRollbackDomainService> | null {
  const parts = partsOf(environment)
  return parts && { service: parts.rollback.domain }
}
