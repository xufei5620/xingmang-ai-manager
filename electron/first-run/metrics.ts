export type FirstRunMilestone =
  | 'login_succeeded'
  | 'home_input_ready'
  | 'default_tool_ready'
  | 'first_send_clicked'
  | 'first_reply_delta'
  | 'first_reply_completed'

export interface FirstRunMetrics {
  /** 换账号或重新登录时从头量。 */
  begin(): void
  mark(milestone: FirstRunMilestone): void
}

/**
 * 量「登录到第一句回复」要多久（docs/1.0/16-first-run.md §9）。只写本机日志，只有步骤名和毫秒数，
 * 不带账号、文字、文件名。每一步只记第一次。
 */
export function createFirstRunMetrics(options: {
  now: () => number
  log: (event: string, message: string, detail: Record<string, number>) => void
}): FirstRunMetrics {
  let marks = new Map<FirstRunMilestone, number>()

  function mark(milestone: FirstRunMilestone): void {
    if (marks.has(milestone) || (milestone !== 'login_succeeded' && !marks.has('login_succeeded'))) return
    const at = options.now()
    marks.set(milestone, at)
    const start = marks.get('login_succeeded') ?? at
    const detail: Record<string, number> = { elapsedMs: Math.round(at - start) }
    if (milestone === 'first_reply_completed') {
      const home = marks.get('home_input_ready') ?? start
      const ready = marks.get('default_tool_ready') ?? home
      const sent = marks.get('first_send_clicked') ?? ready
      detail.systemMs = Math.round((home - start) + Math.max(0, ready - sent) + (at - Math.max(sent, ready)))
    }
    options.log(`first_run.${milestone}`, '第一次打开的耗时', detail)
  }

  return {
    begin() {
      marks = new Map()
      mark('login_succeeded')
    },
    mark,
  }
}
