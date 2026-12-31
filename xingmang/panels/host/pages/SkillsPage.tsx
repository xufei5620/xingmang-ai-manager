import { useEffect, useMemo, useState } from 'react'
import type { SkillItem, SkillsDomainService, SkillsOverview } from '../../../core/skills-contract'
import githubLogo from '../../assets/plugins/github.svg'
import { PluginsPage } from '../../pages/plugins/PluginsPage'
import { homeServerUse } from '../../pages/plugins/plugins-state'
import type { ExtensionArt, ExtensionItem, ExtensionsState, ServerConnection } from '../../pages/plugins/types'
import { useHostActions } from '../../pages/shared/use-host-actions'
import type { UiDomainApi } from '../bridge'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly skills: UiDomainApi<SkillsDomainService> }
}

type SkillsApi = UiDomainApi<SkillsDomainService>
type ReplyBase = { readonly ok: true } | { readonly ok: false; readonly error: { readonly customerMessage: string } }

const catalogArt: Readonly<Record<string, ExtensionArt>> = {
  github: { kind: 'logo', url: githubLogo, framed: true },
  browser: { kind: 'icon', icon: 'globe', color: '#2563eb', background: '#e3edff' },
  files: { kind: 'icon', icon: 'folder-open', color: '#2563eb', background: '#e3edff' },
  memory: { kind: 'icon', icon: 'brain', color: '#7c3aed', background: '#efe7ff' },
  'sequential-thinking': { kind: 'icon', icon: 'lightbulb', color: '#b45309', background: '#fdf0d5' },
  'code-review': { kind: 'icon', icon: 'scan-search', color: '#0f766e', background: '#dcf5f0' },
  'commit-commands': { kind: 'icon', icon: 'git-branch', color: '#c2410c', background: '#ffe8dc' },
  'feature-dev': { kind: 'icon', icon: 'list-checks', color: '#2563eb', background: '#e3edff' },
  'frontend-design': { kind: 'icon', icon: 'palette', color: '#be185d', background: '#ffe3ef' },
  'claude-md-management': { kind: 'icon', icon: 'file-text', color: '#475569', background: '#e8edf4' },
}
const ownPluginArt: ExtensionArt = { kind: 'icon', icon: 'puzzle', color: '#2563eb', background: '#e3edff' }
const ownSkillArt: ExtensionArt = { kind: 'icon', icon: 'wand-sparkles', color: '#7c3aed', background: '#efe7ff' }

export function toExtensionItem(item: SkillItem): ExtensionItem {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    summary: item.summary,
    art: (item.catalogId === null ? undefined : catalogArt[item.catalogId]) ?? (item.kind === 'skill' ? ownSkillArt : ownPluginArt),
    listed: item.catalogId !== null,
    category: item.category,
    publisher: item.publisher,
    abilities: item.abilities,
    // 示例一句都没逐个试过，先不写。
    examples: [],
    caution: item.caution,
    needsFolder: item.needsFolder,
    addsTo: item.addsTo,
    installs: item.installs,
    busy: item.busy,
  }
}

export function toExtensionsState(overview: SkillsOverview | null, loadError: string | null, startingRefresh = false): ExtensionsState {
  // 成套的内容还没有核实过，先不列。
  if (overview?.ready) return {
    status: 'ready', items: overview.items.map(toExtensionItem), bundles: [], problems: overview.problems,
    refreshing: startingRefresh || overview.refreshing,
  }
  return loadError === null ? { status: 'loading' } : { status: 'failed', message: loadError }
}

/** 先听着再去读：读的时候变过的以听到的为准。做完一件事的那句话也从这里来。 */
export function watchSkills(
  api: Pick<SkillsApi, 'getOverview' | 'subscribe'>,
  onOverview: (overview: SkillsOverview) => void,
  onError: (message: string) => void,
  onFinished: (message: string) => void,
): () => void {
  let current = true
  let heard = false
  const unsubscribe = api.subscribe((event) => {
    if (!current) return
    if (event.type === 'finished') onFinished(event.message)
    else {
      heard = true
      onOverview(event.overview)
    }
  })
  void api.getOverview()
    .then((result) => {
      if (!current || heard) return
      if (result.ok) onOverview(result.data)
      else onError(result.error.customerMessage)
    })
    .catch(() => { if (current && !heard) onError('技能插件暂时读不到，请重新读取') })
  return () => {
    current = false
    unsubscribe()
  }
}

/** 登记成了什么都不说，做完由事件来说；没登记成的当场说为什么。 */
export async function sendSkillAction(send: () => Promise<ReplyBase>, notify: (text: string) => void): Promise<void> {
  try {
    const result = await send()
    if (!result.ok) notify(result.error.customerMessage)
  } catch {
    notify('没有做成，请稍后再试')
  }
}

export async function connectServer(api: Pick<SkillsApi, 'connectServer'>, connection: ServerConnection, notify?: (text: string) => void): Promise<string | null> {
  try {
    const result = await api.connectServer(connection)
    if (!result.ok) return result.error.customerMessage
  } catch {
    return '没有连接成功，请核对名称和地址'
  }
  notify?.(`已连接。${homeServerUse}`)
  return null
}

function SkillsHostPage({ domains, showToast, fillComposer, navigate, openFeatures }: HostPageProps<'skills'>) {
  const api = domains.skills
  const [overview, setOverview] = useState<SkillsOverview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const actions = useHostActions()
  const startingRefresh = actions.isBusy('refresh')
  const state = useMemo(() => toExtensionsState(overview, loadError, startingRefresh), [overview, loadError, startingRefresh])

  useEffect(() => watchSkills(api, (next) => {
    setOverview(next)
    setLoadError(null)
  }, setLoadError, (text) => showToast({ text })), [api, attempt, showToast])

  function act(send: () => Promise<ReplyBase>) {
    void sendSkillAction(send, (text) => showToast({ text }))
  }

  async function reload() {
    if (!overview) {
      setLoadError(null)
      setAttempt((count) => count + 1)
      return
    }
    if (overview.refreshing) return
    // refresh 只确认已经开始，读完时由主进程发来最新列表。
    const result = await actions.run('refresh', async () => {
      const reply = await api.refresh()
      return reply.ok ? reply : { ok: false, message: reply.error.customerMessage }
    }, '技能插件暂时读不到，请重新读取')
    if (result && !result.ok) showToast({ text: result.message })
  }

  // 选择框还没打开时先在本页挡住连点。收到 started 以后看主进程的进度，别的插件也会发 finished。
  async function importSkill(from: 'folder' | 'archive') {
    if (overview?.importing) return
    const result = await actions.run('import', async () => {
      const reply = await api.importSkill({ from })
      return reply.ok ? reply : { ok: false, message: reply.error.customerMessage }
    }, '没有做成，请稍后再试')
    if (result && !result.ok) showToast({ text: result.message })
  }

  const canCustomize = overview?.hasTools === true
  return (
    <PluginsPage
      state={state}
      onReload={() => void reload()}
      onAdd={(itemId) => act(() => api.addItem({ itemId }))}
      onAddTogether={(itemIds) => { for (const itemId of itemIds) act(() => api.addItem({ itemId })) }}
      onToggle={(itemId, installIds, enabled) => act(() => api.setEnabled({ itemId, installIds, enabled }))}
      onRemove={(itemId, installIds) => act(() => api.removeItem({ itemId, installIds }))}
      onUseExample={fillComposer}
      importing={actions.isBusy('import') || overview?.importing}
      onImportFolder={canCustomize ? () => void importSkill('folder') : undefined}
      onImportArchive={canCustomize ? () => void importSkill('archive') : undefined}
      onConnectServer={canCustomize ? (connection) => connectServer(api, connection, (text) => showToast({ text })) : undefined}
      onOpenAgents={openFeatures.has('agents') ? () => navigate('agents') : undefined}
    />
  )
}

export const skillsPage = defineHostPage({
  id: 'skills',
  requires: ['skills'],
  entry: { label: '技能插件', icon: 'puzzle' },
  worksSignedOut: true,
  Page: SkillsHostPage,
})
