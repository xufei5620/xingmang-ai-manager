import { firstReleaseFeatures } from '../../fixtures/open-features'
import { loadingBalanceAccount, lowBalanceAccount, maintenanceNotice, offlineNotice, unreadBalanceAccount } from '../../fixtures/shell'
import type { PreviewPage } from '../preview-page'
import { monday, weekday } from '../sample-scenes'

/** 左侧栏、提示条和重新登录这些不属于哪一页的样子，底下垫的是首页。 */
const shell: PreviewPage = {
  scenarios: {
    状况1_网络断开: { scene: monday, notice: offlineNotice },
    状况2_服务维护: { scene: monday, notice: maintenanceNotice },
    状况3_余额不足: { scene: monday, account: lowBalanceAccount },
    状况4_登录过期: { scene: monday, dialog: 'relogin' },
    状况5_页面加载失败: { pageFailed: true },
    状况6_余额读取失败: { scene: monday, account: unreadBalanceAccount },
    状况7_余额读取中: { scene: monday, account: loadingBalanceAccount },
    先开放1_首页: { scene: monday, openFeatures: firstReleaseFeatures },
    先开放3_账号菜单: { scene: monday, openFeatures: firstReleaseFeatures, open: 'Alex 的账号' },
    先开放4_添加内容: { scene: monday, openFeatures: firstReleaseFeatures, open: '添加内容' },
    先开放5_搜索: { scene: monday, openFeatures: firstReleaseFeatures, dialog: 'search' },
    先开放_深色: { theme: 'dark', scene: { ...monday, time: 'night' }, openFeatures: firstReleaseFeatures },
    提示条: { scene: monday, toast: { text: '语音包已删除，释放 241 MB', actionLabel: '撤销' } },
  },
}

export default shell
