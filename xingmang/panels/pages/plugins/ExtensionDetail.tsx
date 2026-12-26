import { useState } from 'react'
import { Button, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ExtensionArtwork } from './ExtensionArtwork'
import { removableInstalls } from './plugins-state'
import type { ExtensionItem } from './types'

interface ExtensionDetailProps {
  item: ExtensionItem
  onAdd(): void
  onToggle(installIds: ReadonlyArray<string>, enabled: boolean): void
  onRemove(installIds: ReadonlyArray<string>): void
  /** 点示例会带到首页输入框。没接通时示例只是给客户看的字。 */
  onUseExample?(text: string): void
  onClose(): void
}

function RemoveDialog({ item, installIds, onRemove, onClose }: { item: ExtensionItem; installIds: ReadonlyArray<string>; onRemove(): void; onClose(): void }) {
  const tools = item.installs.filter(({ id }) => installIds.includes(id)).map(({ toolName }) => toolName)
  return (
    <Dialog label={`移除“${item.name}”`} width={420} className="plugins-remove" onClose={onClose}>
      <h2>{`移除“${item.name}”？`}</h2>
      <p>{`移除后，${tools.join('、')} 将不能再使用它。`}</p>
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <Button variant="danger" onClick={onRemove}>移除</Button>
      </div>
    </Dialog>
  )
}

function addLabel(item: ExtensionItem): string {
  if (item.busy) return '正在添加'
  return item.needsFolder ? '选择文件夹并添加' : '添加'
}

export function ExtensionDetail({ item, onAdd, onToggle, onRemove, onUseExample, onClose }: ExtensionDetailProps) {
  const [removing, setRemoving] = useState<ReadonlyArray<string> | null>(null)
  const added = item.installs.length > 0
  const removable = removableInstalls(item)
  // 只有一份、也没有别的可说时不列，跟界面稿一样只写“已添加”。
  const listInstalls = item.installs.length > 1 || item.installs.some(({ note, enabled }) => note !== undefined || !enabled)

  return (
    <Dialog label={item.name} width={660} topPercent={16.67} className="plugins-detail" closeOnScrim onClose={onClose}>
      <button type="button" className="plugins-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
      <header>
        <ExtensionArtwork art={item.art} size={74} />
        <div><h1>{item.name}</h1><span>{item.summary}</span>{item.publisher && <small>{item.publisher}</small>}</div>
      </header>
      {item.abilities.length > 0 && (
        <>
          <h2>支持的功能</h2>
          <ul>{item.abilities.map((text) => <li key={text}><Icon name="check" size={17} />{text}</li>)}</ul>
        </>
      )}
      {item.examples.length > 0 && (
        <>
          <h2 className="examples">示例</h2>
          <div className="plugins-examples">
            {item.examples.map((text) => onUseExample
              ? <button key={text} type="button" onClick={() => onUseExample(text)}><span>{text}</span><Icon name="arrow-up-right" size={17} /></button>
              : <p key={text}>{text}</p>)}
          </div>
        </>
      )}
      {listInstalls && (
        <>
          <h2>已添加到</h2>
          <div className="plugins-installs">
            {item.installs.map((install) => (
              <div key={install.id}>
                <span><b>{install.toolName}</b>{install.note && <small>{install.note}</small>}</span>
                {install.canRemove && item.installs.length > 1 && <Button variant="quiet" small disabled={item.busy} aria-label={`从 ${install.toolName} 中移除`} onClick={() => setRemoving([install.id])}>移除</Button>}
                {install.canToggle && !item.busy && <Switch checked={install.enabled} label={`在 ${install.toolName} 中使用 ${item.name}`} onChange={(enabled) => onToggle([install.id], enabled)} />}
              </div>
            ))}
          </div>
        </>
      )}
      {!added && item.caution && <><h2>添加前请留意</h2><p className="plugins-caution">{item.caution}</p></>}
      <footer>
        {added && <span className="plugins-added"><Icon name="circle-check" size={18} />已添加</span>}
        <span className="xm-spacer" />
        {added && removable.length > 0 && <Button className="remove" disabled={item.busy} onClick={() => setRemoving(removable)}>{removable.length > 1 ? '全部移除' : '移除'}</Button>}
        {!added && item.addsTo.length === 0 && <span className="plugins-unavailable">请先在“AI 智能体”中安装能使用它的工具</span>}
        {!added && item.addsTo.length > 0 && <Button variant="primary" className="add" disabled={item.busy} onClick={onAdd}>{addLabel(item)}</Button>}
      </footer>
      {removing && <RemoveDialog item={item} installIds={removing} onClose={() => setRemoving(null)} onRemove={() => { setRemoving(null); onRemove(removing) }} />}
    </Dialog>
  )
}
