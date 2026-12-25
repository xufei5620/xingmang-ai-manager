import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkbenchPingResult, WorkbenchStateSnapshot, XingmangApi } from '../../../../electron/ipc-contract'
import { Button, Notice } from '../../ui'

export function workbenchPhaseTitle(phase: WorkbenchStateSnapshot['phase']): string {
  switch (phase) {
    case 'unauthenticated':
      return '请先登录账号后再使用工作台'
    case 'disabled':
      return '工作台暂未开放'
    case 'mounting':
      return '正在准备星芒 AI 工作台'
    case 'ready':
      return '星芒 AI 工作台已就绪'
    case 'missing-bundle':
      return '工作台组件尚未就绪'
    case 'failed':
      return '工作台暂时无法启动'
  }
}

export function sanitizeWorkbenchUiError(cause: unknown, fallback: string): string {
  const raw = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  if (!raw) return fallback
  if (raw.includes('尚未确认退出') || raw.includes('未确认退出')) return '上一工作台服务正在关闭，请稍后再试。'
  if (raw.includes('停用')) return '工作台功能当前暂不可用。'
  if (raw.includes('尚未挂载') || raw.includes('尚未连接') || raw.includes('已退出') || raw.includes('已断开')) return '工作台尚未准备就绪，请点击重新连接。'
  if (raw.includes('超时')) return '工作台响应超时，请点击重新连接。'
  if (raw.includes('尚未就绪') || raw.includes('文件缺失') || raw.includes('xm-workbench.js') || raw.includes('产物')) {
    return '工作台组件尚未就绪或文件缺失，请重新打开后再试。'
  }
  if (raw.includes('目录') || raw.includes('路径') || raw.includes('符号链接') || raw.includes('联接')) {
    return '工作台本地数据目录安全校验未通过，请检查目录设置。'
  }
  return fallback
}

export interface WorkbenchBlankHostUiState {
  readonly state: WorkbenchStateSnapshot | null
  readonly pingResult: WorkbenchPingResult | null
  readonly busy: boolean
  readonly error: string | null
}

function sameSnapshotLease(
  left: WorkbenchStateSnapshot['lease'],
  right: WorkbenchStateSnapshot['lease'],
): boolean {
  if (!left || !right) return left === right
  return (
    left.siteId === right.siteId &&
    left.userId === right.userId &&
    left.sessionRevision === right.sessionRevision
  )
}

function isSameLiveHelperContext(
  prev: WorkbenchStateSnapshot | null,
  next: WorkbenchStateSnapshot,
): boolean {
  if (!prev) return false
  if (prev.phase !== 'ready' || next.phase !== 'ready') return false
  if (!sameSnapshotLease(prev.lease, next.lease)) return false
  return prev.helper?.pid === next.helper?.pid && prev.helper?.alive === next.helper?.alive
}

export function createWorkbenchBlankHostController(
  native: Pick<XingmangApi, 'getWorkbenchState' | 'retryWorkbenchMount' | 'pingWorkbench' | 'onWorkbenchStateChanged'>,
  onChange: (uiState: WorkbenchBlankHostUiState) => void,
  initialState: WorkbenchStateSnapshot | null = null,
) {
  let state: WorkbenchStateSnapshot | null = initialState
  let pingResult: WorkbenchPingResult | null = null
  let busy = false
  let error: string | null = null
  let disposed = false
  let pushSeq = 0
  let contextEpoch = 0
  let actionSeq = 0

  const emit = () => {
    if (disposed) return
    onChange({ state, pingResult, busy, error })
  }

  const applyIncomingState = (next: WorkbenchStateSnapshot, fromPush: boolean) => {
    if (disposed) return
    if (fromPush) {
      pushSeq += 1
    }
    const prev = state
    state = next
    // 2632-11：仅同租约同 PID 且同 alive 的 ready 推送（例如 ping 自推的计数更新）保留当前探测条；
    // 任何登出、切号、停用、挂载中、失败或换 PID 都必须立即清掉上一任助手的 ping 结果与错误提示。
    if (!isSameLiveHelperContext(prev, next)) {
      contextEpoch += 1
      pingResult = null
      error = null
    }
    emit()
  }

  const unsubscribe = native.onWorkbenchStateChanged((next) => {
    applyIncomingState(next, true)
  })

  const loadInitial = async () => {
    const startPushSeq = pushSeq
    const startActionSeq = ++actionSeq
    try {
      const snapshot = await native.getWorkbenchState()
      // 2632-11：先收到实时推送或已发起新操作，后收到更慢的初始 getWorkbenchState() 时不得被旧快照覆盖
      if (disposed || pushSeq !== startPushSeq || actionSeq !== startActionSeq) return
      applyIncomingState(snapshot, false)
    } catch (cause) {
      if (disposed || pushSeq !== startPushSeq || actionSeq !== startActionSeq) return
      error = sanitizeWorkbenchUiError(cause, '读取工作台状态失败，请稍后重试。')
      emit()
    }
  }

  const retry = async () => {
    const startActionSeq = ++actionSeq
    const startPushSeq = pushSeq
    busy = true
    error = null
    pingResult = null
    emit()
    try {
      const next = await native.retryWorkbenchMount()
      if (disposed || actionSeq !== startActionSeq || pushSeq !== startPushSeq) return
      applyIncomingState(next, false)
    } catch (cause) {
      if (disposed || actionSeq !== startActionSeq || pushSeq !== startPushSeq) return
      error = sanitizeWorkbenchUiError(cause, '重新连接工作台失败，请稍后重试。')
      emit()
    } finally {
      if (!disposed && actionSeq === startActionSeq) {
        busy = false
        emit()
      }
    }
  }

  const ping = async () => {
    const startActionSeq = ++actionSeq
    const startContextEpoch = contextEpoch
    busy = true
    error = null
    emit()
    try {
      const result = await native.pingWorkbench()
      if (disposed || actionSeq !== startActionSeq || contextEpoch !== startContextEpoch) {
        return
      }
      pingResult = result
      emit()
      const pushAtSyncStart = pushSeq
      const latest = await native.getWorkbenchState()
      if (disposed || actionSeq !== startActionSeq || contextEpoch !== startContextEpoch || pushSeq !== pushAtSyncStart) {
        return
      }
      applyIncomingState(latest, false)
    } catch (cause) {
      if (disposed || actionSeq !== startActionSeq || contextEpoch !== startContextEpoch) {
        return
      }
      pingResult = null
      error = sanitizeWorkbenchUiError(cause, '工作台连通检测失败，请点击重新连接。')
      emit()
    } finally {
      if (!disposed && actionSeq === startActionSeq) {
        busy = false
        emit()
      }
    }
  }

  const dispose = () => {
    disposed = true
    unsubscribe()
  }

  return {
    loadInitial,
    retry,
    ping,
    dispose,
    getUiState: (): WorkbenchBlankHostUiState => ({ state, pingResult, busy, error }),
  }
}

export interface WorkbenchBlankHostProps {
  native: XingmangApi
  onBack?: () => void
  initialState?: WorkbenchStateSnapshot | null
}

export function WorkbenchBlankHost({ native, onBack, initialState = null }: WorkbenchBlankHostProps) {
  const [uiState, setUiState] = useState<WorkbenchBlankHostUiState>({
    state: initialState,
    pingResult: null,
    busy: false,
    error: null,
  })
  const controllerRef = useRef<ReturnType<typeof createWorkbenchBlankHostController> | null>(null)

  useEffect(() => {
    const controller = createWorkbenchBlankHostController(native, setUiState, initialState)
    controllerRef.current = controller
    void controller.loadInitial()
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
    }
  }, [native])

  const handleRetry = useCallback(() => {
    void controllerRef.current?.retry()
  }, [])

  const handlePing = useCallback(() => {
    void controllerRef.current?.ping()
  }, [])

  const { state, pingResult, busy, error } = uiState
  const phase = state?.phase ?? 'unauthenticated'
  const showWarning = phase === 'missing-bundle' || phase === 'failed' || phase === 'disabled'
  const safeReason = state?.reason ? sanitizeWorkbenchUiError(state.reason, '工作台状态异常，请点击重新连接。') : null

  return (
    <main className="v2-main" data-testid="workbench-blank-host" style={{ maxWidth: 820, margin: '48px auto', padding: '0 24px', display: 'grid', gap: 16 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h1 style={{ fontSize: 20, margin: 0 }}>星芒 AI 工作台</h1>
          <p style={{ margin: '6px 0 0', opacity: 0.78 }} data-testid="workbench-phase">
            当前状态：{workbenchPhaseTitle(phase)}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {onBack && (
            <Button size="sm" variant="secondary" testId="workbench-back" onClick={onBack}>
              返回主界面
            </Button>
          )}
          <Button size="sm" variant="secondary" testId="workbench-retry" loading={busy} onClick={() => void handleRetry()}>
            重新连接
          </Button>
          <Button size="sm" variant="primary" testId="workbench-ping" loading={busy} onClick={() => void handlePing()}>
            连通检测
          </Button>
        </div>
      </header>

      {showWarning && safeReason && (
        <Notice tone="warn" title={workbenchPhaseTitle(phase)} body={safeReason} />
      )}

      {error && (
        <Notice tone="bad" title="工作台操作未完成" body={error} />
      )}

      <section data-testid="workbench-details" style={{ display: 'grid', gap: 8, padding: 16, borderRadius: 12, border: '1px solid var(--border-subtle, rgba(128,128,128,0.25))' }}>
        <div>组件版本：v{state?.contractVersion ?? 1} · 组件就绪：{state?.bundlePresent ? '是' : '否'}</div>
        <div>
          当前账号：{state?.lease ? `${state.lease.siteId} / user-${state.lease.userId} / rev-${state.lease.sessionRevision}` : '未绑定账号'}
        </div>
        <div>数据空间：{state?.tenantScopeLabel ?? '尚未分配'}</div>
        <div>
          服务状态：
          {state?.helper
            ? `PID ${state.helper.pid ?? '-'} · ${state.helper.alive ? '运行中' : '已退出'} · 安全防护 ${state.helper.decloudActive ? '已开启' : '未开启'}（已拦截 ${state.helper.blockedCloudAttempts ?? 0} 次）`
            : '0 个进程（未登录或未启动）'}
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
