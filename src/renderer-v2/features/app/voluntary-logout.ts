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
  startLogin(): void
}

/**
 * 分清「客户自己结束的登录」（点退出登录、历史账号改完密码当场退出）和「登录被结束了」。主进程退完就广播
 * 会话变化，还要做完收尾才回话，所以广播总比这次调用的返回先到（#1098），光看广播分不出是谁结束的。
 * 自己结束的那段时间在这里记一笔，外壳看到记号就不说「当前登录已结束」；广播万一晚到，改密码成功后
 * 再留一次记号给它。改密码在个人中心深处，外壳在最外层，所以记号放在这一个模块里，不一层层往下传。
 */
export function createVoluntaryLogoutTracker(): VoluntaryLogoutTracker {
  const logouts = new Set<symbol>()
  const passwordChanges = new Set<{ ended: boolean }>()
  let delayedPasswordLogout = false

  async function runLogout<T>(work: () => Promise<T>): Promise<T> {
    const entry = Symbol()
    logouts.add(entry)
    try {
      return await work()
    } finally {
      logouts.delete(entry)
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
    let expected = logouts.size > 0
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

  // 新登录不能消费上一次的退出标记，老请求的 finally 也只能清掉自己的登记。
  function startLogin() {
    logouts.clear()
    for (const entry of passwordChanges) entry.ended = false
    passwordChanges.clear()
    resetDelayedLogout()
  }

  function resetDelayedLogout(): void {
    delayedPasswordLogout = false
  }

  return {
    runLogout,
    beginPasswordChange,
    consumeExpectedLogout,
    resetDelayedLogout,
    startLogin,
  }
}

export const voluntaryLogoutTracker = createVoluntaryLogoutTracker()
