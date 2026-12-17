import { Component, type ErrorInfo, type ReactNode } from 'react'
import type { XingmangApi } from '../../../../electron/ipc-contract'
import { Splash } from '../auth/Splash'
import { buildFailureBoundaryReport } from './failure-report'
import { PageLoadError } from './page-load'

interface FailureBoundaryState { failed: boolean; reload: boolean }

/** 出错页「重新开始」：按需加载的那几页没读进来时，再渲染一遍还是同一个失败，要重新加载界面（接手 #2375 第 4 件）。 */
export function failureBoundaryStateFor(error: unknown): FailureBoundaryState {
  return { failed: true, reload: error instanceof PageLoadError }
}

export class FailureBoundary extends Component<{ native: XingmangApi; children: ReactNode; resetKey?: string }, FailureBoundaryState> {
  state = { failed: false, reload: false }
  static getDerivedStateFromError(error: unknown) { return failureBoundaryStateFor(error) }
  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, reload: false })
    }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    void this.props.native.reportRendererError(buildFailureBoundaryReport(error, info.componentStack)).catch(() => undefined)
  }
  render() {
    return this.state.failed
      ? <Splash phase="界面加载失败" error="本机已保存的数据不受影响。请重新打开界面，未保存的内容需重新填写。" onRetry={() => {
        if (this.state.reload) window.location.reload()
        else this.setState({ failed: false, reload: false })
      }} />
      : this.props.children
  }
}
