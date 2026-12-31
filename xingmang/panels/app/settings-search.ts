import type { OpenFeatures } from './features'
import { isSettingsSectionOpen, settingsSectionIds, settingsSections, type SettingsSectionId } from './settings'

interface Setting {
  label: string
  aliases?: string
  /** 只用这里写死的选择器。普通设置行和标题直接按名字定位。 */
  selector?: string
  tab?: 'invoices' | 'records'
  requires?: string
}

export interface SettingMatch extends Setting {
  section: SettingsSectionId
}

function row(label: string, aliases?: string, requires?: string): Setting {
  return { label, aliases, requires }
}

function block(label: string, selector: string, aliases?: string): Setting {
  return { label, selector, aliases }
}

// 密钥现在按使用情况分组，不能再定位到旧的“已创建”标题，也不从客户的密钥名取词。
const pageAliases: Partial<Record<SettingsSectionId, string>> = {
  'api-keys': '已创建 接入信息 接口地址 启用 复制 改额度 删除 更多',
  privacy: '运行日志',
  network: '代理',
}

const privacyControls = [
  row('隐私'), row('自动发送错误报告', '错误上报', 'sendErrorReports'), row('匿名使用统计', undefined, 'shareUsageStatistics'),
  row('登录后的版本报告'),
]

// 只收固定的设置名，不拿客户的对话、账号资料、文件名或订单做索引。子选项指向所属的控件，不代客户点它。
const items: Record<SettingsSectionId, readonly Setting[]> = {
  profile: [
    block('退出登录', '.xm-settings-header button', '退出账号 登出'),
    block('更换头像', '.account-avatar', '头像'),
    { ...block('修改昵称', '.account-name', '昵称 改名'), requires: 'supportsDisplayNameUpdate' },
    row('用户名', '复制用户名'), row('邮箱'), row('安全', undefined, 'security'),
    row('密码', '修改密码 设置新密码 设置密码', 'supportsChangePassword'),
    row('记住密码', '保存密码', 'supportsRememberLogin'),
    row('登录设备', '本机 退出其他设备', 'supportsLoginDevices'),
  ],
  recharge: [
    block('充值金额', '#recharge-amount', '金额'), block('自定义金额', '.recharge-amounts .other, .recharge-custom'),
    block('支付方式', '#purchase-method', '付款方式 支付宝 微信支付'),
    block('当前余额', '.purchase-pay', '充值后余额 立即支付'),
    block('使用充值码', '.xm-settings-header button', '兑换 兑换码'),
    block('充值记录', '.rec-section'),
  ],
  subscription: [
    block('当前额度', '.plan-current', '到期'), block('选择套餐', '#plan-title', '购买套餐'),
    block('支付方式', '#purchase-method', '付款方式 余额支付'),
    block('有效期至', '.purchase-pay', '立即支付'),
    block('扣费顺序', '.plan-preference', '扣费方式 优先使用订阅 优先使用余额 仅使用订阅 仅使用余额'),
    block('订阅记录', '.rec-section'),
  ],
  usage: [
    block('概览', '.xm-settings-header [role="radiogroup"]'), block('总用量', '.usage-total', '近7天'),
    block('用量分布', '.usage-shares', 'AI 模型'), block('最近使用', '.rec-section'),
    ...[
      block('使用记录', '.xm-settings-header [role="radiogroup"]', '用量记录'),
      block('全部 AI', '.rec-chip[aria-label^="AI，"]'), block('全部扣费方式', '.rec-chip[aria-label^="扣费方式，"]', '未扣费 不确定 退款'),
      block('导出', '.rec-export', '导出用量'),
    ].map((setting) => ({ ...setting, tab: 'records' as const })),
  ],
  orders: [
    block('订单', '.xm-settings-header [role="radiogroup"]', '订单记录'),
    block('全部时间', '.rec-chip[aria-label^="时间，"]'), block('全部类型', '.rec-chip[aria-label^="类型，"]'),
    block('全部状态', '.rec-chip[aria-label^="状态，"]', '已支付 待支付 待确认 已过期 支付失败'),
    block('搜索订单号', '.rec-search', '订单编号'),
    ...[
      block('发票', '.xm-settings-header [role="radiogroup"]'), block('可开票金额', '.invoice-available', '开发票'),
      row('开票设置'), row('发票抬头', '管理抬头 税号'), row('发票类型', '普通发票 专用发票'),
      row('接收邮箱'), row('开票记录', '发票记录'),
    ].map((setting) => ({ ...setting, tab: 'invoices' as const, requires: 'invoice' })),
  ],
  'api-keys': [
    block('新建', '.xm-settings-header button', '新建密钥 创建 API Key'),
  ],
  conversation: [
    row('工作设置'), row('工作文件夹', '工作目录 更改'), row('自定义指令', '编辑 指令'),
    row('只在项目文件夹内写入', 'Claude Code 修改文件 写入范围', 'claudeWritesInsideProject'),
    row('提交代码时不添加 AI 署名', '署名', 'omitAiSignature'), row('命令行工具始终安装最新版本', '自动更新工具'),
  ],
  'desktop-control': [
    row('由 AI 操作本机应用'), row('系统授权', '辅助功能 屏幕录制'), row('允许的应用', '添加应用'),
    row('操作保护'), row('使用鼠标或键盘时自动暂停'), row('提交、付款和删除前确认'), row('停止操作'),
  ],
  general: [
    row('启动与关闭'), row('开机自动启动', '开机启动 自动启动 开机自启 自启动 登录时启动', 'launchAtLogin'),
    row('关闭窗口时', '每次询问 最小化到托盘 收到菜单栏 退出程序 关窗口 关闭行为'),
    row('启动时检查运行环境'), row('通知'), row('桌面通知'),
    row('任务完成或需要确认', undefined, 'notifyTaskAttention'), row('任务中断', undefined, 'notifyTaskInterrupted'),
    row('余额不足', undefined, 'notifyLowBalance'), row('安装与更新结果', undefined, 'notifyInstallResults'),
    row('公告与活动', undefined, 'notifyAnnouncements'),
  ],
  appearance: [
    block('恢复默认', '.xm-settings-header button', '重置外观'),
    { ...block('主题', '.settings-themes'), requires: 'theme' },
    row('浅色', '白天模式 亮色', 'theme'), row('深色', '夜间 夜间模式 黑夜模式 暗色 深色模式', 'theme'),
    row('跟随系统', '自动主题', 'theme'),
    row('字号', '字体大小 字体'), row('界面大小', '缩放 90% 100% 110% 125%'), row('大字模式', '大字体', 'largeText'),
    row('显示'), row('减少动画', '动效'), row('增强对比度', '高对比度', 'highContrast'), row('硬件加速', '黑屏 花屏 显卡'),
  ],
  shortcuts: [
    // 搜索会去掉空格，界面上的「Ctrl K」要按 CtrlK 收录，同时保留带加号的写法。
    row('快捷键', '键盘'), row('新建对话', 'CtrlN Ctrl+N ⌘N'), row('搜索页面、设置和对话', 'CtrlK Ctrl+K ⌘K'),
    row('打开设置', 'Ctrl, Ctrl+, ⌘,'), row('帮助与客服', 'F1'), row('关闭弹窗', 'Esc'),
  ],
  network: [
    row('网络'), row('线路', '自动 线路1 线路2 切换线路'), row('切换线路后提醒重启工具'),
    row('下载'), row('下载源', '自动 国内 官方 镜像'),
  ],
  privacy: [
    block('占用空间', '.settings-storage', '作品 对话 备份与日志 清理 可清理'),
    row('素材文件夹', '更换文件夹 找回原文件夹 重复的旧副本', 'storage'),
    row('备份与迁移'), row('工具配置备份', '查看备份 恢复备份'), ...privacyControls,
    row('运行日志', '查看运行日志'),
  ],
  updates: [
    block('当前版本', '.settings-update-summary', '更新内容 检查更新 下载更新 重启更新 重新安装 重新下载'),
    row('更新'), row('启动时检查新版本', '启动时检查更新', 'checkUpdatesOnStart'), row('自动下载更新'),
  ],
}

function usageSearchOptions(supportsConversations: boolean): Setting[] {
  const options = supportsConversations
    ? [
        block('搜索对话或请求编号', '.rec-search input', '搜索请求编号'),
        block('按对话', '.rec-summary [role="radio"][aria-label="按对话"]'),
        block('按请求', '.rec-summary [role="radio"][aria-label="按请求"]'),
      ]
    : [block('搜索请求编号', '.rec-search input')]
  return options.map((option) => ({ ...option, tab: 'records' }))
}

function normalized(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase()
}

export function matchSettingTargets(features: OpenFeatures, query: string, unavailable: ReadonlySet<string>, only?: ReadonlySet<SettingsSectionId>): SettingMatch[] {
  const wanted = normalized(query)
  if (!wanted) return []
  const available = (key: string) => !unavailable.has(key) && !features.unavailableSettings?.has(key)
  const results: { match: SettingMatch; rank: number }[] = []
  for (const section of settingsSectionIds) {
    if (!isSettingsSectionOpen(section, features) || (only && !only.has(section))) continue
    const { label } = settingsSections[section]
    const privacyOnly = section === 'privacy' && !available('deviceData')
    const page = block(label, '.xm-settings-header h1', privacyOnly ? undefined : pageAliases[section])
    const targets = privacyOnly ? [page, ...privacyControls] : [page, ...items[section]]
    if (section === 'privacy') {
      // 登录前只开放本机设置。登录状态稍后读到时，同一行会补上用户协议，定位不能依赖当时的标题。
      const localOnly = privacyOnly && only !== undefined
      const terms = !localOnly && available('terms') && features.has('help') && available('diagnostics')
      targets.push(terms
        ? block('用户协议和隐私政策', '.settings-policy', '查看用户协议 查看隐私政策')
        : block('隐私政策', '.settings-policy', '查看隐私政策'))
    }
    if (section === 'usage') targets.push(...usageSearchOptions(available('supportsConversations')))
    for (const item of targets) {
      if (item.requires && !available(item.requires)) continue
      const name = normalized(item.label)
      const aliases = item.aliases?.toLowerCase().split(' ') ?? []
      let rank: number
      if (name === wanted) rank = 0
      else if (aliases.includes(wanted)) rank = 1
      else if (name.includes(wanted)) rank = item === page ? 2 : 3
      else if (aliases.some((alias) => alias.includes(wanted))) rank = 4
      else continue
      results.push({ match: { ...item, section }, rank })
    }
  }
  return results.sort((a, b) => a.rank - b.rank).map(({ match }) => match)
}
