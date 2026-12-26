/**
 * 运行环境装好了、还差重启一次电脑：装完返回 3010 时记下，星芒开着就一直在。客户关掉提示以后
 * 接着装工具会失败，所以界面随时要能问到。
 *
 * 故意不落盘：重启电脑时星芒也跟着关了，下次打开自然是空的；写进文件反而分不清「电脑重启过」和
 * 「只是把星芒关了又开」，会一直错报。
 */
export interface RuntimeRestartState {
  readonly pending: () => boolean
  mark(): void
  subscribe(listener: () => void): () => void
}

export function createRuntimeRestartState(): RuntimeRestartState {
  let pending = false
  const listeners = new Set<() => void>()
  return {
    pending: () => pending,
    mark() {
      if (pending) return
      pending = true
      for (const listener of [...listeners]) {
        // 安装已经成了，提示那边出错不能把它变成安装失败。
        try { listener() } catch { /* the reminder is only a reminder */ }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 整个软件只有一份：装运行环境的地方记，1.0 界面那边读。 */
export const runtimeRestartState = createRuntimeRestartState()
