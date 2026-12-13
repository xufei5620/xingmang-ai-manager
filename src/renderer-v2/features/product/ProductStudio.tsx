import { useEffect, useState } from 'react'
import { ArrowLeft, Files, PackageCheck, Plus, Trash2, X } from 'lucide-react'
import { productLimit, roles, type Product, type Role } from '../../../../electron/product-project'
import { Button } from '../../ui'
import { PageLoading } from '../app/PageLoading'
import { Comparison, ShotStrip } from './Comparison'
import { Inspector, Preference, type Panel } from './Inspector'
import { ChargeDialog, DeleteDialog, DeliveryDialog, ReuseDialog } from './ProductDialogs'
import { approved, createProduct, delivery, lastVersion, type EditChoice } from './model'
import { useProductActions, type ProductProps } from './useProductActions'
import './product.css'

type DialogState = 'delivery' | 'delete' | 'reuse' | { item: Product; choice: EditChoice } | null

function preferredPanel(item: Product): Panel {
  if (!item.reference || !item.name.trim()) return 'facts'
  return lastVersion(item) ? 'review' : 'shoot'
}
export default function ProductStudio(props: ProductProps) {
  const [dialog, setDialog] = useState<DialogState>(null)
  const [tab, setTab] = useState<Panel | null>(null)
  const [history, setHistory] = useState<{ id: string; index: number } | null>(null)
  const studio = useProductActions(props, history?.id)
  const { store, item, sizes, work, tell, notice, choice } = studio
  const { book, saving } = store
  const latest = item && lastVersion(item)
  const busy = Boolean(work)
  useEffect(() => {
    if (!props.active) { setDialog(null); setHistory(null) }
  }, [props.active])
  // 固定进入这一款时的面板，避免先导入后输入名称时第一个字就把资料表收走。
  useEffect(() => {
    if (item) setTab(preferredPanel(item))
  }, [item?.id])
  useEffect(() => {
    setHistory(null)
    if (latest) setTab('review')
  }, [latest?.assetId, item?.shots[item.role].versions.length])
  if (!props.active) return null
  const back = <Button size="sm" variant="ghost" icon={ArrowLeft} testId="product-back" onClick={props.onBack}>返回创作</Button>
  if (!book || !item) return <section className="product-page"><div>{back}</div>
    {store.failure ? <div className="product-placeholder"><p role="alert">{store.failure}</p><Button onClick={store.reload} testId="product-reload">重新读取</Button></div> : <PageLoading />}</section>
  const panel = tab ?? preferredPanel(item)
  const full = book.items.length >= productLimit
  const versions = item.shots[item.role].versions
  const versionIndex = history && versions[history.index]?.assetId === history.id ? history.index : versions.length - 1
  const version = versions[versionIndex]
  const count = roles.filter(role => approved(item, role, sizes)).length
  const list = delivery(item, sizes)
  const show = (value: DialogState) => { tell(''); setDialog(value) }
  const close = () => setDialog(null)
  const select = (current: string, items = book.items) => {
    if (busy || !items.some(row => row.id === current)) return
    setTab(null)
    setHistory(null)
    show(null)
    void store.replace({ version: 1, current, items })
  }
  const add = (next: Product) => { if (!full) select(next.id, [next, ...book.items]) }
  const remove = () => {
    const remaining = book.items.filter(row => row.id !== item.id)
    if (!remaining.length) remaining.push(createProduct())
    select(remaining[0].id, remaining)
  }
  const setRole = (role: Role) => {
    if (busy || item.role === role) return
    const changed = { ...item, role }
    tell('')
    setHistory(null)
    setTab(preferredPanel(changed))
    void store.update(changed)
  }
  const generating = work === 'generate' || work === 'download'
  return <section className="product-page" data-testid="product-studio" aria-label="商品上新">
    <header className="product-head">
      {back}
      <h1>商品上新</h1>
      <div className="product-picker">
        <Preference testId="product-project" label="选择商品" value={item.id} disabled={busy}
          options={book.items.map((row, i) => ({ label: row.name.trim() || '未命名商品 ' + (book.items.length - i), value: row.id }))}
          onChange={value => select(value)} />
      </div>
      <Button size="sm" variant="ghost" disabled={busy || full} icon={Plus} onClick={() => add(createProduct())} testId="product-new">新建</Button>
      <Button size="sm" variant="ghost" disabled={busy || full} icon={Files} onClick={() => show('reuse')} testId="product-reuse">复用到下一款</Button>
      <Button size="sm" variant="ghost" disabled={busy} icon={Trash2} aria-label="删除项目" title="删除项目" onClick={() => show('delete')} testId="product-delete" />
      <div className="product-delivery">
        <Button size="sm" icon={PackageCheck} variant={list ? 'primary' : 'secondary'} disabled={!list || busy || saving === 'failed'}
          title="三张图都通过人工核对后，可另存文件和复制清单" testId="product-delivery" onClick={() => show('delivery')}>交付清单 {count}/3</Button>
      </div>
    </header>
    {saving === 'failed' ? <div className="product-banner" role="alert">未写入本机。请勿关闭页面，检查存储空间和登录状态后重试。
      <Button size="xs" onClick={() => void store.retrySave()?.then(saved => { if (saved) void studio.verify() })} testId="product-save-retry">重试保存</Button></div> :
      (notice || full) && <div className="product-banner" role="status" data-testid="product-notice">
        <span>{notice || '已达 ' + productLimit + ' 款上限，请删除不需要的项目后再新建。'}</span>
        {notice && <Button size="xs" variant="ghost" icon={X} aria-label="关闭提示" onClick={() => tell('')} />}
      </div>}
    <div className="product-layout">
      <div className="product-canvas">
        <ShotStrip item={item} sizes={sizes} busy={busy} generating={generating} onSelect={setRole} />
        <Comparison key={item.id + item.role + item.reference + versionIndex} item={item} version={version} sizes={sizes}
          busy={busy} generating={generating} onPick={library => void studio.pick(library)}
          onCheck={() => void studio.verify()} onSave={() => void studio.exportFile('original')} />
      </div>
      <Inspector key={item.id} studio={studio} chat={props.chat} item={item} panel={panel} versionIndex={versionIndex}
        onPanel={value => { setTab(value); setHistory(null); tell('') }}
        onVersion={index => setHistory({ id: versions[index].assetId, index })} onRole={setRole}
        onConfirm={selected => show({ item, choice: selected })} />
    </div>
    {dialog === 'reuse' && <ReuseDialog item={item} onCreate={add} onClose={close} />}
    {dialog === 'delete' && <DeleteDialog item={item} onClose={close} onRemove={remove} />}
    {dialog === 'delivery' && <DeliveryDialog name={item.name} list={list} busy={busy} notice={notice} onClose={close} onSave={file => void studio.exportFile(file)} />}
    {dialog && typeof dialog === 'object' && <ChargeDialog item={dialog.item} choice={dialog.choice} balance={props.balance} originalOnly={studio.originalOnly}
      ready={!busy && !studio.offline && Boolean(sizes[item.reference]) && item === dialog.item && choice?.model === dialog.choice.model && choice.group === dialog.choice.group}
      onClose={close} onSend={() => { close(); if (item === dialog.item) void studio.run(dialog.choice) }} />}
  </section>
}
