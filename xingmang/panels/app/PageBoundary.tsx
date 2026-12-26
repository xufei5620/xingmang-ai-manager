import { Component, type ErrorInfo, type ReactNode } from 'react'

interface PageBoundaryProps {
  /** 记进日志用；去掉密钥和个人路径由主进程做。 */
  onFail(error: unknown, componentStack: string): void
  failure: ReactNode
  children: ReactNode
}

/**
 * 每一页外面各包一层：一页画不出来，左侧栏和别的页面照常用。
 * 重新加载靠换 key（见 page-visit.ts），不在这里另记一份状态。
 */
export class PageBoundary extends Component<PageBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.props.onFail(error, info.componentStack ?? '')
  }

  render() {
    return this.state.failed ? this.props.failure : this.props.children
  }
}
