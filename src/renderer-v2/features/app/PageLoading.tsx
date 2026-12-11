// 按需加载的页面和聊天页读记录共用这一块：提供低饱和结构化 Shimmer 骨架屏，淘汰干字转圈；
// 减动效与高对比度下自动静帧，保留无障碍 status 播报与 route-loading 契约。
export function PageLoading() {
  return (
    <div className="v2-business-loading v2-route-skeleton" role="status" aria-busy="true" data-testid="route-loading">
      <span className="xm-visually-hidden">正在加载页面…</span>
      <div className="v2-route-skeleton-head" aria-hidden="true">
        <span className="v2-shimmer-bar v2-route-skeleton-title" />
        <span className="v2-shimmer-bar v2-route-skeleton-sub" />
      </div>
      <div className="v2-route-skeleton-grid" aria-hidden="true">
        <div className="v2-route-skeleton-card">
          <span className="v2-shimmer-bar is-short" />
          <span className="v2-shimmer-bar is-wide" />
          <span className="v2-shimmer-bar is-mid" />
        </div>
        <div className="v2-route-skeleton-card">
          <span className="v2-shimmer-bar is-short" />
          <span className="v2-shimmer-bar is-wide" />
          <span className="v2-shimmer-bar is-mid" />
        </div>
      </div>
      <div className="v2-route-skeleton-list" aria-hidden="true">
        <span className="v2-shimmer-bar is-row" />
        <span className="v2-shimmer-bar is-row" />
        <span className="v2-shimmer-bar is-row is-mid" />
      </div>
    </div>
  )
}
