import type { ReactNode } from 'react'
import symbol from '../assets/brand/symbol-standard.svg'
import sunsetNight from '../assets/scenes/sunset-night.webp'
import sunset from '../assets/scenes/sunset.webp'
import { Icon } from '../ui/Icon'
import { inventoryOrders } from './desktop-control'
import './sample-desktop.css'

const fields = ['日期', '单号', '商品', '数量', '金额'] as const
const columns = ['序号', ...fields] as const
const sections = ['商品', '入库', '出库', '库存', '报表'] as const

interface SampleDesktopProps {
  dark: boolean
  /** 已经录进去几笔。 */
  done: number
  /** 正在填第几格；`submitting` 时五格都填好了，最后的按钮变成“提交”。 */
  field: number
  typing: boolean
  submitting: boolean
  onOpenXingmang(): void
  children: ReactNode
}

/** 示例用的客户桌面和别人家的软件，只给预览和比对用。真实软件里这些都是客户自己的。 */
export function SampleDesktop({ dark, done, field, typing, submitting, onOpenXingmang, children }: SampleDesktopProps) {
  const current = inventoryOrders[done % inventoryOrders.length] ?? []
  const rows = Array.from({ length: Math.min(done, 7) }, (_, index) => done - index)
  return (
    <div className="sample-desktop" style={{ backgroundImage: `url(${dark ? sunsetNight : sunset})` }}>
      <div className="sample-app">
        <div className="sample-app-title"><Icon name="boxes" size={16} /><span>进销存</span><span><Icon name="minus" size={15} /><Icon name="square" size={12} /><Icon name="x" size={15} /></span></div>
        <div className="sample-app-body">
          <div className="sample-app-sections">{sections.map((name) => <span key={name} className={name === '出库' ? 'on' : undefined}>{name}</span>)}</div>
          <div className="sample-app-main">
            <h3>出库单</h3>
            <div className="sample-app-form">
              {fields.map((name, index) => <label key={name}><span>{name}</span><i className={typing && index === field ? 'on' : undefined}>{index <= field || submitting ? current[index] : ''}</i></label>)}
              <em>{submitting ? '提交' : '保存'}</em>
            </div>
            <div className="sample-app-table">
              <div>{columns.map((name) => <span key={name}>{name}</span>)}</div>
              {rows.map((row) => <div key={row}><span>{row}</span>{inventoryOrders[(row - 1) % inventoryOrders.length]?.map((value, index) => <span key={index}>{value}</span>)}</div>)}
            </div>
          </div>
        </div>
      </div>
      {children}
      <div className="sample-taskbar">
        <button type="button" title="打开星芒 AI" aria-label="打开星芒 AI" onClick={onOpenXingmang}><img src={symbol} height={19} alt="" /></button>
        <span><Icon name="wifi" size={17} /></span>
        <span><Icon name="volume-2" size={17} /></span>
        <time>19:46<br />2026/12/23</time>
      </div>
    </div>
  )
}
