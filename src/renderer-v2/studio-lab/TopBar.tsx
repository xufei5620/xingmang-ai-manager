import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Contrast,
  Download,
  ExternalLink,
  Film,
  HelpCircle,
  Layers,
  LayoutGrid,
  Moon,
  Pencil,
  Redo2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Sun,
  Undo2,
  Wallet,
  X,
} from 'lucide-react'
import type { StudioTaskItem, StudioThemePreset, StudioViewMode } from './types'

export interface TopBarProps {
  projectTitle: string
  onRenameProject: (nextTitle: string) => void
  viewMode: StudioViewMode
  onChangeViewMode: (mode: StudioViewMode) => void
  themePreset: StudioThemePreset
  onChangeThemePreset: (preset: StudioThemePreset) => void
  balanceUsd: number
  tasks: StudioTaskItem[]
  onRetryDownloadTask: (taskId: string) => void
  onFocusNode: (nodeId: string) => void
  onOpenExport: () => void
  onOpenShortcuts: () => void
  onDismissToast?: () => void
  canUndo: boolean
  canRedo: boolean
  undoLabel?: string
  redoLabel?: string
  onUndo: () => void
  onRedo: () => void
  totalShotsCount: number
}

function useAnimatedUsd(target: number): number {
  const [display, setDisplay] = useState(target)
  const prevRef = useRef(target)

  useEffect(() => {
    const start = prevRef.current
    if (Math.abs(target - start) < 0.001) {
      prevRef.current = target
      setDisplay(target)
      return
    }
    const startedAt = performance.now()
    const duration = 520
    let rafId = 0

    function tick(now: number) {
      const progress = Math.min(1, (now - startedAt) / duration)
      const eased = 1 - Math.pow(1 - progress, 3)
      const next = start + (target - start) * eased
      prevRef.current = next
      setDisplay(next)
      if (progress < 1) rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [target])

  return display
}

export function TopBar({
  projectTitle,
  onRenameProject,
  viewMode,
  onChangeViewMode,
  themePreset,
  onChangeThemePreset,
  balanceUsd,
  tasks,
  onRetryDownloadTask,
  onFocusNode,
  onOpenExport,
  onOpenShortcuts,
  onDismissToast,
  canUndo,
  canRedo,
  undoLabel,
  redoLabel,
  onUndo,
  onRedo,
  totalShotsCount,
}: TopBarProps) {
  const [editingTitle, setEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState(projectTitle)
  const [queueOpen, setQueueOpen] = useState(false)
  const [retryingIds, setRetryingIds] = useState<Record<string, boolean>>({})
  const inputRef = useRef<HTMLInputElement | null>(null)
  const queueWrapRef = useRef<HTMLDivElement | null>(null)
  const animatedBalance = useAnimatedUsd(balanceUsd)

  useEffect(() => {
    setDraftTitle(projectTitle)
  }, [projectTitle])

  useEffect(() => {
    if (editingTitle) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editingTitle])

  useEffect(() => {
    if (!queueOpen) return
    function onDocPointerDown(event: MouseEvent) {
      const target = event.target as Node | null
      if (queueWrapRef.current && target && !queueWrapRef.current.contains(target)) {
        setQueueOpen(false)
      }
    }
    window.addEventListener('mousedown', onDocPointerDown)
    return () => window.removeEventListener('mousedown', onDocPointerDown)
  }, [queueOpen])

  function commitRename() {
    const trimmed = draftTitle.trim()
    if (trimmed) onRenameProject(trimmed)
    else setDraftTitle(projectTitle)
    setEditingTitle(false)
  }

  function handleRetryClick(taskId: string) {
    if (retryingIds[taskId]) return
    setRetryingIds((prev) => ({ ...prev, [taskId]: true }))
    window.setTimeout(() => {
      onRetryDownloadTask(taskId)
      setRetryingIds((prev) => {
        const next = { ...prev }
        delete next[taskId]
        return next
      })
    }, 650)
  }

  const runningTask = tasks.find((item) => item.status === 'running')
  const failedCount = tasks.filter((item) => item.status === 'download_failed').length
  const runningCount = tasks.filter((item) => item.status === 'running').length
  const isHighContrast = themePreset === 'hc-dark' || themePreset === 'hc-light'

  return (
    <header className="studio-topbar" role="banner">
      <div className="topbar-left">
        <nav className="lab-switcher" aria-label="样板间快捷切换">
          <a className="lab-link" href="/src/renderer-v2/testing/app.html" title="前往主窗口预览">
            <span className="topbar-narrow-hide">主窗口</span>
            <span className="topbar-narrow-show">主窗</span>
            <ExternalLink size={11} className="topbar-ext-icon" />
          </a>
          <a className="lab-link is-current" href="/src/renderer-v2/studio-lab.html" aria-current="page">
            <Sparkles size={11} />
            <span className="topbar-label-full">创作工坊</span>
            <span className="topbar-label-short">工坊</span>
          </a>
          <a className="lab-link" href="/src/renderer-v2/motion-lab.html" title="前往组件与动效样板间">
            <span className="topbar-label-full">动效样板</span>
            <span className="topbar-label-short">动效</span>
            <ExternalLink size={11} className="topbar-ext-icon" />
          </a>
        </nav>

        <span className="topbar-divider" aria-hidden="true" />

        <div className="project-title-box">
          {editingTitle ? (
            <input
              ref={inputRef}
              className="project-title-input"
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              onBlur={commitRename}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitRename()
                if (event.key === 'Escape') {
                  setDraftTitle(projectTitle)
                  setEditingTitle(false)
                }
              }}
              aria-label="编辑项目名称"
            />
          ) : (
            <button
              type="button"
              className="project-title-btn"
              onDoubleClick={() => setEditingTitle(true)}
              title="双击内联重命名项目"
            >
              <span className="project-title-text">{projectTitle}</span>
              <Pencil size={11} className="project-title-edit-icon" />
            </button>
          )}
        </div>

        <div className="history-btn-group" role="group" aria-label="撤销与重做">
          <button
            type="button"
            className="history-icon-btn"
            disabled={!canUndo}
            onClick={onUndo}
            title={undoLabel ? `撤销：${undoLabel} (Ctrl+Z)` : '暂无可撤销操作 (Ctrl+Z)'}
            aria-label="撤销"
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            className="history-icon-btn"
            disabled={!canRedo}
            onClick={onRedo}
            title={redoLabel ? `重做：${redoLabel} (Ctrl+Shift+Z)` : '暂无可重做操作 (Ctrl+Shift+Z)'}
            aria-label="重做"
          >
            <Redo2 size={13} />
          </button>
        </div>
      </div>

      <div className="topbar-center">
        <div className="segmented-capsule view-mode-capsule" role="tablist" aria-label="工坊三态视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 0}
            className={`seg-btn ${viewMode === 0 ? 'is-active' : ''}`}
            onClick={() => onChangeViewMode(0)}
            title="画布专注（态 0）"
          >
            <LayoutGrid size={13} />
            <span className="topbar-narrow-hide">画布专注</span>
            <span className="topbar-narrow-show">画布</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 1}
            className={`seg-btn ${viewMode === 1 ? 'is-active' : ''}`}
            onClick={() => onChangeViewMode(1)}
            title="共屏精剪（态 1）"
          >
            <Layers size={13} />
            <span className="topbar-narrow-hide">共屏精剪</span>
            <span className="topbar-narrow-show">共屏</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 2}
            className={`seg-btn ${viewMode === 2 ? 'is-active' : ''}`}
            onClick={() => onChangeViewMode(2)}
            title="全屏多轨（态 2）"
          >
            <Film size={13} />
            <span className="topbar-narrow-hide">全屏多轨</span>
            <span className="topbar-narrow-show">多轨</span>
          </button>
          <kbd className="seg-kbd" title="按 Tab 快速在三态视图间循环切换">Tab</kbd>
        </div>
      </div>

      <div className="topbar-right">
        <div className="segmented-capsule theme-capsule" role="group" aria-label="皮肤实时切换">
          <button
            type="button"
            className={`seg-btn seg-compact ${themePreset === 'light' ? 'is-active' : ''}`}
            onClick={() => onChangeThemePreset('light')}
            title="温润米白（浅色晨曦金）"
            aria-label="温润米白"
          >
            <Sun size={12} />
            <span className="topbar-label-full">温润米白</span>
            <span className="topbar-label-short topbar-narrow-hide">米白</span>
          </button>
          <button
            type="button"
            className={`seg-btn seg-compact ${themePreset === 'dark' ? 'is-active' : ''}`}
            onClick={() => onChangeThemePreset('dark')}
            title="深炭黑（黑金质感）"
            aria-label="深炭黑"
          >
            <Moon size={12} />
            <span className="topbar-label-full">深炭黑</span>
            <span className="topbar-label-short topbar-narrow-hide">深炭</span>
          </button>
          <button
            type="button"
            className={`seg-btn seg-compact ${isHighContrast ? 'is-active' : ''}`}
            onClick={() => onChangeThemePreset(themePreset === 'hc-dark' ? 'hc-light' : 'hc-dark')}
            title="高对比度（再次点击可切换深/浅高对比）"
            aria-label="高对比度"
          >
            <Contrast size={12} />
            <span className="topbar-label-full">高对比度</span>
            <span className="topbar-label-short topbar-narrow-hide">高对比</span>
          </button>
        </div>

        <div className="queue-anchor" ref={queueWrapRef}>
          <button
            type="button"
            className={`queue-pill ${runningCount > 0 ? 'is-running' : ''} ${failedCount > 0 ? 'has-warning' : ''}`}
            onClick={() => {
              onDismissToast?.()
              setQueueOpen((open) => !open)
            }}
            aria-expanded={queueOpen}
          >
            <Activity size={13} className={runningCount > 0 ? 'spin-gentle' : ''} />
            {runningTask ? (
              <span className="xm-shiny-text">
                <span className="topbar-label-full">生成中 </span>
                <span className="topbar-label-short topbar-narrow-hide">生成 </span>
                {runningCount}/{Math.max(6, totalShotsCount)} · {Math.round(runningTask.progress)}%
              </span>
            ) : failedCount > 0 ? (
              <span>{failedCount} 项待重下</span>
            ) : (
              <span>队列就绪</span>
            )}
            {failedCount > 0 ? <span className="queue-warn-dot" aria-label="有可免费重新下载的成片" /> : null}
          </button>

          {queueOpen ? (
            <div className="queue-drawer" role="dialog" aria-label="云端任务队列与护栏">
              <div className="queue-drawer-head">
                <div>
                  <strong>云端任务队列</strong>
                  <p>已开启断点续接与失败免重扣费保护</p>
                </div>
                <button
                  type="button"
                  className="icon-btn-xs queue-close-btn"
                  onClick={() => setQueueOpen(false)}
                  title="关闭任务队列"
                  aria-label="关闭任务抽屉"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="queue-guard-banner">
                <ShieldCheck size={14} />
                <span>单镜独立结算；已生成成片若下载中断，7 天内随时免费重下。</span>
              </div>

              <div className="queue-list">
                {tasks.map((task) => {
                  const isRetrying = Boolean(retryingIds[task.id])
                  return (
                    <div key={task.id} className={`queue-item is-${task.status}`}>
                      <div className="queue-item-top">
                        <button
                          type="button"
                          className="queue-item-title"
                          onClick={() => {
                            onFocusNode(task.nodeId)
                            setQueueOpen(false)
                          }}
                        >
                          <span className="queue-shot-tag">{task.shotCode}</span>
                          <span>{task.title}</span>
                        </button>
                        <span className="queue-cost-tag">
                          {task.charged ? `已计 $${task.costUsd.toFixed(2)}` : '免费'}
                        </span>
                      </div>

                      <div className="queue-item-stage">
                        {task.status === 'running' ? (
                          <>
                            <div className="queue-progress-row">
                              <span>{task.stageText}</span>
                              <span className="mono-num">{Math.round(task.progress)}%</span>
                            </div>
                            <div className="queue-progress-track">
                              <div className="queue-progress-fill" style={{ width: `${Math.min(100, task.progress)}%` }} />
                            </div>
                          </>
                        ) : task.status === 'download_failed' ? (
                          <div className="queue-failed-box">
                            <div className="queue-failed-copy">
                              <AlertTriangle size={13} />
                              <span>{task.errorHint ?? task.stageText}</span>
                            </div>
                            <button
                              type="button"
                              className="queue-retry-btn"
                              onClick={() => handleRetryClick(task.id)}
                              disabled={isRetrying}
                            >
                              <RefreshCw size={12} className={isRetrying ? 'spin-fast' : ''} />
                              <span>{isRetrying ? '正在取回原片…' : '重新下载（不重扣费）'}</span>
                            </button>
                          </div>
                        ) : (
                          <div className="queue-done-row">
                            <CheckCircle2 size={13} />
                            <span>{task.stageText}</span>
                          </div>
                        )}
                      </div>
                      <div className="queue-item-time">更新于 {task.updatedAt}</div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="balance-pill" title="当前账号可用余额（本地剪辑与合成导出全程免费）">
          <Wallet size={13} />
          <span className="mono-num">${animatedBalance.toFixed(2)}</span>
        </div>

        <button
          type="button"
          className="shortcuts-trigger-btn"
          onClick={() => {
            onDismissToast?.()
            onOpenShortcuts()
          }}
          title="快捷键速查 (?)"
          aria-label="打开快捷键速查"
        >
          <HelpCircle size={14} />
        </button>

        <button
          type="button"
          className="primary-export-btn"
          onClick={onOpenExport}
          title="本机免费导出 MP4（不消耗云端余额）"
        >
          <Download size={14} />
          <span className="topbar-label-full">本机免费导出 MP4</span>
          <span className="topbar-label-short topbar-narrow-hide">导出 MP4</span>
          <span className="topbar-narrow-show">导出</span>
        </button>
      </div>
    </header>
  )
}
