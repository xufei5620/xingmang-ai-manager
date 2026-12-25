import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'

/** 某一页画不出来时占住主面板；左侧栏还在，随时能去别的地方。 */
export function PageError({ onReload, onHome, onSupport }: { onReload(): void; onHome(): void; onSupport(): void }) {
  return (
    <div className="xm-page-error">
      <img src={emptyBird} alt="" />
      <h1>页面加载失败</h1>
      <p>正在进行的任务不受影响</p>
      <div>
        <Button variant="primary" onClick={onReload}><Icon name="refresh-cw" size={16} />重新加载</Button>
        <Button onClick={onHome}>返回首页</Button>
        <Button variant="quiet" onClick={onSupport}>联系客服</Button>
      </div>
    </div>
  )
}
