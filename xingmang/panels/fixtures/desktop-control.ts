import alipay from '../assets/payments/alipay.svg'
import type { DesktopOperation, MissingRow, OperatedApp, OperationProgress } from '../pages/desktop-control/types'

export const inventoryApp: OperatedApp = { id: 'inventory', name: '进销存', icon: 'boxes', background: '#1f7a68' }
export const alipayApp: OperatedApp = { id: 'alipay', name: '支付宝', iconUrl: alipay }

export function enteredOrders(done: number): OperationProgress {
  return { verb: '已录入', done, total: 40, unit: '笔' }
}

export const confirmOrders: DesktopOperation = {
  status: 'confirming', kind: 'submit', progress: enteredOrders(38), question: '确认提交 38 笔出库单？', consequence: '提交后更新 9 种商品的库存',
}

export const missingRows: ReadonlyArray<MissingRow> = [
  { id: '17', position: '第 17 行', description: '手工碗，数量 6', field: '商品编号' },
  { id: '29', position: '第 29 行', description: '杯垫套装，数量 10', field: '商品编号' },
]

/** 示例里那个别人家的软件：每一笔依次是日期、单号、商品、数量、金额。 */
export const inventoryOrders: ReadonlyArray<ReadonlyArray<string>> = [
  ['12-21', 'A2041', '青瓷茶杯', '12', '816.00'],
  ['12-21', 'A2042', '米白花瓶', '3', '417.00'],
  ['12-21', 'A2043', '手冲壶', '5', '840.00'],
  ['12-22', 'A2044', '茶叶罐', '8', '864.00'],
  ['12-22', 'A2045', '青瓷茶杯', '20', '1,360.00'],
  ['12-22', 'A2046', '陶土餐盘', '16', '1,088.00'],
  ['12-22', 'A2047', '手冲壶', '2', '336.00'],
  ['12-23', 'A2048', '米白花瓶', '6', '834.00'],
  ['12-23', 'A2049', '茶叶罐', '4', '432.00'],
]
