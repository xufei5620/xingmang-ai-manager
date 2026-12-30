import type { CompanionCustomResult, CompanionResultBlock } from '../../../core/companion-contract'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { resolveFileLook } from './bot-state'

function Block({ block }: { block: CompanionResultBlock }) {
  switch (block.type) {
    case 'title':
      return <div className="bots-result-title"><b>{block.title}</b>{block.value !== null && <strong>{block.value}</strong>}</div>
    case 'headline':
      return (
        <div className="bots-headline">
          <div className="bots-grow"><span>{block.label}</span><strong>{block.value}</strong></div>
          {block.parts.length > 0 && <div className="bots-headline-parts">{block.parts.map(({ label, value }) => <span key={label}><small>{label}</small><b>{value}</b></span>)}</div>}
        </div>
      )
    case 'bars': {
      const largest = Math.max(...block.items.map(({ value }) => value), 0)
      return (
        <div className="bots-bars">
          {block.items.map(({ label, value, text }) => (
            <div key={label}>
              <span title={label}>{label}</span>
              <u><i style={{ width: `${largest > 0 ? Math.max(0, value) / largest * 100 : 0}%` }} /></u>
              <b>{text}</b>
            </div>
          ))}
        </div>
      )
    }
    case 'table':
      return (
        <div className="bots-table">
          <table>
            {block.columns.length > 0 && <thead><tr>{block.columns.map((column, index) => <th key={index}>{column}</th>)}</tr></thead>}
            <tbody>{block.rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )
    case 'exercises':
      return <div className="bots-exercises">{block.items.map((item, index) => <span key={index}>{item} =<i /></span>)}</div>
    case 'text':
      return <p>{block.text}</p>
  }
}

interface ResultCardProps {
  result: CompanionCustomResult
  onOpenOutput(fileId: string): void
  onPrint(): void
}

/** 自己建的 Bot 做出来的东西。只认几种格子，AI 给不了网页代码。 */
export function ResultCard({ result, onOpenOutput, onPrint }: ResultCardProps) {
  return (
    <div className="bots-card bots-result">
      {result.blocks.map((block, index) => <Block key={index} block={block} />)}
      {(result.printable || result.outputFiles.length > 0) && (
        <div className="bots-result-actions">
          {result.printable && <Button onClick={onPrint}><Icon name="printer" size={16} />打印</Button>}
          {result.outputFiles.map(({ fileId, name, unsaved }) => {
            const look = resolveFileLook(name)
            const label = unsaved ? '保存并打开表格' : look.kind === 'sheet' ? '打开表格' : '打开文件'
            return <Button key={fileId} title={name} onClick={() => onOpenOutput(fileId)}><Icon name={look.icon} size={16} />{label}</Button>
          })}
        </div>
      )}
    </div>
  )
}
