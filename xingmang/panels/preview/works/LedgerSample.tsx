import { Icon, type IconName } from '../../ui/Icon'
import './samples.css'

// 示例作品，只在预览里用：正式版打开的是客户自己做的文件。
const kinds: ReadonlyArray<{ name: string; icon: IconName; total: number }> = [
  { name: '餐饮', icon: 'utensils', total: 820 },
  { name: '买菜', icon: 'shopping-basket', total: 610 },
  { name: '交通', icon: 'train-front', total: 346 },
  { name: '亲子', icon: 'baby', total: 610 },
]
const week: ReadonlyArray<readonly [string, number]> = [['周五', 96], ['周六', 182], ['周日', 74], ['周一', 238], ['周二', 167], ['周三', 120], ['今天', 12]]
const entries: ReadonlyArray<{ day: string; lines: ReadonlyArray<readonly [string, string, number]> }> = [
  { day: '12 月 24 日', lines: [['餐饮', '早餐', 12]] },
  { day: '12 月 23 日', lines: [['买菜', '超市采购', 68], ['交通', '地铁', 6], ['餐饮', '午餐', 46]] },
  { day: '12 月 22 日', lines: [['亲子', '美术用品', 128], ['买菜', '水果', 39]] },
]
const busiest = Math.max(...week.map(([, amount]) => amount))
const largest = Math.max(...kinds.map(({ total }) => total))

function iconOf(kind: string): IconName {
  return kinds.find(({ name }) => name === kind)?.icon ?? 'tag'
}

export function LedgerSample() {
  return (
    <div className="sample-ledger">
      <div className="totals">
        <span>12 月支出</span>
        <strong>¥{kinds.reduce((sum, { total }) => sum + total, 0).toLocaleString('en-US')}</strong>
        <div className="week">
          {week.map(([day, amount], index) => (
            <div key={day} className={index === week.length - 1 ? 'today' : undefined}>
              <em>{amount === busiest || index === week.length - 1 ? amount : ''}</em>
              <i style={{ height: Math.max(4, amount / busiest * 132) }} />
              <small>{day}</small>
            </div>
          ))}
        </div>
        {kinds.map(({ name, icon, total }) => <div key={name} className="kind"><span><Icon name={icon} size={17} /></span><b>{name}</b><u><i style={{ width: `${total / largest * 100}%` }} /></u><em>¥{total}</em></div>)}
      </div>
      <div className="book">
        <div className="form">
          <label>¥<input placeholder="0" aria-label="金额" /></label>
          <div>{kinds.map(({ name, icon }, index) => <button key={name} type="button" aria-pressed={index === 0}><Icon name={icon} size={16} />{name}</button>)}</div>
          <input className="note" placeholder="备注（选填）" aria-label="备注" />
          <button type="button" className="save">保存</button>
        </div>
        <div className="lines">
          {entries.map(({ day, lines }) => (
            <section key={day}>
              <h4>{day}</h4>
              {lines.map(([kind, text, amount]) => <div key={text}><span><Icon name={iconOf(kind)} size={17} /></span><b>{text}</b><em>¥{amount}</em></div>)}
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
