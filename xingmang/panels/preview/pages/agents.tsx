import { useEffect, useState } from 'react'
import { agentDrives, agentMoreTools, agentTools, withStatus } from '../../fixtures/agents'
import { AgentsPage } from '../../pages/agents/AgentsPage'
import { OwnKeyDialog } from '../../pages/agents/OwnKeyDialog'
import { spaceAfter } from '../../pages/agents/agents-state'
import { moreToolCatalog } from '../../pages/agents/more-tools'
import type { AgentProgress, AgentStatus, AgentTool, MoreTool } from '../../pages/agents/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface AgentsPreviewData {
  tools?: ReadonlyArray<AgentTool>
  moreTools?: ReadonlyArray<MoreTool>
  openToolId?: string
}

function progressAt(percent: number, updating?: boolean): AgentProgress {
  return { kind: 'running', percent, updating, step: percent < 12 ? 'runtime' : percent < 70 ? 'download' : percent < 90 ? 'install' : 'configure' }
}

/** 装到哪一步都是假的，只为了点起来像真的。 */
function AgentsPreview({ data, context, still }: { data: AgentsPreviewData; context: PreviewContext; still: boolean }) {
  const [tools, setTools] = useState(data.tools ?? agentTools)
  const [moreTools, setMoreTools] = useState(data.moreTools ?? agentMoreTools)
  const [openToolId, setOpenToolId] = useState(data.openToolId)
  const [ownKeyToolId, setOwnKeyToolId] = useState<string>()
  const [driveId, setDriveId] = useState('d')
  const [moving, setMoving] = useState(!still)
  const all: ReadonlyArray<AgentTool | MoreTool> = [...tools, ...moreTools]
  const nameOf = (id: string) => tools.find((tool) => tool.id === id)?.name ?? moreToolCatalog[id as keyof typeof moreToolCatalog].name
  function setStatus(id: string, status: AgentStatus) {
    setTools((current) => withStatus(current, id, { status }))
    setMoreTools((current) => withStatus(current, id, { status }))
  }
  function begin(id: string, updating?: boolean) {
    setMoving(true)
    setStatus(id, { ...progressAt(0, updating), kind: 'waiting' })
  }
  const next = all.find(({ status }) => status.kind === 'running') ?? all.find(({ status }) => status.kind === 'waiting')

  useEffect(() => {
    if (!moving || !next || (next.status.kind !== 'running' && next.status.kind !== 'waiting')) return undefined
    const { percent, updating } = next.status
    const timer = window.setTimeout(() => {
      const reached = (percent ?? 0) + 4
      const deepSeekDesktop = next.id === 'deepseek-desktop'
      if (reached < 100) {
        // 桌面端只装程序，不替客户配置账号。
        const progress = progressAt(reached, updating)
        setStatus(next.id, deepSeekDesktop && (progress.step === 'install' || progress.step === 'configure') ? { ...progress, step: 'install', uncancellable: true } : progress)
      } else {
        setStatus(next.id, { kind: 'installed', version: updating ? '1.43.0' : '1.0.0' })
        context.notify({ text: `${spaceAfter(nameOf(next.id))}${updating ? '已更新' : deepSeekDesktop ? '已安装' : '已安装并完成配置'}` })
      }
    }, 170)
    return () => window.clearTimeout(timer)
  })

  return (
    <>
      <AgentsPage
        platform={context.platform}
        tools={tools}
        moreTools={moreTools}
        openToolId={openToolId}
        drives={agentDrives}
        driveId={driveId}
        onOpenTool={setOpenToolId}
        onInstall={begin}
        onInstallAll={(ids) => {
          ids.forEach((id) => begin(id))
          context.notify({ text: ids.length > 0 ? `正在安装 ${ids.length} 个工具` : '常用工具已全部安装' })
        }}
        onRetry={begin}
        onCancel={(id) => {
          setStatus(id, { kind: 'not-installed' })
          context.notify({ text: '已取消' })
        }}
        onUpdate={(id) => begin(id, true)}
        onReinstall={begin}
        onUninstall={(id) => {
          const before = all.find((tool) => tool.id === id)
          setOpenToolId(undefined)
          setStatus(id, { kind: 'not-installed' })
          context.notify({ text: `${spaceAfter(nameOf(id))}已卸载`, actionLabel: '撤销', onAction: () => before && setStatus(id, before.status) })
        }}
        onLaunch={(id) => context.notify({ text: `已打开 ${nameOf(id)}` })}
        onOpenInTerminal={(id) => context.notify({ text: `已打开 ${nameOf(id)}` })}
        onRestart={(id) => {
          setTools((current) => withStatus(current, id, { needsRestart: false }))
          context.notify({ text: `${spaceAfter(nameOf(id))}已重新打开` })
        }}
        onRecheck={(id) => setStatus(id, { kind: 'installed', version: '1.0.0' })}
        onSourceChange={(id, sourceId) => setTools((current) => withStatus(current, id, { sourceId, needsRestart: true }))}
        onEnterOwnKey={setOwnKeyToolId}
        onModelChange={(id, modelId) => setTools((current) => withStatus(current, id, { modelId }))}
        onDriveChange={setDriveId}
        onOpenLocation={context.notYet}
        onShowBackups={context.notYet}
        onSupport={() => context.goTo('help')}
      />
      {ownKeyToolId && (
        <OwnKeyDialog
          toolName={nameOf(ownKeyToolId)}
          replacing={tools.some(({ id, sourceId }) => id === ownKeyToolId && sourceId === 'own-key')}
          onSave={async (ownApiKey) => {
            if (!ownApiKey.startsWith('sk-')) return 'API Key 无效或已停用，请核对后重新填写。'
            setTools((current) => withStatus(current, ownKeyToolId, { sourceId: 'own-key', needsRestart: true }))
            setOwnKeyToolId(undefined)
            context.notify({ text: 'API Key 已保存' })
            return undefined
          }}
          onClose={() => setOwnKeyToolId(undefined)}
        />
      )}
    </>
  )
}

const installing = withStatus(withStatus(agentMoreTools, 'cursor', { status: progressAt(38) }), 'kimi', { status: { ...progressAt(0), kind: 'waiting' } })
const still = new Set<AgentsPreviewData>()
/** 界面稿里的画面停在那一刻，不往前走。 */
function frozen(data: AgentsPreviewData): { data: AgentsPreviewData } {
  still.add(data)
  return { data }
}

export default definePreviewPage<AgentsPreviewData>({
  id: 'agents',
  place: 'main',
  data: {},
  scenarios: {
    AI智能体: frozen({}),
    AI智能体_安装中: frozen({ moreTools: installing }),
    AI智能体_工具详情: frozen({ openToolId: 'codex' }),
    AI智能体_工具详情_切换账号来源: frozen({ openToolId: 'claude', tools: withStatus(agentTools, 'claude', { sourceId: 'official', needsRestart: true }) }),
    AI智能体_工具详情_卸载: { ...frozen({ openToolId: 'claude' }), open: '卸载' },
    AI智能体_工具详情_安装中: frozen({ openToolId: 'antigravity-desktop' }),
    AI智能体_工具详情_空间不足: frozen({ openToolId: 'antigravity' }),
    AI智能体_工具详情_未安装: frozen({ openToolId: 'deepseek', tools: withStatus(withStatus(agentTools, 'deepseek', { status: { kind: 'not-installed' } }), 'antigravity', { status: { kind: 'installed', version: '1.7.0' } }) }),
    AI智能体_工具详情_更多工具: frozen({ openToolId: 'cursor' }),
    AI智能体_工具详情_深色: { ...frozen({ openToolId: 'codex' }), theme: 'dark' },
  },
  draw: (data, context) => <AgentsPreview data={data} context={context} still={still.has(data)} />,
})
