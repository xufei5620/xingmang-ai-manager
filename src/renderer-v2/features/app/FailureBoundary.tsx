import { Component, type ErrorInfo, type ReactNode } from 'react'
import type { XingmangApi } from '../../../../electron/ipc-contract'
import { Button, Notice } from '../../ui'
import { Splash } from '../auth/Splash'
import { buildFailureBoundaryReport } from './failure-report'
import { PageLoadError } from './page-load'

interface FailureBoundaryState { failed: boolean; reload: boolean }

/** 出错页「重新开始」：按需加载的那几页没读进来时，再渲染一遍还是同一个失败，要重新加载界面（接手 #2375 第 4 件）。 */
export function failureBoundaryStateFor(error: unknown): FailureBoundaryState {
  return { failed: true, reload: error instanceof PageLoadError }
}

export class FailureBoundary extends Component<{ native: XingmangApi; children: ReactNode; page?: boolean }, FailureBoundaryState> {
  state = { failed: false, reload: false }
  static getDerivedStateFromError(error: unknown) { return failureBoundaryStateFor(error) }
  componentDidCatch(error: Error, info: ErrorInfo) {
    void this.props.native.reportRendererError(buildFailureBoundaryReport(error, info.componentStack)).catch(() => undefined)
  }
  render() {
    if (!this.state.failed) return this.props.children
    const retry = () => {
      if (this.state.reload) window.location.reload()
      else this.setState({ failed: false, reload: false })
    }
    const title = '界面加载失败'
    const message = '本机已保存的数据不受影响。请重新打开界面，未保存的内容需重新填写。'
    // 各页在原位置重试，不再嵌入一套启动窗口，也不在切到其他页时自动重试出错的后台页。
    if (this.props.page) return <Notice tone="bad" title={title} testId="page-failure"
      body={this.state.reload ? message : '本机已保存的数据不受影响。'}
      actions={this.state.reload
        ? <Button onClick={retry} testId="startup-splash-retry">重新开始</Button>
        : <Button onClick={retry} testId="page-failure-retry">重试</Button>} />
    return <Splash phase={title} error={message} onRetry={retry} />
  }
}
