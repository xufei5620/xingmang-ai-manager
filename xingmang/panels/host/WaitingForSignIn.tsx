import emptyBird from '../assets/illustrations/empty-bird.png'
import { Button } from '../ui/controls'
import { Icon } from '../ui/Icon'
import type { SignInRetry } from './use-sign-in-retry'

/**
 * 上次的登录还没恢复好，要账号的页面读不了东西。这时各页只会得到“请先登录”，
 * 客户会以为账号没了，所以由外面统一占住这一页，连上以后再让它自己读。
 */
export function WaitingForSignIn({ offline }: { readonly offline: SignInRetry | undefined }) {
  return (
    <div className="xm-page-error" role="status">
      <img src={emptyBird} alt="" />
      <h1>{offline ? offline.title : '正在恢复登录'}</h1>
      {offline && <p>连上后自动登录</p>}
      {offline && (
        <div>
          <Button variant="primary" disabled={offline.retrying} onClick={offline.retry}><Icon name="refresh-cw" size={16} />{offline.retrying ? '正在重试' : '重试'}</Button>
        </div>
      )}
    </div>
  )
}
