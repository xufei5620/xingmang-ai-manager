interface RowMessageProps {
  text: string
  error?: boolean
  onRecharge?: () => void
}

// Keep the action accessible even when a long explanation is collapsed.
export function RowMessage({ text, error, onRecharge }: RowMessageProps) {
  const chars = Array.from(text)
  return <div className="xm-desktop-message" role={error ? 'alert' : 'status'} data-error={error}>
    {chars.length > 36 ? <details key={text} className="xm-row-details">
      <summary>
        <span className="xm-row-preview">{chars.slice(0, 26).join('')}…</span>
        <span className="xm-row-expand">展开详情</span>
        <span className="xm-row-collapse">收起详情</span>
      </summary>
      {text}
    </details> : <span>{text}</span>}
    {onRecharge && <button type="button" data-variant="outline" onClick={onRecharge}>去充值</button>}
  </div>
}
