import { useRef, useState, type FormEvent } from 'react'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Field } from '../../ui/Field'
import { readServerConnection } from './plugins-state'
import type { ServerConnection } from './types'

export const connectServerTitle = '连接外部服务（MCP）'

interface ConnectServerDialogProps {
  /** 成功回 null，没加上回一句给客户看的话，弹窗留着让客户改。 */
  onConnect(connection: ServerConnection): Promise<string | null>
  onClose(): void
}

export function ConnectServerDialog({ onConnect, onClose }: ConnectServerDialogProps) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<{ field: 'name' | 'url'; message: string } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inFlight = useRef(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (inFlight.current) return
    const connection = readServerConnection(name, url)
    if ('message' in connection) {
      setError(connection)
      return
    }
    inFlight.current = true
    setSubmitting(true)
    setError(null)
    try {
      const problem = await onConnect(connection)
      if (problem === null) onClose()
      else setError({ field: 'url', message: problem })
    } catch {
      setError({ field: 'url', message: '没有收到结果，请先在“我的”里查看是否已连接' })
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  return (
    <Dialog label={connectServerTitle} width={480} className="plugins-connect" onClose={submitting ? undefined : onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <h2>{connectServerTitle}</h2>
        <Field icon="tag" label="名称" data-autofocus autoComplete="off" spellCheck={false} maxLength={64} placeholder="例如 my-docs" readOnly={submitting} value={name} error={error?.field === 'name' ? error.message : undefined} onValueChange={(value) => { setName(value); setError(null) }} />
        <Field icon="link" label="服务地址" autoComplete="off" spellCheck={false} inputMode="url" placeholder="https://" readOnly={submitting} value={url} error={error?.field === 'url' ? error.message : undefined} onValueChange={(value) => { setUrl(value); setError(null) }} />
        <p>地址由服务的提供方给出，请只连接您信任的服务。</p>
        <div className="xm-dialog-actions">
          <Button disabled={submitting} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={submitting}>{submitting ? '正在连接' : '连接'}</Button>
        </div>
      </form>
    </Dialog>
  )
}
