import { useLayoutEffect, useRef, type MouseEvent } from 'react'
import { Icon } from '../../ui/Icon'
import { useMoved, useSubmitOnceShown } from '../canvas/use-submit-once'
import { isClickSettled } from '../desktop-control/operation-state'

interface SendButtonProps {
  title: string
  disabled: boolean
  onSend(): void
}

interface StopButtonProps {
  label: string
  disabled?: boolean
  onStop(): void
}

interface SendOrStopButtonProps {
  send: SendButtonProps
  /** 给了就显示「停止」。 */
  stop?: StopButtonProps
}

function SendButton({ title, disabled, replaces, onSend }: SendButtonProps & { replaces: boolean }) {
  const once = useSubmitOnceShown({ replaces })
  return <button type="button" className="composer-send" title={title} aria-label="发送" disabled={disabled} aria-disabled={!once.ready || undefined} onClick={(event) => once.submit(event, onSend)}><Icon name="arrow-up" size={19} /></button>
}

function StopButton({ label, disabled, onStop }: StopButtonProps) {
  const shownAt = useRef(Number.POSITIVE_INFINITY)
  useLayoutEffect(() => { shownAt.current = performance.now() }, [])

  // 按手点下去的时候算：电脑卡住时点的几下会排着队一起到。
  function stop({ timeStamp }: MouseEvent) {
    if (isClickSettled(shownAt.current, timeStamp)) onStop()
  }

  return <button type="button" className="composer-send" title={label} aria-label={label} disabled={disabled} onClick={stop}><i className="conversation-stop-mark" /></button>
}

/**
 * 输入框右下角那一个位置，做着的时候是「停止」，停了是「发送」。连点时第二下会落在刚换上来的那个上面：
 * 停一下就把写到一半的下一句发出去、扣了费；发一句又马上被自己停掉。所以两个都是刚换上来的一小会儿点了不算。
 * 按回车发送不经过这里，写好就能发。
 */
export function SendOrStopButton({ send, stop }: SendOrStopButtonProps) {
  const swapped = useMoved(stop ? 'stop' : 'send')
  return stop ? <StopButton key="stop" {...stop} /> : <SendButton key="send" {...send} replaces={swapped} />
}
