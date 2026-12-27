/** Electron 的 `globalShortcut`，用例里换成假的。 */
export interface ShortcutRegistry {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
  isRegistered(accelerator: string): boolean
}

const escapeKey = 'Escape'

/**
 * 操控期间占住 Esc，按一下就停。占不上给 null：别的软件先占了，或者系统不给，这时不许开始操控。
 * 回来的函数用来放开，叫几次都行。
 */
export function holdEscapeKey(shortcuts: ShortcutRegistry, onPress: () => void): (() => void) | null {
  // 已经被我们自己占着：再注册一次会把前一个的回调换掉，两边都以为自己拿着。
  if (shortcuts.isRegistered(escapeKey)) return null
  let held = true
  let registered: boolean
  try {
    registered = shortcuts.register(escapeKey, () => { if (held) onPress() })
  } catch {
    registered = false
  }
  if (!registered) return null
  return () => {
    if (!held) return
    held = false
    shortcuts.unregister(escapeKey)
  }
}
