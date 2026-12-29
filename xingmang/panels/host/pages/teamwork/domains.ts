import type { TaskRollbackDomainService } from '../../../../core/task-rollback-contract'
import type { TeamworkUiService } from '../../../../core/teamwork-contract'
import type { UiDomainApi } from '../../bridge'

declare module '../../bridge' {
  interface UiDomainApis {
    readonly teamwork: UiDomainApi<TeamworkUiService>
    readonly taskRollback: UiDomainApi<TaskRollbackDomainService>
  }
}
