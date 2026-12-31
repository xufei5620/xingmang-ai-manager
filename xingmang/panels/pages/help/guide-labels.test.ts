import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeProblem } from '../canvas/OutputTile'
import type { AccountKind } from '../../../core/account-contract'
import { helpArticles, helpStepsForAccount } from './help-content'
import type { HelpStep } from './types'

// 引号里的字是客户需要在界面上找的。按步骤对照实际入口，避免拿另一个页面的同名按钮作证。
const navigation = '../app/navigation.ts'
const apps = '../../core/app-center-contract.ts'
const guides: Record<string, Record<string, string[]>> = {
  'home-chat': {
    [navigation]: ['首页', '历史对话', 'AI 智能体'],
    'agents/AgentDialog.tsx': ['打开原版'],
    'home/Composer.tsx': ['权限', '开始'],
    '../host/chat/provider-options.ts': ['请求审批'],
    'conversation/ApprovalCard.tsx': ['拒绝'],
    'conversation/ConversationComposer.tsx': ['停止'],
    'conversation/stop-notice.ts': ['发送结果未确认'],
  },
  teamwork: {
    [navigation]: ['应用中心'],
    'app-center/app-presentation.ts': ['多 AI 分工'],
    'home/Composer.tsx': ['开始'],
    'teamwork/PlanCard.tsx': ['任务清单', '开始', '由另一个 AI 检查'],
    '../host/pages/teamwork/TeamworkComposer.tsx': ['停止'],
    'teamwork/TeamworkPage.tsx': ['文件', '继续'],
    'teamwork/PlanFailureCard.tsx': ['重新生成'],
    '../host/pages/teamwork/to-teamwork.ts': ['继续', '重试'],
  },
  'group-chat': {
    [navigation]: ['应用中心'],
    [apps]: ['AI 群聊'],
    'group-chat/GroupChatPage.tsx': ['新建群聊', '正在准备项目文件', '取消'],
    'group-chat/NewGroupChat.tsx': ['新建文件夹', '工作文件夹', '发送'],
    'group-chat/FolderMenu.tsx': ['不使用文件夹'],
    'group-chat/group-chat-state.ts': ['采用此版本', '继续', '重试', '未确认停止', '再次停止'],
    'group-chat/GroupChatDialogs.tsx': ['写入', '采用'],
    'group-chat/FollowUpComposer.tsx': ['全部停止'],
    'conversation/ApprovalCard.tsx': ['停止'],
  },
  bots: {
    [navigation]: ['应用中心'],
    [apps]: ['Bot'],
    'bots/BotOverview.tsx': ['新建 Bot', '生成配置', '文件整理'],
    'bots/BotCreate.tsx': ['权限', '选择', '允许访问此文件夹', '发送给 AI 的文件', '试运行', '确认并启用', '停止'],
    'bots/ResultCard.tsx': ['打开表格'],
    'bots/TidyBoard.tsx': ['确认整理'],
    'bots/BotDetail.tsx': ['停止', '暂停计划', '继续', '放弃本次'],
  },
  'mail-report': {
    [navigation]: ['应用中心'],
    [apps]: ['邮件汇报'],
    'mail/MailSetup.tsx': ['选择邮箱', '连接', '隐私过滤', '每日更新时间', '分析模型', '同意并开始'],
    'mail/MailApp.tsx': ['立即更新'],
    'mail/MailColumn.tsx': ['每日汇报', '汇报设置', '分析中'],
    'mail/MailReportPage.tsx': ['重新分析'],
    'mail/MailSettings.tsx': ['断开'],
  },
  automations: {
    [navigation]: ['自动任务'],
    'automations/AutomationsPage.tsx': ['新建任务', '执行记录', '回答', '查看', '正在试运行', '取消', '停止本次', '继续', '重试'],
    'automations/TaskEditor.tsx': ['执行时间', '创建', '试运行'],
    'automations/automation-state.ts': ['待回答', '待确认', '结果未确认，请查看对话'],
  },
  canvas: {
    [navigation]: ['应用中心'],
    [apps]: ['无限画布'],
    'storage/StorageFolderSection.tsx': ['选择位置'],
    'storage/ChooseFolderDialog.tsx': ['使用此位置'],
    'canvas/LibraryPages.tsx': ['全部画布', '新建画布'],
    'canvas/board/BoardHeader.tsx': ['重命名', '创建副本'],
    'canvas/GenerationPages.tsx': ['生成图片', '停止', '添加到画布', '重新生成'],
    'canvas/GenerationControls.tsx': ['生成'],
    'canvas/OutputTile.tsx': ['结果待核对', '查询结果', '图片没有存下来', '重新保存', '重试'],
    'canvas/UnresolvedDialog.tsx': ['先不生成', '重新生成'],
  },
  classic: {
    '../../../electron/bootstrap/ui-services.ts': ['切回经典界面', '切回 1.0 新界面'],
    '../../../electron/quit-blocking-tasks.ts': ['等待完成', '仍然退出'],
    '../../../electron/main.ts': ['继续安装'],
    '../../../electron/auto-update-install.ts': ['退出，下次再安装'],
    'crash/crash-state.ts': ['重新加载', '切回经典界面', '取消', '切回并重新启动'],
  },
}

// 查一件事怎么办的短文章。按钮名照样逐个核对，不要求每一篇都讲扣费和文件。
const references: Record<string, Record<string, string[]>> = {
  'after-upgrade': {
    [navigation]: ['应用中心'],
    [apps]: ['无限画布'],
    'app-center/AppCenterPage.tsx': ['我的作品'],
    'app-center/WorkHistory.tsx': ['以前的内容', '对话', '图片和视频', '画布', '剪辑', '常用的话', '画布提示词', '复制文字', '接着聊'],
    'canvas/LibraryPages.tsx': ['全部画布', '旧版画布', '导入'],
  },
  'native-app': {
    [navigation]: ['历史对话', 'AI 智能体'],
    '../app/settings.ts': ['对话偏好'],
  },
  attach: {
    'home/Composer.tsx': ['添加内容', '开始'],
    'conversation/ConversationComposer.tsx': ['发送'],
    'home/ComposerMenus.tsx': ['上传图片和文件', '上传文件', '工作文件夹'],
  },
  approval: {
    'conversation/ApprovalCard.tsx': ['查看命令', '允许一次', '拒绝', '计划已制定', '开始执行', '继续完善'],
    'conversation/approval.ts': ['需要管理员权限', '会覆盖已有文件', '直接删除，不进入回收站', '直接删除，不进入废纸篓'],
    'conversation/QuestionCard.tsx': ['跳过'],
  },
  interrupted: {
    'conversation/stop-notice.ts': ['继续', '重试', '发送结果未确认'],
    'conversation/ConversationComposer.tsx': ['发送'],
    [navigation]: ['历史对话'],
  },
  'history-manage': {
    [navigation]: ['历史对话'],
    'history/HistoryPage.tsx': ['更多', '重命名', '置顶', '导出对话', '从列表移除'],
    'history/RemoveConversationDialog.tsx': ['移除'],
  },
  recharge: {
    '../app/AccountMenu.tsx': ['余额充值', '订单发票'],
    'settings/purchase/PaymentDialog.tsx': ['重新打开支付窗口', '重新查询'],
    'settings/purchase/payment-view.ts': ['暂未确认到账'],
    'settings/orders/OrderRow.tsx': ['继续支付'],
    'settings/orders/orders-view.ts': ['待支付', '待确认'],
    'settings/recharge/RechargeCodeDialog.tsx': ['使用充值码'],
  },
  invoice: {
    '../app/AccountMenu.tsx': ['订单发票'],
    'settings/orders/OrdersPage.tsx': ['发票'],
    'settings/invoices/InvoicesPage.tsx': ['发票抬头', '管理', '开发票', '开票记录', '下载 PDF', '撤回申请', '修改并重新提交'],
    'settings/invoices/InvoiceDialogs.tsx': ['新增抬头', '保存', '提交申请'],
    'settings/invoices/invoice-view.ts': ['待审核', '已通过', '需修改', '已开具'],
  },
  'sign-in-expired': {
    '../app/ReloginDialog.tsx': ['登录已过期', '登录'],
    '../app/AccountMenu.tsx': ['退出登录'],
  },
  'tool-account': {
    [navigation]: ['AI 智能体'],
    'agents/AgentDialog.tsx': ['账号来源', '在星芒里用', '打开原版', '在终端中打开', '重新打开'],
    '../host/pages/agents-view.ts': ['官方账号', '自有 API Key'],
  },
  'tool-manage': {
    [navigation]: ['AI 智能体'],
    'agents/AgentsPage.tsx': ['更新'],
    'agents/AgentDialog.tsx': ['卸载'],
    '../app/settings.ts': ['对话偏好'],
    'settings/ConversationPage.tsx': ['命令行工具始终安装最新版本'],
  },
  'uninstall-app': {
    '../../../build/installer.nsh': ['同时清除登录记录'],
    '../app/settings.ts': ['账号资料', '版本更新'],
    'settings/UpdatePage.tsx': ['移除星芒写入的设置'],
    'mail/MailColumn.tsx': ['汇报设置'],
    'account/AccountPage.tsx': ['记住密码', '清除'],
  },
  'edit-image': {
    [navigation]: ['无限画布'],
    'canvas/CanvasColumn.tsx': ['修改图片', '高清放大'],
    'canvas/EditImagePage.tsx': ['抠图', '裁剪'],
    'canvas/UpscalePage.tsx': ['选择图片', '放大并下载'],
    'canvas/board/BoardHeader.tsx': ['导出'],
  },
  'canvas-save': {
    'canvas/board/BoardHeader.tsx': ['未能保存，点此重试', '文件夹里有另一份，点此另存这份'],
    '../host/pages/canvas/CanvasFolderGate.tsx': ['素材文件夹找不到了'],
    'storage/StorageFolderSection.tsx': ['重新检查', '找回原文件夹', '换新位置'],
  },
  'send-logs': {
    'diagnosis/DiagnosisPage.tsx': ['检测修复', '导出诊断包', '运行日志'],
    'help/SupportDialog.tsx': ['联系客服', '附带诊断报告', '预览', '复制并联系客服', '打开客服对话', '已发送，清空草稿'],
  },
}

// 出了问题照着做的短文章：每一步带去处按钮，按钮名不一定在正文里再写一遍。引号里的字一样要在界面上找得到。
const fixes: Record<string, Record<string, string[]>> = {
  'tool-install': {
    [navigation]: ['AI 智能体'],
    '../app/settings.ts': ['网络设置'],
    'settings/NetworkPage.tsx': ['下载源', '自动', '国内'],
    'diagnosis/DiagnosisPage.tsx': ['检测修复'],
  },
  antivirus: {
    [navigation]: ['AI 智能体'],
    'agents/AgentsPage.tsx': ['安装'],
    '../host/pages/agents-view.ts': ['重试'],
  },
  'tool-crash': {
    [navigation]: ['AI 智能体'],
    'agents/AgentDialog.tsx': ['重新安装'],
  },
  update: {
    '../app/settings.ts': ['版本更新'],
    'settings/UpdatePage.tsx': ['检查更新', '重启更新'],
    '../../../electron/quit-blocking-tasks.ts': ['等待完成'],
    '../../../electron/main.ts': ['继续安装'],
  },
  payment: {
    '../app/AccountMenu.tsx': ['订单发票'],
    'settings/orders/orders-view.ts': ['待支付'],
  },
  usage: {
    '../app/AccountMenu.tsx': ['用量明细'],
    'settings/usage/UsagePage.tsx': ['使用记录'],
  },
  'api-key': {
    [navigation]: ['AI 智能体'],
    'diagnosis/DiagnosisPage.tsx': ['检测修复'],
    'agents/AgentDialog.tsx': ['账号来源', '在终端中打开'],
  },
  slow: {
    '../app/settings.ts': ['网络设置'],
    'settings/NetworkPage.tsx': ['线路'],
  },
  'context-full': {
    'conversation/stop-notice.ts': ['新建对话'],
  },
  'image-failed': {
    'canvas/generation-options.ts': ['未扣费', '可能已扣费，以用量明细为准'],
    'canvas/OutputTile.tsx': ['结果待核对', '查询结果', '图片没有存下来', '重新保存', '改描述', '重试'],
    'canvas/GenerationPages.tsx': ['生成图片'],
    'canvas/GenerationControls.tsx': ['生成'],
    'canvas/UnresolvedDialog.tsx': ['先不生成'],
  },
  'image-location': {
    [navigation]: ['应用中心'],
    [apps]: ['无限画布'],
    'canvas/CanvasColumn.tsx': ['我的素材'],
    'canvas/LibraryPages.tsx': ['下载'],
  },
  offline: {
    '../app/settings.ts': ['网络设置'],
    'diagnosis/DiagnosisPage.tsx': ['检测修复', '开始检测', '重新检测'],
    'settings/NetworkPage.tsx': ['线路', '自动'],
  },
  proxy: {
    'diagnosis/DiagnosisPage.tsx': ['检测修复'],
  },
}

/** 只有登录的是哪种账号才写的步骤。`text` 是那几步引号里的字。 */
const accountSteps: ReadonlyArray<readonly [id: string, kind: AccountKind, sources: Record<string, string[]>]> = [
  ['subscription', 'xingmang', {
    '../app/settings.ts': ['订阅套餐'],
    'settings/subscription/subscription-view.ts': ['优先使用订阅', '优先使用余额', '仅使用订阅', '仅使用余额'],
    'settings/subscription/SubscriptionPage.tsx': ['扣费顺序'],
  }],
  ['sign-in-expired', 'xingmang', {
    '../app/ReloginDialog.tsx': ['登录已过期', '登录'],
    '../app/AccountMenu.tsx': ['退出登录'],
    'login/LoginPage.tsx': ['使用备用码'],
  }],
  ['password', 'xingmang', { 'login/LoginPage.tsx': ['忘记密码？', '发送邮件', '保存并登录'] }],
]

function labelsIn(steps: readonly HelpStep[]) {
  return [...new Set(steps.flatMap(({ text }) => Array.from(text.matchAll(/“([^”]+)”/g), (match) => match[1])))]
}

function expectLabels(id: string, sources: Record<string, string[]>, { steps = guide(id).steps, namesActions = true } = {}) {
  const labels = labelsIn(steps)
  expect([...labels].sort()).toEqual(Object.values(sources).flat().sort())
  for (const { action } of namesActions ? steps : []) {
    if (action) expect(labels).toContain(action.label)
  }
  for (const [file, names] of Object.entries(sources)) {
    // 按钮上的字有时单独占一行。
    const source = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8').replace(/>\s+/g, '>').replace(/\s+</g, '<')
    for (const name of names) {
      const literals = [`'${name}'`, `"${name}"`, `>${name}<`]
      expect(literals.some((literal) => source.includes(literal)), `${file}: ${name}`).toBe(true)
    }
  }
}

function guide(id: string) {
  const article = helpArticles.find((item) => item.id === id)
  if (!article) throw new Error(`missing guide ${id}`)
  return article
}

describe('short help articles', () => {
  function text(id: string) {
    return guide(id).steps.map((step) => step.text).join(' ')
  }

  it('requires text with an attachment and distinguishes the two send buttons', () => {
    expect(text('attach')).toMatch(/附件.*输入.*文字.*首页.*“开始”.*对话.*“发送”/)
  })

  it('only suggests expanding or approving when the card permits it', () => {
    expect(text('approval')).toMatch(/已展开.*看到“查看命令”.*有“允许一次”.*拿不准.*“拒绝”/)
  })

  it('distinguishes a retry waiting for attachments from a new billable request', () => {
    const advice = text('interrupted')
    expect(advice).toMatch(/“重试”.*附件.*不会直接发送.*重新添加附件.*“发送”/)
    expect(advice).toMatch(/“继续”.*“重试”.*新请求.*可能再次扣费/)
    expect(advice).not.toContain('两种都会发出新请求')
  })

  it('warns about local draft loss before removing a conversation', () => {
    const advice = text('history-manage')
    expect(advice).toMatch(/先.*另存.*未发送.*“从列表移除”.*“移除”.*清理.*草稿.*提问记录/)
    expect(advice).toMatch(/不会删除.*工具.*保存的记录/)
  })

  it('offers payment recovery only when available and warns against paying twice', () => {
    const advice = text('recharge')
    expect(advice).toMatch(/确认没付.*看到“重新打开支付窗口”时.*点/)
    expect(advice).toMatch(/“待支付”.*有“继续支付”按钮.*才/)
    expect(advice).toMatch(/没有.*按钮.*核对.*已扣款.*不确定.*联系客服.*不要重复付款/)
  })

  it('matches invoice actions to the expanded record and its document', () => {
    const advice = text('invoice')
    expect(advice).toMatch(/展开.*只有“待审核”和“已通过”.*“撤回申请”.*“需修改”.*“修改并重新提交”/)
    expect(advice).toMatch(/“已开具”.*有.*文件.*才.*“下载 PDF”/)
  })

  it('distinguishes keeping draft text from renewing folder access', () => {
    expect(text('sign-in-expired')).toMatch(/同一账号.*文字.*工作文件夹.*重新选择/)
  })

  it('separates home billing from the account used in an external tool', () => {
    const advice = text('tool-account')
    expect(advice).toMatch(/“在星芒里用”.*首页对话.*当前登录.*余额或订阅/)
    expect(advice).toMatch(/“打开原版”.*“在终端中打开”.*“官方账号”.*工具里登录.*服务商.*不扣星芒余额/)
    expect(advice).toMatch(/Mac.*Codex.*⌘Q.*“打开原版”/)
  })

  it('tells an upgrading customer where old content is and that it belongs to one account', () => {
    expect(text('after-upgrade')).toMatch(/仍在这台电脑上.*“以前的内容”.*不会自动发送.*另存一份.*不会改动.*每个账号只能看到自己的/)
    expect(text('native-app')).toMatch(/不会出现在星芒里.*回到那个工具.*\/resume.*当前文件夹/)
  })

  it('limits the latest version preference to installation and updates', () => {
    expect(text('tool-manage')).toMatch(/安装或更新.*不会自动.*退回/)
  })

  it('separates clearing saved logins from preparing a computer for handover', () => {
    const advice = text('uninstall-app')
    expect(advice).toMatch(/“同时清除登录记录”.*保存的账号.*密码.*不会.*密钥/)
    expect(advice).toMatch(/交给别人.*备份.*密钥.*“账号资料”.*“记住密码”.*“清除”.*退出/)
  })

  it('distinguishes selected assets from a full board and limits each batch', () => {
    expect(text('edit-image')).toMatch(/只导出选中.*整张画布.*取消选择.*同一素材.*一次.*最多 100.*分批/)
  })

  it('offers to recheck a reconnected drive before replacing the folder', () => {
    expect(text('canvas-save')).toMatch(/接好.*硬盘.*“重新检查”.*“找回原文件夹”.*“换新位置”/)
  })

  it('distinguishes copying a support message from sending it and clearing the draft', () => {
    expect(text('send-logs')).toMatch(/“复制并联系客服”.*“打开客服对话”.*粘贴发送.*“已发送，清空草稿”/)
  })
})

describe('help guides', () => {
  it('describes icon-only buttons by appearance and visible controls by their text', () => {
    const steps = (id: string) => guide(id).steps.map(({ text }) => text).join(' ')
    expect(steps('home-chat')).toMatch(/当前模式.*移上去.*“权限”.*向上箭头.*“开始”.*方块.*“停止”/)
    expect(steps('teamwork')).toMatch(/向上箭头.*“开始”.*清单里的“开始”.*方块.*“停止”/)
    expect(steps('group-chat')).toMatch(/文件夹按钮.*“新建文件夹”.*“工作文件夹”.*向上箭头.*“发送”.*方块.*“全部停止”/)
    expect(steps('bots')).toMatch(/向上箭头.*“生成配置”/)
  })

  it('explains the default paid review and how to opt out before starting the plan', () => {
    const steps = guide('teamwork').steps.map(({ text }) => text)
    const review = steps.findIndex((text) => text.includes('“由另一个 AI 检查”'))
    const starts = steps.flatMap((text, index) => text.includes('“开始”') ? [index] : [])
    expect(starts).toHaveLength(2)
    expect(review).toBeGreaterThan(starts[0])
    expect(review).toBeLessThan(starts[1])
    expect(steps[review]).toMatch(/多个 AI.*默认开启.*按实际用量计费.*关闭/)
    expect(steps[review]).toMatch(/只有一个 AI.*不显示.*开关/)
  })

  it('distinguishes first mail analysis from an idle inbox and reading past reports', () => {
    const text = guide('mail-report').steps.map((step) => step.text).join('\n')
    expect(text).toMatch(/“同意并开始”.*立即整理首份汇报.*通过过滤.*可能.*扣费/)
    expect(text).toMatch(/“分析中”.*等待.*列表为空.*没有.*整理.*“立即更新”/)
    expect(text).toMatch(/查看已有汇报.*不会.*重新分析.*扣费/)
  })

  it('keeps pending questions and approvals actionable after disabling a schedule', () => {
    const text = guide('automations').steps.map((step) => step.text).join('\n')
    expect(text).toMatch(/关掉.*开关.*不会停止正在执行.*“停止本次”/)
    expect(text).toMatch(/仍需.*“执行记录”.*单独处理.*“待回答”.*“回答”.*“待确认”.*“查看”/)
  })

  it('covers leaving, renaming and duplicating a new empty canvas', () => {
    const text = guide('canvas').steps.map((step) => step.text).join('\n')
    expect(text).toMatch(/新建画布.*直接离开.*不会保存/)
    expect(text).toMatch(/“重命名”.*空画布也会保存/)
    expect(text).toMatch(/“创建副本”.*保存.*原画布和副本/)
    expect(text).not.toContain('添加内容后才会保存')
  })

  it('distinguishes reading existing mail from requesting another batch of analysis', () => {
    const steps = guide('mail-report').steps.map(({ text }) => text)
    expect(steps.find((text) => text.includes('“立即更新”'))).toMatch(/邮件较长.*分批.*“立即更新”.*可能.*用量/)
    expect(steps.find((text) => text.includes('点日期'))).toMatch(/有了分析结果后.*点日期.*点邮件.*查看原文.*不会.*扣费/)
  })

  it('explains when a Bot result becomes a file before the user enables it', () => {
    const steps = guide('bots').steps.map(({ text }) => text)
    const preview = steps.findIndex((text) => text.includes('“打开表格”'))
    expect(preview).toBeGreaterThan(-1)
    expect(preview).toBeLessThan(steps.findIndex((text) => text.includes('“确认并启用”')))
    expect(steps[preview]).toMatch(/试运行.*“打开表格”.*才.*保存/)
    expect(steps[preview]).toMatch(/纯文字.*没有附件.*不会生成文件/)
    expect(steps.join('\n')).toMatch(/正式运行.*表格文件.*自动保存/)
  })

  it('distinguishes preparing, running and adopting an unchanged group version', () => {
    const text = guide('group-chat').steps.map((step) => step.text).join('\n')
    expect(text).toMatch(/“新建文件夹”.*文件夹名.*“不使用文件夹”/)
    expect(text).toMatch(/“正在准备项目文件”.*“取消”.*“全部停止”/)
    expect(text).toMatch(/有改动.*“写入”.*一致.*“采用”/)
  })

  for (const [id, sources] of Object.entries(references)) {
    it(`matches the control names in ${id} to the corresponding UI`, () => expectLabels(id, sources))
  }

  for (const [id, sources] of Object.entries(fixes)) {
    it(`matches the control names in ${id} to the corresponding UI`, () => expectLabels(id, sources, { namesActions: false }))
  }

  for (const [id, kind, sources] of accountSteps) {
    it(`matches the control names in ${id} for a ${kind} account to the corresponding UI`, () => {
      expectLabels(id, sources, { steps: helpStepsForAccount(guide(id), kind), namesActions: false })
    })
  }

  it('checks every article that names a control', () => {
    const checked = new Set([...Object.keys(guides), ...Object.keys(references), ...Object.keys(fixes)])
    expect(helpArticles.filter(({ id, steps }) => labelsIn(steps).length > 0 && !checked.has(id)).map(({ id }) => id)).toEqual([])
  })

  it('says a new route needs a restart, and leaves the classic interface out of the uninstall steps', () => {
    const text = (id: string) => guide(id).steps.map((step) => step.text).join(' ')
    expect(text('slow')).toMatch(/“线路”.*重启星芒才生效.*重新打开正在使用的工具/)
    expect(text('offline')).toMatch(/“线路”.*重启星芒才生效/)
    // 正式版没有经典界面，Mac 上也就没有能勾选的地方。
    expect(text('uninstall-app')).not.toContain('经典界面')
    expect(text('uninstall-app')).toMatch(/Mac 上先看“版本更新”.*Windows 卸载向导.*Mac 上没有这个选项.*退出登录以前.*“汇报设置”.*断开/)
  })

  it('does not promise what the current pages cannot do', () => {
    const text = (id: string) => guide(id).steps.map((step) => step.text).join(' ')
    expect(text('attach')).toMatch(/开始后.*新建对话/)
    expect(text('interrupted')).not.toContain('“模型暂不可用”')
    expect(text('tool-manage')).toMatch(/始终安装最新版本.*还没经星芒验证/)
    expect(text('recharge')).toMatch(/以页面显示为准/)
    expect(text('edit-image')).toMatch(/抠图.*裁剪.*放大.*不扣费/)
    expect(helpArticles.map(({ steps }) => steps.map((step) => step.text).join()).join()).not.toMatch(/在命令行中继续|企业网络证书|更多工具|任务完成后更新|验证码登录/)
  })

  for (const [id, sources] of Object.entries(guides)) {
    it(`matches the page and control names in ${id} to the corresponding UI`, () => {
      const article = guide(id)
      const text = article.steps.map((step) => step.text).join('\n')
      const labels = Array.from(text.matchAll(/“([^”]+)”/g), (match) => match[1])
      expect(labels.sort()).toEqual(Object.values(sources).flat().sort())
      for (const { action } of article.steps) {
        if (action) expect(labels).toContain(action.label)
      }
      for (const [file, names] of Object.entries(sources)) {
        // 图片和视频共用一张卡片，标题由类型拼出。核对图片卡片实际给出的标题和按钮。
        if (file === 'canvas/OutputTile.tsx') {
          const recovery = { blocked: false, onRetry() {}, onEditPrompt() {}, onRecharge() {}, onCheck() {} }
          const labels = (['unconfirmed', 'unsaved'] as const).flatMap((status) => {
            const problem = describeProblem({ id: 'image', status }, recovery)
            return [problem?.title, problem?.action]
          })
          const failed = describeProblem({ id: 'image', status: 'failed', charge: 'unknown' }, recovery)
          expect([...labels, failed?.action]).toEqual(names)
          expect(failed?.spends).toBe('重做这一张')
          continue
        }
        const source = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8')
        for (const name of names) {
          const literals = [`'${name}'`, `"${name}"`, `>${name}<`]
          expect(literals.some((literal) => source.includes(literal)), `${file}: ${name}`).toBe(true)
        }
      }
      expect(text).toContain('扣费')
      expect(text).toContain('文件')
      expect(`${article.title} ${article.keywords} ${text}`).not.toMatch(/电脑操控|语音|手机遥控|视频|API|Key|Token|https?:|solov|[¥￥$]|\d+\s*元/i)
    })
  }
})
