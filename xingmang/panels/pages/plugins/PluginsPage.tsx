import { useRef, useState, type ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button, IconButton, MenuRow, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import { ConnectServerDialog, connectServerTitle } from './ConnectServerDialog'
import { ExtensionArtwork } from './ExtensionArtwork'
import { ExtensionDetail } from './ExtensionDetail'
import { LookFirstDialog } from './LookFirstDialog'
import { addedItems, categoryPreviewCount, combinedSwitch, filledCategories, fixedInstallNotice, homePluginUse, homeSkillUse, installsToToggle, listedItems, planBundle, reasonToLook, searchItems, switchScope, visibleTabs } from './plugins-state'
import type { ExtensionBundle, ExtensionItem, ExtensionsState, PluginCategoryId, PluginsTab, ServerConnection } from './types'
import './plugins.css'

export interface PluginsPageProps {
  state: ExtensionsState
  initialTab?: PluginsTab
  initialItemId?: string
  onReload(): void
  onAdd(itemId: string): void
  /** 成套添加。只有不用先看什么、可以直接加的那几个。 */
  onAddTogether(itemIds: ReadonlyArray<string>): void
  onToggle(itemId: string, installIds: ReadonlyArray<string>, enabled: boolean): void
  onRemove(itemId: string, installIds: ReadonlyArray<string>): void
  /** 下面几个没接通就不传，菜单里那一行跟着不出现。 */
  onUseExample?(text: string): void
  onCreateByConversation?(): void
  importing?: boolean
  onImportFolder?(): void
  onImportArchive?(): void
  onConnectServer?(connection: ServerConnection): Promise<string | null>
  /** 去装工具的那一页。 */
  onOpenAgents?(): void
}

type ItemAction = (item: ExtensionItem) => ReactNode

// 外部服务和普通插件共用 plugin 这一类，搜索和“我的”都要让客户知道两种都在这里。
const pluginSectionTitle = '插件和外部服务（MCP）'

function ItemGrid({ items, action, showSwitch, onOpen }: { items: ReadonlyArray<ExtensionItem>; action: ItemAction; showSwitch: boolean; onOpen(id: string): void }) {
  return (
    <div className="plugins-grid">
      {items.map((item) => {
        const notice = fixedInstallNotice(item)
        const scope = showSwitch && switchScope(item)
        return (
          <div key={item.id} className="plugins-card" style={notice || scope ? { height: 'auto', minHeight: 82, paddingBlock: 8 } : undefined}>
            <button type="button" className="plugins-card-open" aria-label={item.name} title={item.summary} onClick={() => onOpen(item.id)} />
            <ExtensionArtwork art={item.art} />
            <div>
              <b>{item.name}</b>
              {scope && <small>{`开关只控制 ${scope}`}</small>}
              {scope && notice && <br />}
              {notice && <small role="status">{notice}</small>}
              {!scope && !notice && <span>{item.summary}</span>}
            </div>
            {action(item)}
          </div>
        )
      })}
    </div>
  )
}

function BundleCard({ bundle, items, onOpen, onAdd }: { bundle: ExtensionBundle; items: ReadonlyArray<ExtensionItem>; onOpen(id: string): void; onAdd(): void }) {
  const members = bundle.itemIds.flatMap((id) => items.find((item) => item.id === id) ?? [])
  const added = members.length > 0 && members.every(({ installs }) => installs.length > 0)
  return (
    <div className="plugins-bundle" style={{ backgroundImage: `url("${bundle.imageUrl}")` }}>
      <b>{bundle.title}</b>
      <div>{members.map((item) => <button key={item.id} type="button" title={item.name} aria-label={item.name} onClick={() => onOpen(item.id)}><ExtensionArtwork art={item.art} size={30} /></button>)}</div>
      {added
        ? <span className="xm-button done"><Icon name="check" size={16} />已添加</span>
        : <Button disabled={members.some(({ busy }) => busy)} onClick={onAdd}>全部添加</Button>}
    </div>
  )
}

export function PluginsPage(props: PluginsPageProps) {
  const { state, onCreateByConversation, importing, onImportFolder, onImportArchive, onConnectServer } = props
  const items = state.status === 'ready' ? state.items : []
  const incomplete = state.status === 'ready' && state.problems.length > 0
  const tabs = visibleTabs(state)
  const [chosenTab, setChosenTab] = useState<PluginsTab | null>(props.initialTab ?? null)
  const [category, setCategory] = useState<PluginCategoryId | null>(null)
  const [query, setQuery] = useState('')
  const [openItemId, setOpenItemId] = useState<string | null>(props.initialItemId ?? null)
  const [lookBundleId, setLookBundleId] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const customize = useRef<HTMLButtonElement>(null)
  // 选过的那一页可能因为没有推荐内容不在了，退回第一页，不留一块空白。
  const tab = tabs.find(({ value }) => value === chosenTab)?.value ?? tabs[0].value
  const openItem = items.find(({ id }) => id === openItemId)
  const lookBundle = state.status === 'ready' ? state.bundles.find(({ id }) => id === lookBundleId) : undefined
  const toLook = lookBundle ? planBundle(lookBundle, items, incomplete).toLook : []
  const canCustomize = Boolean(onCreateByConversation || onImportFolder || onImportArchive || onConnectServer)

  function pickFromMenu(run: () => void) {
    setMenuOpen(false)
    run()
  }

  /** 有要先看的话，或者还要选文件夹，就先打开详情。 */
  function add(item: ExtensionItem) {
    if (reasonToLook(item, incomplete) !== null) setOpenItemId(item.id)
    else props.onAdd(item.id)
  }

  /** 不用看什么的一起加上，剩下的列出来，由客户看过再一个个加。 */
  function addBundle(bundle: ExtensionBundle) {
    const plan = planBundle(bundle, items, incomplete)
    if (plan.ready.length > 0) props.onAddTogether(plan.ready)
    if (plan.toLook.length > 0) setLookBundleId(bundle.id)
  }

  function addAction(item: ExtensionItem) {
    if (item.busy) return <span className="plugins-mark busy" role="status" aria-label={`正在处理 ${item.name}`}><Icon name="loader-circle" size={18} /></span>
    if (item.installs.length > 0) return <span className="plugins-mark added" title="已添加" role="img" aria-label="已添加"><Icon name="check" size={17} /></span>
    return <button type="button" className="plugins-mark" title={`添加 ${item.name}`} aria-label={`添加 ${item.name}`} onClick={() => add(item)}><Icon name="plus" size={18} /></button>
  }

  function switchAction(item: ExtensionItem) {
    if (item.busy) return addAction(item)
    const on = combinedSwitch(item)
    if (on === null) {
      if (item.installs.some(({ canRemove }) => canRemove)) return <span className="plugins-builtin">可移除</span>
      const savedConnection = item.kind === 'plugin' && item.installs.some(({ note }) => note === '未安装')
      return <span className="plugins-builtin">{savedConnection ? '仅查看' : '工具自带'}</span>
    }
    const scope = switchScope(item)
    return <Switch checked={on} label={scope ? `在 ${scope} 中使用 ${item.name}` : `使用 ${item.name}`} onChange={(enabled) => props.onToggle(item.id, installsToToggle(item, enabled), enabled)} />
  }

  function grid(shown: ReadonlyArray<ExtensionItem>, action: ItemAction) {
    return <ItemGrid items={shown} action={action} showSwitch={action === switchAction} onOpen={setOpenItemId} />
  }

  function section(title: string, shown: ReadonlyArray<ExtensionItem>, action: ItemAction, empty?: ReactNode) {
    if (shown.length === 0 && empty === undefined) return null
    return (
      <section className="plugins-section">
        <h2>{title}</h2>
        {shown.length > 0 ? grid(shown, action) : empty}
      </section>
    )
  }

  /** 空着时写明下一步：有推荐的去挑，没有推荐的从“自定义”加，一个工具都没有的先去装。 */
  function emptyMine(label: string, from: PluginsTab) {
    if (incomplete) return <div className="plugins-none">{`${label}列表可能不完整，请重新读取`}</div>
    const canPick = tabs.some(({ value }) => value === from)
    const needsTool = !canPick && !canCustomize && props.onOpenAgents !== undefined
    const hint = canPick ? '' : canCustomize ? '，可点右上角“自定义”添加' : needsTool ? '，安装 Codex 等工具后可添加' : ''
    return (
      <div className="plugins-none">
        <span>{`暂无${label}${hint}`}</span>
        {canPick && <Button small aria-label={`去添加${label}`} onClick={() => setChosenTab(from)}>去添加</Button>}
        {needsTool && <Button small onClick={props.onOpenAgents}>去安装</Button>}
      </div>
    )
  }

  function pluginsTab(bundles: ReadonlyArray<ExtensionBundle>) {
    const categories = filledCategories(items)
    const listed = listedItems(items, 'plugin')
    const current = categories.find(({ id }) => id === category)
    return (
      <>
        {categories.length > 1 && (
          <div className="plugins-categories" role="group" aria-label="分类">
            <button type="button" aria-pressed={!current} onClick={() => setCategory(null)}>全部</button>
            {categories.map(({ id, label }) => <button key={id} type="button" aria-pressed={current?.id === id} onClick={() => setCategory(id)}>{label}</button>)}
          </div>
        )}
        {current && grid(listed.filter((item) => item.category === current.id), addAction)}
        {!current && bundles.length > 0 && (
          <div className="plugins-grid">
            {bundles.map((bundle) => <BundleCard key={bundle.id} bundle={bundle} items={items} onOpen={setOpenItemId} onAdd={() => addBundle(bundle)} />)}
          </div>
        )}
        {!current && categories.map(({ id, title }) => (
          <section key={id} className="plugins-category">
            <button type="button" className="plugins-more" onClick={() => setCategory(id)}><h2>{title}</h2><Icon name="chevron-right" size={18} /></button>
            {grid(listed.filter((item) => item.category === id).slice(0, categoryPreviewCount), addAction)}
          </section>
        ))}
      </>
    )
  }

  function content(bundles: ReadonlyArray<ExtensionBundle>) {
    if (query.trim()) {
      const found = searchItems(items, query)
      if (found.length === 0) return <div className="plugins-message"><img src={emptyBird} height={150} alt="" /><b>未找到相关结果</b><span>请尝试其他关键词</span></div>
      return <>{section(pluginSectionTitle, found.filter(({ kind }) => kind === 'plugin'), addAction)}{section('技能', found.filter(({ kind }) => kind === 'skill'), addAction)}</>
    }
    if (tab === 'plugins') return pluginsTab(bundles)
    if (tab === 'skills') return grid(listedItems(items, 'skill'), addAction)
    return <>{section(pluginSectionTitle, addedItems(items, 'plugin'), switchAction, emptyMine('插件或外部服务（MCP）', 'plugins'))}{section('技能', addedItems(items, 'skill'), switchAction, emptyMine('技能', 'skills'))}</>
  }

  return (
    <div className="plugins-page">
      <PageHeader title="技能插件" meta={tabs.length > 1 && <span className="plugins-tabs"><Segmented label="看哪一页" options={tabs} value={tab} onChange={(next) => { setChosenTab(next); setQuery('') }} /></span>}>
        {state.status === 'ready' && !incomplete && <IconButton icon="refresh-cw" label={state.refreshing ? '正在读取' : '重新读取'} disabled={state.refreshing} aria-busy={state.refreshing} onClick={props.onReload} />}
        <label className="plugins-search"><Icon name="search" size={17} /><input type="text" placeholder="搜索技能插件" aria-label="搜索技能插件" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        {canCustomize && (
          <button ref={customize} type="button" className="xm-button primary" aria-haspopup="menu" aria-expanded={menuOpen} aria-busy={importing} onClick={() => setMenuOpen(!menuOpen)}>
            <Icon name={importing ? 'loader-circle' : 'plus'} size={17} />{importing ? '正在导入' : '自定义'}<Icon name="chevron-down" size={15} />
          </button>
        )}
      </PageHeader>
      <div className="plugins-body">
        {/* 换一页、换一类就从头看起 */}
        <ScrollArea key={`${tab}${category ?? ''}`}>
          <div className="plugins-content">
            {state.status === 'loading' && <div className="plugins-message" role="status"><span className="plugins-mark busy"><Icon name="loader-circle" size={22} /></span><span>正在读取</span></div>}
            {state.status === 'failed' && <div className="plugins-message" role="alert"><img src={emptyBird} height={150} alt="" /><b>{state.message}</b><Button onClick={props.onReload}><Icon name="refresh-cw" size={16} />重新读取</Button></div>}
            {state.status === 'ready' && incomplete && (
              <div className="plugins-problems" role="status">
                <Icon name="triangle-alert" size={17} /><span>{state.problems.join('。')}</span>
                <Button small disabled={state.refreshing} aria-busy={state.refreshing} onClick={props.onReload}>{state.refreshing ? '正在读取' : '重新读取'}</Button>
              </div>
            )}
            {state.status === 'ready' && (
              <>
                <p className="plugins-caution">
                  {tab !== 'skills' && homePluginUse}
                  {(tab === 'skills' || (tab === 'mine' && items.some(({ kind }) => kind === 'skill'))) && homeSkillUse}
                </p>
                {content(state.bundles)}
              </>
            )}
          </div>
        </ScrollArea>
      </div>
      {menuOpen && (
        <Popover anchor={customize} width={220} label="自定义" compact onClose={() => setMenuOpen(false)}>
          <div className="xm-popover-card">
            {onCreateByConversation && <MenuRow icon="message-circle-plus" label="对话创建技能" onSelect={() => pickFromMenu(onCreateByConversation)} />}
            {onImportFolder && <MenuRow icon="folder-open" label="从文件夹导入" disabled={importing} onSelect={() => pickFromMenu(onImportFolder)} />}
            {onImportArchive && <MenuRow icon="file-stack" label="从压缩包导入" disabled={importing} onSelect={() => pickFromMenu(onImportArchive)} />}
            {onConnectServer && <MenuRow icon="plug" label={connectServerTitle} onSelect={() => pickFromMenu(() => setConnecting(true))} />}
          </div>
        </Popover>
      )}
      {toLook.length > 0 && !openItem && <LookFirstDialog entries={toLook} onOpen={setOpenItemId} onClose={() => setLookBundleId(null)} />}
      {openItem && (
        <ExtensionDetail
          item={openItem}
          incomplete={incomplete}
          refreshing={state.status === 'ready' && state.refreshing}
          onReload={props.onReload}
          onAdd={() => props.onAdd(openItem.id)}
          onToggle={(installIds, enabled) => props.onToggle(openItem.id, installIds, enabled)}
          onRemove={(installIds) => props.onRemove(openItem.id, installIds)}
          onUseExample={props.onUseExample}
          onOpenAgents={props.onOpenAgents}
          onClose={() => setOpenItemId(null)}
        />
      )}
      {connecting && onConnectServer && <ConnectServerDialog onConnect={onConnectServer} onClose={() => setConnecting(false)} />}
    </div>
  )
}
