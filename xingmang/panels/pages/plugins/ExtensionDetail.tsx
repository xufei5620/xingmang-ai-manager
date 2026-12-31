import { useEffect, useRef, useState } from 'react'
import { Button, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ExtensionArtwork } from './ExtensionArtwork'
import { addLabel, homePluginUse, homeSkillUse, installStatus, reasonToLook, removableInstalls } from './plugins-state'
import type { ExtensionItem } from './types'

interface ExtensionDetailProps {
  item: ExtensionItem
  incomplete: boolean
  refreshing?: boolean
  onReload(): void
  onAdd(): void
  onToggle(installIds: ReadonlyArray<string>, enabled: boolean): void
  onRemove(installIds: ReadonlyArray<string>): void
  /** 点示例会带到首页输入框。没接通时示例只是给客户看的字。 */
  onUseExample?(text: string): void
  /** 去装工具的那一页。没开放时不给按钮。 */
  onOpenAgents?(): void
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

export function ExtensionDetail({ item, incomplete, refreshing, onReload, onAdd, onToggle, onRemove, onUseExample, onOpenAgents, onClose }: ExtensionDetailProps) {
  const [removing, setRemoving] = useState<ReadonlyArray<string> | null>(null)
  const close = useRef<HTMLButtonElement>(null)
  // 点过的“添加”“移除”会从弹窗里消失，光标跟着没了，Esc 就关不掉弹窗。这时把它放回关闭按钮上。
  useEffect(() => {
    if (document.activeElement === document.body) close.current?.focus({ preventScroll: true })
  })
  const added = item.installs.length > 0
  const removable = removableInstalls(item)
  const canAdd = item.addsTo.length > 0

  return (
    <Dialog label={item.name} width={660} topPercent={16.67} className="plugins-detail" closeOnScrim onClose={onClose}>
      <button ref={close} type="button" className="plugins-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
      <header>
        <ExtensionArtwork art={item.art} size={74} />
        <div><h1>{item.name}</h1><span>{item.summary}</span>{item.publisher && <small>{item.publisher}</small>}</div>
      </header>
      <h2>在哪里使用</h2>
      <p className="plugins-caution">{item.kind === 'skill' ? homeSkillUse : homePluginUse}</p>
      {canAdd && <p className="plugins-caution">{`将添加到 ${item.addsTo.join('、')}`}</p>}
      {item.abilities.length > 0 && (
        <>
          <h2>支持的功能</h2>
          <ul>{item.abilities.map((text) => <li key={text}><Icon name="check" size={17} />{text}</li>)}</ul>
        </>
      )}
      {item.examples.length > 0 && (
        <>
          <h2 className="plugins-examples-title">示例</h2>
          <div className="plugins-examples">
            {item.examples.map((text) => onUseExample
              ? <button key={text} type="button" onClick={() => onUseExample(text)}><span>{text}</span><Icon name="arrow-up-right" size={17} /></button>
              : <p key={text}>{text}</p>)}
          </div>
        </>
      )}
      {added && (
        <>
          <h2>已添加到</h2>
          <div className="plugins-installs">
            {item.installs.map((install) => (
              <div key={install.id}>
                <span>
                  <b>{install.toolName}</b>
                  <small>{installStatus(install)}</small>
                  {install.note && install.note !== '未安装' && <small>{install.note}</small>}
                </span>
                {install.canRemove && item.installs.length > 1 && <Button variant="quiet" small disabled={item.busy} aria-label={`从 ${install.toolName} 中移除`} onClick={() => setRemoving([install.id])}>移除</Button>}
                {install.canToggle && !item.busy && <Switch checked={install.enabled} label={`在 ${install.toolName} 中使用 ${item.name}`} onChange={(enabled) => onToggle([install.id], enabled)} />}
              </div>
            ))}
          </div>
        </>
      )}
      {(!added || canAdd || incomplete) && item.caution && <><h2>{canAdd ? '添加前请留意' : '请留意'}</h2><p className="plugins-caution">{item.caution}</p></>}
      <footer>
        {added && <span className="plugins-added"><Icon name="circle-check" size={18} />已添加</span>}
        <span className="xm-spacer" />
        {added && removable.length > 0 && <Button className="plugins-remove-button" disabled={item.busy} onClick={() => setRemoving(removable)}>{removable.length > 1 ? '全部移除' : '移除'}</Button>}
        {!added && !canAdd && (
          <>
            <span className="plugins-unavailable">{reasonToLook(item, incomplete)}</span>
            {incomplete && <Button disabled={refreshing} aria-busy={refreshing} onClick={onReload}>{refreshing ? '正在读取' : '重新读取'}</Button>}
            {onOpenAgents && <Button variant={incomplete ? 'plain' : 'primary'} className="plugins-add-button" onClick={onOpenAgents}>{incomplete ? '检查工具' : '去安装'}</Button>}
          </>
        )}
        {canAdd && <Button variant="primary" className="plugins-add-button" disabled={item.busy} onClick={() => { close.current?.focus({ preventScroll: true }); onAdd() }}>{addLabel(item)}</Button>}
      </footer>
      {removing && <RemoveDialog item={item} installIds={removing} onClose={() => setRemoving(null)} onRemove={() => { setRemoving(null); onRemove(removing) }} />}
    </Dialog>
  )
}
