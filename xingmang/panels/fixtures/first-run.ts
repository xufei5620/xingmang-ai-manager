import type { SidebarAccount } from '../app/types'
import type { InstallTarget, InstallView, PendingBalance, PendingMessageView } from '../pages/first-run/types'
import { sidebarAccount } from './shell'

// 界面稿“第一次打开”“旧版升级”里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。

export interface FirstRunFixture {
  page: 'home' | 'pending' | 'folder'
  theme?: 'dark'
  providerId?: 'deepseek' | 'codex'
  account?: SidebarAccount
  text?: string
  sampleLabel?: string
  install?: InstallView
  switchedFrom?: InstallTarget
  message?: PendingMessageView
  editing?: boolean
  balance?: PendingBalance
  upgrade?: { toolCount: number }
}

export const deepseekTarget: InstallTarget = { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' }
export const newAccount: SidebarAccount = { ...sidebarAccount, balance: '0.00', neverRecharged: true, unreadCount: 0 }
const rechargedAccount: SidebarAccount = { ...newAccount, balance: '100.00', neverRecharged: false }

const sampleTask = '每周一汇总上周的订单、评价和同行价格，生成经营周报'
const sampleLabel = '示例数据，3 个文件'
const message: PendingMessageView = { text: sampleTask, attachments: [], sampleLabel }
const empty: PendingBalance = { amount: '0.00', state: 'empty' }
const recharged: PendingBalance = { amount: '100.00', state: 'recharged' }
const downloading: InstallView = { status: 'installing', stage: 'download', percent: 36 }
const installing: InstallView = { status: 'installing', stage: 'install', percent: 80 }
const diskFull: InstallView = { status: 'failed', failure: 'disk', percent: 12, disk: { volume: 'C 盘', required: '1.2 GB', available: '0.4 GB' } }
const blocked: InstallView = { status: 'failed', failure: 'blocked', percent: 71 }

export const firstRunFixtures: Readonly<Record<string, FirstRunFixture>> = {
  第一次打开01_首页安装中: { page: 'home', install: downloading },
  第一次打开02_选好任务附示例数据: { page: 'home', install: downloading, text: sampleTask, sampleLabel },
  第一次打开03_等待Windows授权: { page: 'home', install: { status: 'authorizing' } },
  第一次打开04_网络中断: { page: 'home', install: { status: 'failed', failure: 'network', percent: 38 } },
  第一次打开05_被安全软件拦截: { page: 'home', install: blocked },
  第一次打开06_空间不足: { page: 'home', install: diskFull },
  第一次打开07_安装完成: { page: 'home', install: { status: 'ready' } },
  第一次打开08_安装前已发送: { page: 'pending', install: installing, message, balance: empty },
  第一次打开09_修改和补充: { page: 'pending', install: installing, message, editing: true, balance: empty },
  第一次打开10_安装中先充值: { page: 'pending', account: rechargedAccount, install: installing, message, balance: recharged },
  第一次打开11_未获得授权: { page: 'pending', install: { status: 'failed', failure: 'authorization', percent: 74 }, message },
  第一次打开12_被安全软件拦截: { page: 'pending', install: blocked, message },
  第一次打开13_余额不足: { page: 'pending', install: { status: 'ready' }, message: { ...message, failure: 'balance' }, balance: empty },
  第一次打开14_充值后由您发送: { page: 'pending', account: rechargedAccount, install: { status: 'ready' }, message: { ...message, failure: 'balance' }, balance: recharged },
  第一次打开15_选择文件夹或示例: { page: 'folder', account: rechargedAccount, text: sampleTask },
  第一次打开22_默认AI未开通: { page: 'home', providerId: 'codex', switchedFrom: deepseekTarget },
  第一次打开23_发送失败: { page: 'pending', account: rechargedAccount, install: { status: 'ready' }, message: { ...message, failure: 'service' } },
  第一次打开24_发送时网络中断: { page: 'pending', account: rechargedAccount, install: { status: 'ready' }, message: { ...message, failure: 'network' } },
  第一次打开_深色1_首页: { page: 'home', theme: 'dark', install: downloading },
  第一次打开_深色2_安装前已发送: { page: 'pending', theme: 'dark', install: installing, message, balance: empty },
  第一次打开_深色3_空间不足: { page: 'home', theme: 'dark', install: diskFull },
  旧版升级1_提示安装配置的新位置: { page: 'home', providerId: 'codex', account: sidebarAccount, upgrade: { toolCount: 3 } },
  旧版升级_深色: { page: 'home', theme: 'dark', providerId: 'codex', account: sidebarAccount, upgrade: { toolCount: 3 } },
}
