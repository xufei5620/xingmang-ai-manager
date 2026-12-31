import { describe, expect, it } from 'vitest'
import { allFeatures, firstReleaseFeatures } from '../fixtures/open-features'
import { searchEntries } from '../fixtures/shell'
import { pageSearchEntries } from './navigation'
import { describeSearch, matchSearchEntries } from './SearchDialog'
import { settingsSectionIds, settingsSections } from './settings'

describe('search matching', () => {
  it('offers each settings page and takes common wording to the relevant setting first', () => {
    const first = (query: string) => matchSearchEntries(pageSearchEntries, allFeatures, query)[0]?.label
    for (const section of settingsSectionIds) {
      const { label } = settingsSections[section]
      expect(first(label), label).toBe(label)
    }
    expect(first('外观')).toBe('外观设置')
    expect(first('设置')).toBe('设置')
    expect(first('深色')).toContain('深色')
    expect(first('夜间')).toBe(first('深色'))
    expect(first('记住密码')).toContain('记住密码')
    expect(first('关闭窗口时')).toContain('关闭窗口时')
    expect(first('字体大小')).toContain('字号')
    expect(first('开机启动')).toContain('开机自动启动')
    for (const tool of ['Codex', 'claude', 'DeepSeek', 'grok', 'Antigravity', 'WorkBuddy']) expect(first(tool), tool).toBe('AI 智能体')
  })

  it('routes proxy searches to network settings without exposing unavailable pages', () => {
    const target = matchSearchEntries(pageSearchEntries, allFeatures, '代理')[0]
    expect(target?.setting).toMatchObject({ section: 'network', label: '网络设置', selector: '.xm-settings-header h1' })
    const limited = Object.assign(new Set(allFeatures), { settingsSections: new Set(['general']) })
    expect(matchSearchEntries(pageSearchEntries, limited, '代理')).toEqual([])
  })

  it('ranks the billing preference ahead of the usage filter for its old name', () => {
    const targets = (query: string) => matchSearchEntries(pageSearchEntries, allFeatures, query).map((entry) => entry.setting)
    const preference = { section: 'subscription', label: '扣费顺序', selector: '.plan-preference' }
    expect(targets('扣费方式')[0]).toMatchObject(preference)
    expect(targets('扣费顺序')[0]).toMatchObject(preference)
    expect(targets('全部扣费方式')[0]).toMatchObject({ section: 'usage', tab: 'records' })
  })

  it('can find every shipped setting and its visible choices within the seven results', () => {
    // 独立列出各页实际显示的名字。不要从被测索引生成这份名单，漏登时用例才会红。
    const labels = {
      profile: '退出登录|更换头像|修改昵称|用户名|复制用户名|邮箱|安全|密码|修改密码|设置新密码|记住密码|登录设备|本机|退出其他设备',
      recharge: '充值金额|自定义金额|支付方式|当前余额|充值后余额|立即支付|使用充值码|充值记录',
      subscription: '当前额度|选择套餐|支付方式|有效期至|扣费顺序|优先使用订阅|优先使用余额|仅使用订阅|仅使用余额|订阅记录',
      usage: '概览|近 7 天|总用量|用量分布|AI|模型|最近使用|使用记录|全部 AI|全部扣费方式|搜索请求编号|搜索对话或请求编号|导出|按对话|按请求',
      orders: '订单|全部时间|全部类型|全部状态|已支付|待支付|待确认|已过期|支付失败|搜索订单号|发票|可开票金额|开发票|开票设置|发票抬头|发票类型|普通发票|专用发票|接收邮箱|开票记录',
      'api-keys': '新建|已创建|接入信息|启用|更多|复制|改额度|删除',
      conversation: '工作设置|工作文件夹|自定义指令|提交代码时不添加 AI 署名|命令行工具始终安装最新版本',
      general: '启动与关闭|开机自动启动|关闭窗口时|每次询问|最小化到托盘|收到菜单栏|退出程序|启动时检查运行环境|通知|桌面通知|任务完成或需要确认|任务中断|余额不足|安装与更新结果|公告与活动',
      appearance: '恢复默认|主题|浅色|深色|跟随系统|字号|界面大小|90%|100%|110%|125%|大字模式|显示|减少动画|增强对比度|硬件加速',
      shortcuts: '快捷键|新建对话|搜索页面、设置和对话|打开设置|帮助与客服|关闭弹窗',
      network: '网络|线路|自动|线路 1|线路 2|切换线路后提醒重启工具|下载|下载源|国内|官方',
      privacy: '占用空间|作品|对话|备份与日志|清理|素材文件夹|备份与迁移|工具配置备份|查看备份|隐私|自动发送错误报告|匿名使用统计|运行日志|查看运行日志',
      updates: '当前版本|更新内容|检查更新|下载更新|重启更新|重新安装|重新下载|更新|启动时检查更新|自动下载更新',
    }
    for (const [section, names] of Object.entries(labels)) {
      for (const name of names.split('|')) {
        const found = matchSearchEntries(pageSearchEntries, allFeatures, name)
        expect(found.map((entry) => entry.setting?.section), name).toContain(section)
      }
    }
  })

  it('targets the current settings layout and omits unavailable privacy controls', () => {
    const unavailable = new Set(['sendErrorReports', 'shareUsageStatistics'])
    for (const query of ['开源许可', '查看开源许可', '开源协议', '自动发送错误报告', '匿名使用统计']) {
      expect(matchSearchEntries(pageSearchEntries, allFeatures, query, unavailable), query).toEqual([])
    }
    const first = (query: string) => matchSearchEntries(pageSearchEntries, allFeatures, query)[0]?.setting
    expect(first('已创建')).toMatchObject({ section: 'api-keys', label: 'API Key', selector: '.xm-settings-header h1' })
    expect(first('检查更新')).toMatchObject({ section: 'updates', selector: '.settings-update-summary' })
    expect(first('启动时检查更新')).toMatchObject({ section: 'updates', label: '启动时检查新版本' })
  })

  it('only offers the controls available for the current usage view', () => {
    const requestsOnly = new Set(['supportsConversations'])
    for (const query of ['按对话', '按请求', '搜索对话或请求编号']) {
      expect(matchSearchEntries(pageSearchEntries, allFeatures, query, requestsOnly), query).toEqual([])
    }
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '搜索请求编号', requestsOnly)[0]?.label).toBe('搜索请求编号')
    for (const query of ['按请求', '按对话', '搜索对话或请求编号']) {
      expect(matchSearchEntries(pageSearchEntries, allFeatures, query)[0]?.label).toBe(query)
    }
  })

  it('uses the actual settings pages, device and account capabilities instead of a shared feature flag', () => {
    const features = Object.assign(new Set(allFeatures), {
      settingsSections: new Set(['general', 'profile', 'orders', 'privacy']),
      unavailableSettings: new Set(['storage', 'invoice']),
    })
    const unavailable = new Set(['supportsLoginDevices', 'launchAtLogin'])
    for (const query of ['外观', '深色', 'API Key', '开机启动', '登录设备', '自动分工', '发票抬头', '素材文件夹', '企业网络证书', '卸载星芒 AI']) {
      expect(matchSearchEntries(pageSearchEntries, features, query, unavailable), query).toEqual([])
    }
    expect(matchSearchEntries(pageSearchEntries, features, '记住密码', unavailable)[0]?.setting?.section).toBe('profile')
    expect(matchSearchEntries(pageSearchEntries, firstReleaseFeatures, '记住密码')).toEqual([])
  })

  it('keeps settings accessible among many conversations even when the host passes only normal pages', () => {
    const conversations = Array.from({ length: 20 }, (_, index) => ({ id: `conversation:${index}`, label: '深色', page: 'history' as const, icon: 'message-circle' as const }))
    const results = matchSearchEntries(conversations, allFeatures, '深色')
    expect(results).toHaveLength(7)
    expect(results[0]?.setting?.section).toBe('appearance')
    expect(results[1]?.id).toBe('conversation:0')
    expect(matchSearchEntries(conversations, allFeatures, '设置')[0]?.id).toBe('settings')
  })

  it('shows the first seven entries before anything is typed', () => {
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '  ')).toEqual(pageSearchEntries.slice(0, 7))
  })

  it('matches names without caring about case, and hidden keywords', () => {
    expect(matchSearchEntries(pageSearchEntries, allFeatures, 'bot').map(({ id }) => id)).toEqual(['bots'])
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '安装').map(({ id }) => id)).toEqual(['agents'])
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '不存在')).toEqual([])
  })

  it('finds settings only when the settings dialog is available', () => {
    const found = matchSearchEntries(pageSearchEntries, allFeatures, ' 设置 ')
    expect(found[0]?.id).toBe('settings')
    // Everything after the dialog itself is one of its own sections, never a second copy of the dialog.
    expect(found.slice(1).every(({ setting }) => setting)).toBe(true)
    expect(matchSearchEntries(pageSearchEntries, firstReleaseFeatures, '设置')).toEqual([])
  })

  it('never finds a page that is not open yet', () => {
    expect(matchSearchEntries(searchEntries, firstReleaseFeatures, '').map(({ label }) => label)).toEqual(['首页', '历史对话', '陶艺课预约', '每日销售报表', '竞品价格表', '订单表格', '记账小工具'])
    expect(matchSearchEntries(searchEntries, firstReleaseFeatures, '画布')).toEqual([])
    expect(matchSearchEntries(searchEntries, new Set(), '').map(({ id }) => id)).toEqual(['home'])
  })

  it('only offers to search what can be found', () => {
    expect(describeSearch(allFeatures)).toBe('搜索页面、设置和对话')
    expect(describeSearch(firstReleaseFeatures)).toBe('搜索页面和对话')
    expect(describeSearch(new Set())).toBe('搜索页面')
  })
})
