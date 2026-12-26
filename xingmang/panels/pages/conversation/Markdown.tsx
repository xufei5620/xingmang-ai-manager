import { createContext, memo, useContext, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { closeUnfinished, splitMarkdown } from './markdown-chunks'
import './markdown.css'

export interface MarkdownActions {
  /** 只会收到 http 和 https 的网址，由主进程在浏览器里打开。 */
  onOpenLink(url: string): void
  onCopy(text: string, kind: 'text' | 'table'): void
}

interface MarkdownSettings extends MarkdownActions {
  collapseLongCode: boolean
}

interface MarkdownProps extends MarkdownActions {
  text: string
  streaming?: boolean
}

type HastNode = NonNullable<ExtraProps['node']>
type HastChild = HastNode['children'][number]

const longCodeLines = 24
const plugins = [remarkGfm]
const SettingsContext = createContext<MarkdownSettings>({ collapseLongCode: false, onOpenLink: () => undefined, onCopy: () => undefined })

function webUrl(value: string | undefined): URL | undefined {
  if (!value || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return undefined
  return new URL(value)
}

function keepWebUrl(value: string): string {
  return webUrl(value) ? value : ''
}

function readText(node: HastChild | HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value
  return 'children' in node ? node.children.map(readText).join('') : ''
}

function findRows(node: HastNode): ReadonlyArray<HastNode> {
  return node.children.flatMap((child) => child.type !== 'element' ? [] : child.tagName === 'tr' ? [child] : findRows(child))
}

/** 一格一格粘进 Excel：制表符隔开，格子里自己的换行和制表符换成空格。以“=”这类开头的会被当成公式，前面加一个撇号。 */
function tableText(node: HastNode): string {
  return findRows(node).map((row) => row.children.flatMap((cell) => {
    if (cell.type !== 'element') return []
    const text = readText(cell).replace(/\s+/g, ' ').trim()
    return [/^[=@]|^[+-](?=.)(?![\d.,]+%?$)/.test(text) ? `'${text}` : text]
  }).join('\t')).join('\n')
}

function CodeBlock({ node }: ExtraProps) {
  const { collapseLongCode, onCopy } = useContext(SettingsContext)
  const [expanded, setExpanded] = useState(false)
  const code = node?.children.find((child) => child.type === 'element')
  const text = readText(code).replace(/\n$/, '')
  const classes = code?.type === 'element' ? code.properties.className : undefined
  const language = Array.isArray(classes) ? String(classes[0] ?? '').replace(/^language-/, '') : ''
  const lineCount = text.split('\n').length
  const long = collapseLongCode && lineCount > longCodeLines
  return (
    <div className={classNames('markdown-code', long && !expanded && 'collapsed')}>
      <div className="markdown-code-title">
        <span>{language || '代码'}</span>
        <Button variant="quiet" onClick={() => onCopy(text, 'text')}><Icon name="copy" size={15} />复制</Button>
      </div>
      <pre tabIndex={0} aria-label={language ? `${language} 代码` : '代码'}><code>{text}</code></pre>
      {long && (
        <button type="button" className="markdown-code-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : `展开全部 ${lineCount} 行`}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={15} />
        </button>
      )}
    </div>
  )
}

function Table({ node, children }: ExtraProps & { children?: ReactNode }) {
  const { onCopy } = useContext(SettingsContext)
  return (
    <div className="markdown-table">
      <div className="markdown-table-view" tabIndex={0} role="group" aria-label="表格"><table>{children}</table></div>
      <IconButton icon="copy" iconSize={15} label="复制表格" onClick={() => node && onCopy(tableText(node), 'table')} />
    </div>
  )
}

function Link({ href, children }: { href?: string; children?: ReactNode }) {
  const { onOpenLink } = useContext(SettingsContext)
  const url = webUrl(href)
  if (!url) return <span>{children}</span>
  function open(event: MouseEvent) {
    event.preventDefault()
    if (url) onOpenLink(url.href)
  }
  return <a href={url.href} title={url.href.replace(/^https:\/\//, '')} draggable={false} onClick={open} onAuxClick={open}>{children}</a>
}

/** 外面的图片一加载，对方就知道客户在看，所以不自动加载。 */
function RemoteImage({ src, alt }: { src?: unknown; alt?: string }) {
  const { onOpenLink } = useContext(SettingsContext)
  const url = webUrl(typeof src === 'string' ? src : undefined)
  return (
    <span className="markdown-image">
      <Icon name="image-off" size={18} />
      <span className="xm-spacer"><b>{alt || '图片'}</b><small>{url ? `来自 ${url.host}，未加载` : '未加载'}</small></span>
      {url && <Button onClick={() => onOpenLink(url.href)}>查看</Button>}
    </span>
  )
}

const components: Components = {
  pre: CodeBlock,
  table: Table,
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  img: ({ src, alt }) => <RemoteImage src={src} alt={alt} />,
  input: ({ checked }) => <input type="checkbox" checked={Boolean(checked)} disabled readOnly aria-label={checked ? '已完成' : '未完成'} />,
  h4: ({ children }) => <h3>{children}</h3>,
  h5: ({ children }) => <h3>{children}</h3>,
  h6: ({ children }) => <h3>{children}</h3>,
}

const Chunk = memo(function Chunk({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={plugins} components={components} urlTransform={keepWebUrl}>{text}</ReactMarkdown>
})

/** AI 写的文字。HTML 和公式当普通文字显示，不解析。 */
export const Markdown = memo(function Markdown({ text, streaming = false, onOpenLink, onCopy }: MarkdownProps) {
  // 很长的代码先收起。看着它一个字一个字写出来的不收，不然刚写完页面就突然变短。
  const [watched, setWatched] = useState(streaming)
  if (streaming && !watched) setWatched(true)
  const collapseLongCode = !watched
  const settings = useMemo(() => ({ collapseLongCode, onOpenLink, onCopy }), [collapseLongCode, onOpenLink, onCopy])
  const chunks = useMemo(() => {
    const split = splitMarkdown(text)
    return streaming ? split.map((chunk, index) => index === split.length - 1 ? closeUnfinished(chunk) : chunk) : split
  }, [streaming, text])
  return (
    <SettingsContext value={settings}>
      <div className={classNames('markdown', streaming && 'streaming')}>
        {chunks.map((chunk, index) => <Chunk key={index} text={chunk} />)}
      </div>
    </SettingsContext>
  )
})
