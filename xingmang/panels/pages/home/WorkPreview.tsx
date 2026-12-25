import matcha from '../../assets/samples/matcha.webp'
import perfumeBanner from '../../assets/samples/perfume-banner.webp'
import potteryGlaze from '../../assets/samples/pottery-glaze.webp'
import potteryKids from '../../assets/samples/pottery-kids.webp'
import potteryWheel from '../../assets/samples/pottery-wheel.webp'
import type { RecentWork } from './types'

// 这几张是示例作品的样子。接上真实数据以后，这里换成作品自己的预览图。
const orders = [['12-23', '小满', '268'], ['12-23', '阿树', '136'], ['12-22', '林夏', '520'], ['12-22', '老周', '88'], ['12-21', '可可', '312']] as const
const spending = [24, 36, 16, 48, 30, 42, 21] as const
const photos = [[potteryWheel, '西湖-早上-01'], [potteryGlaze, '西湖-早上-02'], [potteryKids, '灵隐寺-01'], [matcha, '灵隐寺-02']] as const

export function WorkPreview({ kind }: { kind: RecentWork['preview'] }) {
  if (kind === 'orders') {
    return (
      <span className="work-orders">
        <span className="heading"><span>日期</span><span>客户</span><span>金额</span></span>
        {orders.map(([date, customer, amount]) => <span key={`${date}${customer}`}><span>{date}</span><span>{customer}</span><b>¥{amount}</b></span>)}
      </span>
    )
  }
  if (kind === 'ledger') {
    return (
      <span className="work-ledger">
        <span className="caption">本月支出</span>
        <b className="total">¥2,386</b>
        <span className="bars">{spending.map((height, index) => <i key={index} style={{ height, background: index === 3 ? '#22477c' : '#c9d8ea' }} />)}</span>
        <span className="line"><span>餐饮</span><b>¥820</b></span>
      </span>
    )
  }
  if (kind === 'photos') {
    return (
      <span className="work-photos">
        {photos.map(([url, name]) => <span key={name} style={{ backgroundImage: `url("${url}")` }}><span>{name}</span></span>)}
      </span>
    )
  }
  return (
    <span className="work-banner">
      <span className="bar"><b>橙与瓶</b><span>香水</span><span>购买方式</span></span>
      <span className="picture" style={{ backgroundImage: `url("${perfumeBanner}")` }}><b>夏天，<br />装进瓶子里</b></span>
    </span>
  )
}
