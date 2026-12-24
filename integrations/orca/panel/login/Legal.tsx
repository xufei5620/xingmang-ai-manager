import * as React from 'react'
import ReactMarkdown from 'react-markdown'
import type { LegalDocumentKind, XingmangApi } from '../../../../electron/ipc-contract'

export function Legal({ api, kind, onBack }: {
  api: Pick<XingmangApi, 'getLegalDocument'>
  kind: LegalDocumentKind
  onBack: () => void
}) {
  const [markdown, setMarkdown] = React.useState<string | null>(null)
  const [retry, setRetry] = React.useState(0)

  React.useEffect(() => {
    let current = true
    setMarkdown(null)
    // The historical backend has no legal-document endpoint. The original
    // client uses the same service agreement for both account sources.
    async function load() {
      try {
        const document = await api.getLegalDocument(kind, 'solov')
        if (current) setMarkdown(document.kind === kind ? document.markdown.trim() : '')
      } catch {
        if (current) setMarkdown('')
      }
    }
    void load()
    return () => { current = false }
  }, [api, kind, retry])

  return <div className="xm-login-document" data-testid="legal-document-dialog">
    <div className="xm-login-heading">
      <h2>{kind === 'user-agreement' ? '用户协议' : '隐私政策'}</h2>
      <button type="button" className="xm-login-link" onClick={onBack} autoFocus data-testid="legal-document-close">返回</button>
    </div>
    {markdown === null ? <p role="status">正在读取文档…</p>
      : !markdown ? <div className="xm-login-notice" role="alert">
        暂时无法读取文档。
        <button type="button" className="xm-login-link" onClick={() => setRetry((n) => n + 1)}>重新读取</button>
      </div>
      : <article className="scrollbar-sleek" tabIndex={0}>
        <ReactMarkdown skipHtml components={{
          img: ({ alt }) => <span>{alt ?? ''}</span>,
          a: ({ children }) => <span>{children}</span>,
        }}>{markdown}</ReactMarkdown>
      </article>}
  </div>
}
