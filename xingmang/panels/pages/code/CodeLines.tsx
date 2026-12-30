import { Fragment, memo } from 'react'
import { classNames } from '../../ui/class-names'
import { tokenizeCode } from './code-view'
import type { CodeLine } from './types'

const signs = { context: '', added: '+', removed: '-' } as const
const spoken = { context: undefined, added: '新增', removed: '删除' } as const

/** 一行一行的代码：行号、增减、内容。 */
export const CodeLines = memo(function CodeLines({ lines }: { lines: ReadonlyArray<CodeLine> }) {
  return (
    <div className="code-lines">
      {lines.map(({ kind, number, text, hunkStart }, index) => (
        <Fragment key={index}>
          {hunkStart && <div className="code-hunk-separator" role="separator" aria-label="下一处改动"><span>下一处改动</span></div>}
          <div className={classNames('code-line', kind)}>
            <i>{number}</i><u aria-label={spoken[kind]}>{signs[kind]}</u>
            <span>{tokenizeCode(text).map((token, position) => token.kind === 'plain' ? token.text : <em key={position} className={token.kind}>{token.text}</em>)}</span>
          </div>
        </Fragment>
      ))}
    </div>
  )
})
