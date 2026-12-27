import type { Input } from 'electron'
import type { WorkShortcut } from './ui-bridge/core/works-contract'

type KeyInput = Pick<Input, 'type' | 'key' | 'control' | 'meta' | 'alt' | 'shift' | 'isComposing'>

/**
 * 作品单独一层，光标在里面时按键到不了主界面，所以由主程序认出星芒自己的这几个，别的照旧归网页。
 * 新建对话不在里面：在网页里打字的人按到它会被带走。跟主界面的同一套按法，见 AppShell 和 host/shortcuts.ts。
 */
export function readWorkShortcut(input: KeyInput, platform: NodeJS.Platform): WorkShortcut | null {
  // 用输入法选字时，按键归输入法。
  if (input.type !== 'keyDown' || input.isComposing || input.shift) return null
  const macos = platform === 'darwin'
  const held = [input.control && 'control', input.meta && 'meta', input.alt && 'alt'].filter(Boolean).join('+')
  if (held === '') return input.key === 'F1' ? 'help' : null
  if (held === (macos ? 'meta' : 'control')) {
    if (input.key === ',') return 'settings'
    if (input.key.toLowerCase() === 'k') return 'search'
    return macos && input.key === '[' ? 'back' : null
  }
  return !macos && held === 'alt' && input.key === 'ArrowLeft' ? 'back' : null
}
