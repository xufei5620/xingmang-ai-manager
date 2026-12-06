export const sessionEndedNotice = '当前登录已结束，请重新登录。'

export interface PasswordChangeLogoutHandle {
  /** 本次改密进行期间是否已经收到了主进程发来的登出广播。 */
  sessionEnded(): boolean
  /** 历史账号改密已成功但登出广播晚一步到达时，为随后到达的那一次广播保留免告警标记。 */
  expectDelayedLogout(): void
  /** 结束本次改密的在途登记。 */
  finish(): void
}

export interface VoluntaryLogoutTracker {
  runLogout<T>(work: () => Promise<T>): Promise<T>
  beginPasswordChange(): PasswordChangeLogoutHandle
  consumeExpectedLogout(): boolean
  resetDelayedLogout(): void
}

/**
 * 区分「客户自己触发的登出」（点退出登录、历史账号修改密码后自动失效）与「会话在外部被结束」。
 * 主进程结束会话的事件往往早于（也偶有略晚于）对应 IPC 调用返回，集中在此记一笔，避免把改密重登误报成异常掉线。
 */
export function createVoluntaryLogoutTracker(): VoluntaryLogoutTracker {
  let logoutCount = 0
  const passwordChanges = new Set<{ ended: boolean }>()
  let delayedPasswordLogout = false

  async function runLogout<T>(work: () => Promise<T>): Promise<T> {
    logoutCount += 1
    try {
      return await work()
    } finally {
      logoutCount = Math.max(0, logoutCount - 1)
    }
  }

  function beginPasswordChange(): PasswordChangeLogoutHandle {
    const entry = { ended: false }
    passwordChanges.add(entry)
    return {
      sessionEnded() {
        return entry.ended
      },
      expectDelayedLogout() {
        delayedPasswordLogout = true
      },
      finish() {
        passwordChanges.delete(entry)
      },
    }
  }

  function consumeExpectedLogout(): boolean {
    let expected = logoutCount > 0
    if (passwordChanges.size > 0) {
      for (const entry of passwordChanges) entry.ended = true
      expected = true
    }
    if (delayedPasswordLogout) {
      delayedPasswordLogout = false
      expected = true
    }
    return expected
  }

  function resetDelayedLogout(): void {
    delayedPasswordLogout = false
  }

  return {
    runLogout,
    beginPasswordChange,
    consumeExpectedLogout,
    resetDelayedLogout,
  }
}

export const voluntaryLogoutTracker = createVoluntaryLogoutTracker()
