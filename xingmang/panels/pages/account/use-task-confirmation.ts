import { useState } from 'react'
import { useSubmitOnceSettled } from '../../ui/use-submit-once'
import { useSettingsAction } from '../settings/use-settings-action'

export interface TaskWarning {
  readonly runningTaskCount: number
  readonly runningTaskWarning?: string
  readonly draftWarning?: string
}

export interface TaskConfirmation extends TaskWarning {
  /** 预览页没有宿主，只展示传进来的提示。 */
  recheckTasks?(): Promise<TaskWarning | null>
}

export const taskReadFailure = '暂时无法确认哪些任务正在进行，请稍后重试。'

export function useTaskConfirmation(initial: TaskConfirmation) {
  const [updated, setUpdated] = useState<TaskWarning>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const shown = updated ?? initial
  // 安装、待回执的首句、正在回答的对话都可能只有一项。原按钮留在原位，换了提示也要留时间看清。
  const { ready } = useSubmitOnceSettled(`${shown.runningTaskCount}:${shown.runningTaskWarning ?? ''}:${shown.draftWarning ?? ''}`, 500)

  async function confirm(proceed: () => void) {
    const { recheckTasks } = initial
    if (!recheckTasks) return proceed()
    let changed: TaskWarning | undefined
    const result = await run(async () => {
      const next = await recheckTasks()
      if (!next) return { ok: false, message: taskReadFailure }
      if (next.runningTaskCount !== shown.runningTaskCount || next.runningTaskWarning !== shown.runningTaskWarning ||
        next.draftWarning !== shown.draftWarning) changed = next
      return { ok: true }
    })
    // 取消、关框或换人后 run 不再交回结果，不能在等待复查的回调里直接退出。
    if (!result) return
    if (!result.ok) return setFailure(result.message)
    setFailure(undefined)
    if (changed) return setUpdated(changed)
    proceed()
  }

  return { shown, changed: !!updated, failure, disabled: pending || !ready, confirm }
}
