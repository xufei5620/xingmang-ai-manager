import { RefreshCw } from 'lucide-react'
import type { AccountSessionState } from '../../../../electron/ipc-contract'
import { accountSupports } from '../../../../src/renderer-v2/account-context'
import { walletDollars } from './state'

interface AccountStripProps {
  session: AccountSessionState
  balance: number | null
  reload: () => void
  onRecharge: () => void
  onLogout: () => void
  exitState: 'ready' | 'busy' | 'failed'
}

export function AccountStrip({ session, balance, reload, onRecharge, onLogout, exitState }: AccountStripProps) {
  const { account } = session
  if (!session.authenticated || !account || session.restoring) return null
  // 登录简档通常不带邮箱。只用当前账号已提供的信息，不读取登录表单或另查个人资料。
  const email = 'email' in account && typeof account.email === 'string' ? account.email.trim() : ''
  const name = account.username.trim() || email || `账号 ${account.userId}`
  const busy = exitState === 'busy'
  return (
    <div className="xm-wallet xm-account-strip">
      <div className="xm-account-line">
        <div className="xm-account-person">
          <span className="xm-account-avatar" aria-hidden="true">{Array.from(name)[0].toUpperCase()}</span>
          <div className="xm-account-identity">
            <strong dir="auto">{name}</strong>
            {email && email.toLowerCase() !== name.toLowerCase() && <small dir="auto">{email}</small>}
          </div>
        </div>
        <div className="xm-account-actions">
          <div className="xm-account-balance" aria-live="polite">
            <small>余额</small>
            {balance !== null && Number.isFinite(balance)
              ? <strong>{walletDollars(balance)}</strong>
              : <button type="button" className="xm-wallet-quiet" onClick={reload} disabled={busy} aria-label="刷新余额">
                  —<RefreshCw size={13} aria-hidden="true" />
                </button>}
          </div>
          <button type="button" className="xm-wallet-primary" onClick={onRecharge}
            disabled={busy || !accountSupports(session, 'supportsBilling')}>充值</button>
          <button type="button" onClick={onLogout} disabled={busy}>{busy ? '正在退出…' : '退出登录'}</button>
        </div>
      </div>
      {exitState === 'failed' && <p role="alert" className="xm-wallet-warning">退出登录失败，请重试。</p>}
    </div>
  )
}
