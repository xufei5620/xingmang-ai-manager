import type { TaskRollbackDomainService } from '../../../../core/task-rollback-contract'
import type { TeamworkDomainService } from '../../../../core/teamwork-contract'
import type { UiDomainApi } from '../../bridge'

declare module '../../bridge' {
  interface UiDomainApis {
    readonly teamwork: UiDomainApi<TeamworkDomainService>
    readonly taskRollback: UiDomainApi<TaskRollbackDomainService>
  }
}
