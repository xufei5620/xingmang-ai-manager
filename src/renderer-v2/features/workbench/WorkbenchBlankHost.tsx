import { useCallback, useEffect, useState } from 'react'
import type { WorkbenchPingResult, WorkbenchStateSnapshot, XingmangApi } from '../../../../electron/ipc-contract'
import { Button, Notice } from '../../ui'

export function workbenchPhaseTitle(phase: WorkbenchStateSnapshot['phase']): string {
  switch (phase) {
    case 'unauthenticated':
      return '未登录账号，工作台后端未启动'
    case 'disabled':
      return '工作台已被远程配置停用'
    case 'mounting':
      return '正在启动隔离工作台后端'
    case 'ready':
      return '隔离工作台后端已就绪'
    case 'missing-bundle':
      return '工作台后端产物尚未构建'
    case 'failed':
      return '工作台后端挂载失败'
  }
}

export interface WorkbenchBlankHostProps {
  native: XingmangApi
  onBack?: () => void
  initialState?: WorkbenchStateSnapshot | null
}

export function WorkbenchBlankHost({ native, onBack, initialState = null }: WorkbenchBlankHostProps) {
  const [state, setState] = useState<WorkbenchStateSnapshot | null>(initialState)
  const [pingResult, setPingResult] = useState<WorkbenchPingResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void native.getWorkbenchState().then((snapshot) => {
      if (!cancelled) setState(snapshot)
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
    })
    const unsubscribe = native.onWorkbenchStateChanged((next) => {
      if (!cancelled) setState(next)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [native])

  const handleRetry = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await native.retryWorkbenchMount()
      setState(next)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [native])

  const handlePing = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await native.pingWorkbench()
      setPingResult(result)
      const latest = await native.getWorkbenchState()
      setState(latest)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [native])

  const phase = state?.phase ?? 'unauthenticated'
  const showWarning = phase === 'missing-bundle' || phase === 'failed' || phase === 'disabled'

  return (
    <main className="v2-main" data-testid="workbench-blank-host" style={{ maxWidth: 820, margin: '48px auto', padding: '0 24px', display: 'grid', gap: 16 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h1 style={{ fontSize: 20, margin: 0 }}>星芒 AI 工作台（开发态隔离宿主页）</h1>
          <p style={{ margin: '6px 0 0', opacity: 0.78 }} data-testid="workbench-phase">
            当前状态：{workbenchPhaseTitle(phase)}（{phase}）
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {onBack && (
            <Button size="sm" variant="secondary" testId="workbench-back" onClick={onBack}>
              返回主界面
            </Button>
          )}
          <Button size="sm" variant="secondary" testId="workbench-retry" loading={busy} onClick={() => void handleRetry()}>
            重新挂载
          </Button>
          <Button size="sm" variant="primary" testId="workbench-ping" loading={busy} onClick={() => void handlePing()}>
            连通检测
          </Button>
        </div>
      </header>

      {showWarning && state?.reason && (
        <Notice tone="warn" title={workbenchPhaseTitle(phase)} body={state.reason} />
      )}

      {error && (
        <Notice tone="bad" title="工作台操作未完成" body={error} />
      )}

      <section data-testid="workbench-details" style={{ display: 'grid', gap: 8, padding: 16, borderRadius: 12, border: '1px solid var(--border-subtle, rgba(128,128,128,0.25))' }}>
        <div>契约版本：v{state?.contractVersion ?? 1} · 产物存在：{state?.bundlePresent ? '是' : '否'}</div>
        <div>
          当前租约：{state?.lease ? `${state.lease.siteId} / user-${state.lease.userId} / rev-${state.lease.sessionRevision}` : '未绑定账号'}
        </div>
        <div>隔离数据目录：{state?.tenantScopeLabel ?? '尚未分配'}</div>
        <div>
          助手进程（{state?.helper?.id ?? 'orca-backend'}）：
          {state?.helper
            ? `PID ${state.helper.pid ?? '-'} · ${state.helper.alive ? '运行中' : '已退出'} · 去云拦截 ${state.helper.decloudActive ? '已开启' : '未开启'}（已拦截 ${state.helper.blockedCloudAttempts ?? 0} 次）`
            : '0 个进程（未登录或未挂载）'}
        </div>
        {pingResult && (
          <div data-testid="workbench-ping-result">
            探测结果：{pingResult.ok ? '正常' : '不可用'} · {pingResult.message}
            {pingResult.latencyMs !== null ? ` · 延迟 ${pingResult.latencyMs}ms · 数据库 ${pingResult.dbOpen ? '已打开' : '未打开'}` : ''}
          </div>
        )}
      </section>
    </main>
  )
}
