import { useEffect, useId, useRef, useState } from 'react'
import { Icon } from './Icon'
import './problem-code.css'

// 编号由主进程按共用表生成。界面不解析报错，也不把夹在编号旁边的内容带进剪贴板。
function isShortCode(code: string): boolean {
  if (code.length > 16 || code.includes('-oc-')) return false
  if (/^P0[12]-/.test(code)) return !code.includes('-app-') && /^P0[12]-[a-z]{2,3}-[a-z]{2}-[a-z]{2,5}$/.test(code)
  return /^P(?:0[3-9]|1[0-7])-[a-z]{2,3}-[a-z]{2,5}$/.test(code)
}

function CopyCode({ code }: { code: string }) {
  const codeId = useId()
  const codeText = useRef<HTMLSpanElement>(null)
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    if (state !== 'copied') return
    const timer = window.setTimeout(() => setState('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [state])

  async function copy() {
    if (state === 'copying') return
    setState('copying')
    try {
      await navigator.clipboard.writeText(code)
      setState('copied')
    } catch {
      setState('failed')
      // 用键盘或点图标时，浏览器不会选中编号。等待期间焦点移走了就不再改选区。
      const text = codeText.current
      if (text && text.parentElement === document.activeElement) window.getSelection()?.selectAllChildren(text)
    }
  }

  return (
    <span className="xm-problem-code">
      <button type="button" aria-label="复制问题编号" aria-describedby={codeId} title="复制问题编号" onClick={() => void copy()}>
        <span id={codeId} ref={codeText}>{code}</span>
        <Icon name={state === 'copied' ? 'check' : 'copy'} size={14} />
      </button>
      <span role="status">{state === 'failed' ? '复制失败，请手动复制' : state === 'copied' ? '已复制' : null}</span>
    </span>
  )
}

export function ProblemCode({ code }: { code?: string }) {
  // 换了一条错误，即使上一次复制还没回来，也不沿用它的结果。
  return typeof code === 'string' && isShortCode(code) ? <CopyCode key={code} code={code} /> : null
}
