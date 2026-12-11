import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Keyboard, X } from 'lucide-react'

export interface ShortcutsModalProps {
  open: boolean
  onClose: () => void
}

interface ShortcutItem {
  keys: string[]
  desc: string
}

interface ShortcutGroup {
  title: string
  items: ShortcutItem[]
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '走带与播放控制',
    items: [
      { keys: ['Space'], desc: '播放 / 暂停（态 0 自动浮出悬浮监视器）' },
      { keys: ['J'], desc: '倒放预览（连按提速 -1x → -2x）' },
      { keys: ['K'], desc: '立即暂停并恢复 1x 正常倍速' },
      { keys: ['L'], desc: '正向播放（连按提速 1x → 1.5x → 2x）' },
      { keys: ['←', '→'], desc: '播放头精确微调 ±0.1s' },
      { keys: ['Shift', '←/→'], desc: '播放头大幅跳转 ±1.0s' },
    ],
  },
  {
    title: '时间轴专业剪辑',
    items: [
      { keys: ['V'], desc: '切换至选择与拖边裁剪工具' },
      { keys: ['C'], desc: '切刀工具 / 在播放头位置一刀切开片段' },
      { keys: ['S'], desc: '开启 / 关闭磁吸边缘对齐' },
      { keys: ['Delete'], desc: '从轨道移除当前选中片段（画布保留原节点）' },
      { keys: ['双击字幕'], desc: '在字幕轨原地直接改词并实时同步画面' },
    ],
  },
  {
    title: '历史记录与工作区视图',
    items: [
      { keys: ['Ctrl', 'Z'], desc: '撤销上一步剪辑或画布编排操作' },
      { keys: ['Ctrl', 'Shift', 'Z'], desc: '重做已撤销的操作' },
      { keys: ['Tab'], desc: '循环切换：画布专注 / 共屏精剪 / 全屏多轨' },
      { keys: ['?'], desc: '打开或收起本快捷键速查卡' },
      { keys: ['Esc'], desc: '关闭当前弹窗、气泡或退出编辑态' },
    ],
  },
]

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, open])

  if (!open || typeof document === 'undefined') return null

  return createPortal(
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-label="创作工坊快捷键速查"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div className="modal-head-copy">
            <div className="modal-title-row">
              <Keyboard size={16} />
              <h2>快捷键速查</h2>
              <span className="shortcuts-hint-pill">输入文字时自动静默不抢键</span>
            </div>
            <p>全套剪辑走带与三态视图操控，助你双手游走无限画布与多轨时间轴。</p>
          </div>
          <button
            type="button"
            className="icon-btn-xs"
            onClick={onClose}
            aria-label="关闭快捷键速查"
          >
            <X size={16} />
          </button>
        </div>

        <div className="shortcuts-body">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} className="shortcuts-group">
              <h3>{group.title}</h3>
              <ul className="shortcuts-list">
                {group.items.map((item) => (
                  <li key={item.desc} className="shortcuts-row">
                    <span className="shortcuts-desc">{item.desc}</span>
                    <span className="shortcuts-keys">
                      {item.keys.map((keyCap) => (
                        <kbd key={keyCap}>{keyCap}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  )
}
