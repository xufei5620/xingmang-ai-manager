import type { AppAttention, AppCenterItem, AppCenterWork, AppCenterWorkOption } from '../pages/app-center/types'
import type { AppCenterAppId } from '../../core/app-center-contract'
import { Icon } from '../ui/Icon'

// 界面稿里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。
const available = { status: 'available', reason: null } as const

export const appCenterItems: ReadonlyArray<AppCenterItem> = [
  { appId: 'workbench', displayName: '智能编程', availability: available, inMyApps: true },
  { appId: 'canvas', displayName: '无限画布', availability: available, inMyApps: true },
  { appId: 'companion', displayName: 'Bot', availability: available, inMyApps: true },
  { appId: 'compare', displayName: 'AI 群聊', availability: available, inMyApps: true },
  { appId: 'mail', displayName: '邮件汇报', availability: available, inMyApps: true },
  { appId: 'remote', displayName: '手机遥控', availability: available, inMyApps: false },
]

export const appCenterAttention: Readonly<Partial<Record<AppCenterAppId, AppAttention>>> = {
  workbench: { kind: 'waiting', count: 1 },
  companion: { kind: 'waiting', count: 3 },
  mail: { kind: 'waiting', count: 3 },
}

/** 没连邮箱时，邮件汇报不报数，Bot 里也少了邮件那一项。 */
export const appCenterAttentionWithoutMail: Readonly<Partial<Record<AppCenterAppId, AppAttention>>> = {
  workbench: { kind: 'waiting', count: 1 },
  companion: { kind: 'waiting', count: 2 },
}

const spending = [24, 36, 16, 48, 30, 42, 21] as const
const categories = [['餐饮', 820], ['买菜', 610], ['交通', 346], ['亲子', 610]] as const

function LedgerPreview() {
  return (
    <span style={{ height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(150deg, #f5efe4, #e3d6bf)' }}>
      <span style={{ display: 'block', width: 280, height: 570, borderRadius: 42, padding: 9, background: '#16243d', boxShadow: '0 22px 50px #12294d3d' }}>
        <span style={{ display: 'block', height: 552, borderRadius: 34, overflow: 'hidden', background: '#fffdf9', color: '#2b211a' }}>
          <span style={{ display: 'flex', alignItems: 'center', height: 38, padding: '0 22px', fontSize: 13, fontWeight: 600 }}><span style={{ flex: 1 }}>15:21</span><Icon name="wifi" size={14} /></span>
          <span style={{ display: 'block', padding: '14px 20px' }}>
            <span style={{ color: '#64728a', fontSize: 13 }}>本月支出</span>
            <b style={{ display: 'block', fontSize: 36, lineHeight: 1.3 }}>¥2,386</b>
            <span style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 120, margin: '18px 0 8px' }}>
              {spending.map((height, index) => <i key={index} style={{ flex: 1, height: height * 2.4, borderRadius: 6, background: index === 3 ? '#22477c' : '#c9d8ea' }} />)}
            </span>
            {categories.map(([name, amount]) => <span key={name} style={{ display: 'flex', alignItems: 'center', height: 44, borderTop: '1px solid #edf1f6' }}><span style={{ flex: 1 }}>{name}</span><b>{`¥${amount}`}</b></span>)}
            <span style={{ display: 'grid', placeItems: 'center', marginTop: 14, height: 46, borderRadius: 13, background: '#22477c', color: '#fff', fontWeight: 600 }}>保存</span>
          </span>
        </span>
      </span>
    </span>
  )
}

export const appCenterWorks: ReadonlyArray<AppCenterWork> = [
  { id: 'ledger', title: '记账小工具', kind: 'web', icon: 'wallet', background: '#f3ebdd', inSidebar: false, previewContent: <LedgerPreview /> },
]

export const appCenterRecentWorks: ReadonlyArray<AppCenterWorkOption> = [
  { id: 'sign-up', title: '活动报名表', icon: 'clipboard-list', finished: true },
  { id: 'sales', title: '每日销售报表', icon: 'chart-column', finished: false },
  { id: 'shop', title: '小店官网', icon: 'globe', finished: true },
  { id: 'pottery', title: '陶艺课预约', icon: 'calendar-check', finished: false },
]
