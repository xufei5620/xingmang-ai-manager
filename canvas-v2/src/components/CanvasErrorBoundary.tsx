import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw, X } from 'lucide-react'
import './canvas-error-boundary.css'

export interface CanvasErrorBoundaryProps {
  children?: ReactNode
  scope?: 'app' | 'overlay'
  /** Optional friendly Chinese area name shown in the subtitle (e.g. 图层编辑器、时间轴). */
  label?: string
  /** Changing this key clears a caught error automatically when switching project or overlay session. */
  resetKey?: string | number | null
  onReset?(): void
  onClose?(): void
  onError?(error: Error, info: ErrorInfo): void
}

interface CanvasErrorBoundaryState {
  hasError: boolean
  lastResetKey: string | number | null | undefined
}

export class CanvasErrorBoundary extends Component<CanvasErrorBoundaryProps, CanvasErrorBoundaryState> {
  override state: CanvasErrorBoundaryState = {
    hasError: false,
    lastResetKey: this.props.resetKey,
  }

  static getDerivedStateFromError(): Partial<CanvasErrorBoundaryState> {
    return { hasError: true }
  }

  static getDerivedStateFromProps(
    props: CanvasErrorBoundaryProps,
    state: CanvasErrorBoundaryState,
  ): Partial<CanvasErrorBoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { hasError: false, lastResetKey: props.resetKey }
    }
    return null
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info)
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[CanvasErrorBoundary]', this.props.label ?? this.props.scope ?? 'overlay', error, info.componentStack)
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false })
    this.props.onReset?.()
  }

  private handleReload = (): void => {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload()
    }
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children
    const scope = this.props.scope ?? 'overlay'
    const label = this.props.label?.trim()
    const detail = scope === 'app'
      ? '画布主体遇到未预期异常。您可以先重试恢复，或重新加载当前窗口；已保存的项目数据不受影响。'
      : `${label ? `「${label}」` : '当前面板'}遇到未预期异常，画布其余内容仍可正常操作。`
    return (
      <section
        className={`canvas-error-boundary is-${scope}`}
        role="alert"
        aria-live="assertive"
      >
        <span className="canvas-error-boundary-icon" aria-hidden="true">
          <AlertTriangle size={20} />
        </span>
        <h2 className="canvas-error-boundary-title">画布局部渲染异常，点击重试</h2>
        <p className="canvas-error-boundary-detail">{detail}</p>
        <div className="canvas-error-boundary-actions">
          <button type="button" className="is-primary" onClick={this.handleRetry}>
            <RefreshCw size={14} aria-hidden="true" />
            <span>重试</span>
          </button>
          {scope === 'app' && (
            <button type="button" onClick={this.handleReload}>
              <span>重新加载</span>
            </button>
          )}
          {this.props.onClose && (
            <button type="button" onClick={this.props.onClose}>
              <X size={14} aria-hidden="true" />
              <span>关闭</span>
            </button>
          )}
        </div>
      </section>
    )
  }
}
