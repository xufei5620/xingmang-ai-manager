import type { ChatDomainEvent, ChatMessageRecord } from '../../../core/chat-contract'

/** 工具只说结束、没交回正文或文件时，旧内容不能替它消除蓝点。 */
export function deliversReply(event: ChatDomainEvent): boolean {
  if (event.type !== 'turn-completed') return false
  const { message, turnId, fileChanges = message.fileChanges } = event
  return message.turnId === turnId && message.role === 'assistant' && message.status === 'completed'
    && (message.content.trim() !== '' || (fileChanges?.turnId === turnId && fileChanges.items.length > 0))
}

/** 回答很长时，开头进了窗口也不能算看过。只认这一轮末尾的时间。 */
export function watchReplyEnd({ turnId, messageId }: ChatMessageRecord, onSeen: () => void) {
  const end = document.querySelector<HTMLElement>(`.conversation-view [data-turn="${CSS.escape(turnId)}"] [data-reply-end="${CSS.escape(messageId)}"]`)
  if (!end) return
  const overlays = end.closest('.xm-app')?.querySelector('.xm-overlay-root')
  let stopped = false
  let visible = false

  function check() {
    if (stopped || !visible || !end?.isConnected || end.closest('[inert], [hidden]')) return
    // 弹层盖在正文上时，滚动区和结尾的位置都可能没变。
    if (overlays?.querySelector('.xm-dialog-layer, .xm-popover')) return
    const { left, top, width, height } = end.getBoundingClientRect()
    if (!width || !height || document.elementFromPoint(left + width / 2, top + height / 2) !== end) return
    stop()
    onSeen()
  }

  const intersection = new IntersectionObserver(entries => {
    visible = entries.at(-1)?.intersectionRatio === 1
    check()
  }, { threshold: 1 })
  const cover = new MutationObserver(check)
  function stop() {
    stopped = true
    intersection.disconnect()
    cover.disconnect()
  }
  intersection.observe(end)
  if (overlays) cover.observe(overlays, { childList: true, subtree: true })
  return stop
}
