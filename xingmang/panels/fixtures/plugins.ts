import type { ExtensionArt, ExtensionBundle, ExtensionItem, ExtensionKind } from '../pages/plugins/types'
import airtableLogo from '../assets/plugins/airtable.svg'
import alipayLogo from '../assets/plugins/alipay.svg'
import dingLogo from '../assets/plugins/ding.svg'
import figmaLogo from '../assets/plugins/figma.svg'
import giteeLogo from '../assets/plugins/gitee.svg'
import githubLogo from '../assets/plugins/github.svg'
import googlechromeLogo from '../assets/plugins/googlechrome.svg'
import larkLogo from '../assets/plugins/lark.svg'
import linearLogo from '../assets/plugins/linear.svg'
import notionLogo from '../assets/plugins/notion.svg'
import sentryLogo from '../assets/plugins/sentry.svg'
import shopifyLogo from '../assets/plugins/shopify.svg'
import supabaseLogo from '../assets/plugins/supabase.svg'
import todoistLogo from '../assets/plugins/todoist.svg'
import tripLogo from '../assets/plugins/trip.svg'
import wechatLogo from '../assets/plugins/wechat.svg'
import wecomLogo from '../assets/plugins/wecom.svg'
import wordpressLogo from '../assets/plugins/wordpress.svg'
import codeBundle from '../assets/plugins/bundle-code.webp'
import officeBundle from '../assets/plugins/bundle-office.webp'
import shopBundle from '../assets/plugins/bundle-shop.webp'

/** 预览和用例用的示例，不进正式界面。正式的推荐目录由主进程按核实过的清单给。 */
interface Sample extends Pick<ExtensionItem, 'id' | 'name' | 'summary' | 'category' | 'abilities' | 'examples' | 'caution'> {
  art: ExtensionArt
  added?: boolean
  /** 还能加进哪几个。不写时，没加过的能加进 Codex，加过的都加全了。 */
  addsTo?: ReadonlyArray<string>
}

function item(kind: ExtensionKind, { added, addsTo = added ? [] : ['Codex'], ...sample }: Sample): ExtensionItem {
  return {
    ...sample,
    kind,
    listed: true,
    addsTo,
    installs: added ? [{ id: `codex:${sample.id}`, toolName: 'Codex', enabled: true, canToggle: true, canRemove: true }] : [],
  }
}

export const samplePlugins: ReadonlyArray<ExtensionItem> = [
  item('plugin', { id: 'lark', name: '飞书', summary: '日历、消息与云文档', category: 'office', art: { kind: 'logo', url: larkLogo, framed: true }, abilities: ['读取日历和待办', '读写云文档与表格', '向群聊发送消息（需确认）'], examples: ['整理今天的会议安排', '将周报发送到产品群'], added: true }),
  item('plugin', { id: 'ding', name: '钉钉', summary: '待办、日程与工作通知', category: 'office', art: { kind: 'logo', url: dingLogo, framed: false }, abilities: ['读取待办和日程', '发送工作通知（需确认）', '创建群聊、查询联系人'], examples: ['列出今天的待办', '提醒团队周五前提交报表'] }),
  item('plugin', { id: 'notion', name: 'Notion', summary: '读写页面与数据库', category: 'office', art: { kind: 'logo', url: notionLogo, framed: true }, abilities: ['搜索和读取页面', '新建和编辑页面', '写入数据库记录'], examples: ['将会议记录保存到 Notion', '列出本周未完成事项'] }),
  item('plugin', { id: 'todoist', name: 'Todoist', summary: '任务创建与优先级管理', category: 'office', art: { kind: 'logo', url: todoistLogo, framed: true }, abilities: ['新建任务', '调整时间和优先级', '标记任务完成'], examples: ['将邮件内容转为待办', '列出今天最重要的三项任务'] }),
  item('plugin', { id: 'airtable', name: 'Airtable', summary: '查询与更新表格记录', category: 'office', art: { kind: 'logo', url: airtableLogo, framed: true }, abilities: ['按条件查询记录', '单条或批量更新', '新建数据表'], examples: ['将新客户添加到客户表', '筛选未回访的客户'] }),
  item('plugin', { id: 'github', name: 'GitHub', summary: '代码、议题与合并请求', category: 'development', art: { kind: 'logo', url: githubLogo, framed: true }, abilities: ['读取仓库代码', '创建议题和评论', '创建合并请求（合并需确认）'], examples: ['分析这个议题的解决方案', '为改动创建合并请求'], added: true, addsTo: ['Claude Code'] }),
  item('plugin', { id: 'gitee', name: 'Gitee', summary: '仓库与合并请求管理', category: 'development', art: { kind: 'logo', url: giteeLogo, framed: true }, abilities: ['读取仓库代码', '创建议题和评论', '创建合并请求'], examples: ['查看最近的代码变更', '为仓库编写说明文档'] }),
  item('plugin', { id: 'chrome', name: '谷歌浏览器', summary: '网页浏览、操作与截图', category: 'development', art: { kind: 'logo', url: googlechromeLogo, framed: true }, abilities: ['打开网页并预览效果', '点击按钮、填写表单', '截图和读取控制台错误'], examples: ['测试完整预约流程', '检查移动端布局'], added: true }),
  item('plugin', { id: 'supabase', name: 'Supabase', summary: '数据表管理与查询', category: 'development', art: { kind: 'logo', url: supabaseLogo, framed: true }, abilities: ['创建和修改数据表', '查询数据', '查看运行日志'], examples: ['为预约网页创建数据表', '查询昨天的预约人数'] }),
  item('plugin', { id: 'sentry', name: 'Sentry', summary: '错误追踪与定位', category: 'development', art: { kind: 'logo', url: sentryLogo, framed: true }, abilities: ['查看最近的错误', '定位出错代码', '提供修复方案'], examples: ['今天出现最多的错误是什么', '修复这个错误'] }),
  item('plugin', { id: 'linear', name: 'Linear', summary: '任务与进度管理', category: 'development', art: { kind: 'logo', url: linearLogo, framed: true }, abilities: ['查看任务和进度', '创建和分配任务', '更新任务状态'], examples: ['列出本周剩余任务', '将这个问题创建为任务'] }),
  item('plugin', { id: 'alipay', name: '支付宝', summary: '收款、订单查询与退款', category: 'commerce', art: { kind: 'logo', url: alipayLogo, framed: false }, abilities: ['创建收款链接', '查询订单支付状态', '发起退款（需逐笔确认）'], examples: ['为预约网页接入收款', '查询这笔订单的支付状态'] }),
  item('plugin', { id: 'shopify', name: 'Shopify', summary: '商品、库存与订单管理', category: 'commerce', art: { kind: 'logo', url: shopifyLogo, framed: true }, abilities: ['上架和编辑商品', '调整库存和价格', '查询订单'], examples: ['将这 10 张图片上架为商品', '列出库存不足的商品'], caution: '会在您的电脑上运行，并能读取您登录的店铺。' }),
  item('plugin', { id: 'wordpress', name: 'WordPress', summary: '文章发布与页面编辑', category: 'commerce', art: { kind: 'logo', url: wordpressLogo, framed: true }, abilities: ['撰写和发布文章', '编辑页面', '上传图片'], examples: ['将这篇文章发布到官网', '更换首页主图'], addsTo: [] }),
  item('plugin', { id: 'figma', name: 'Figma', summary: '读取设计稿并生成网页', category: 'design', art: { kind: 'logo', url: figmaLogo, framed: true }, abilities: ['读取设计稿尺寸和颜色', '根据设计稿生成网页', '导出图片'], examples: ['根据这一页生成网页', '导出全部图标'] }),
  item('plugin', { id: 'wecom', name: '企业微信', summary: '消息、日程与客户管理', category: 'office', art: { kind: 'logo', url: wecomLogo, framed: false }, abilities: ['向同事和群聊发送消息（需确认）', '查看日程、预约会议', '查询客户和跟进记录'], examples: ['提醒销售群提交周报', '列出今天需跟进的客户'] }),
  item('plugin', { id: 'wechat', name: '微信公众号', summary: '文章撰写、排版与草稿', category: 'content', art: { kind: 'logo', url: wechatLogo, framed: false }, abilities: ['撰写和排版文章', '保存到草稿箱', '查看阅读和关注数据'], examples: ['将这篇文章按公众号格式排版', '查看上月阅读量最高的文章'] }),
  item('plugin', { id: 'trip', name: 'Trip.com', summary: '机票、酒店与火车票查询', category: 'life', art: { kind: 'logo', url: tripLogo, framed: false }, abilities: ['查询机票和火车票', '比较酒店价格', '预订（需确认）'], examples: ['查询元旦飞三亚的最低价机票', '查找西湖附近 500 元以内的酒店'] }),
]

export const sampleSkills: ReadonlyArray<ExtensionItem> = [
  item('skill', { id: 'skill-sheet', name: '表格处理', summary: '合并、去重与汇总', art: { kind: 'icon', icon: 'table-2', background: '#e1f2e8', color: '#2a7a50' }, abilities: ['合并多个表格', '去除重复项、标记空值', '计算总数、平均值和占比'], examples: ['合并 D 盘中的订单表'], added: true }),
  item('skill', { id: 'skill-web', name: '网页制作', summary: '根据描述生成网页', art: { kind: 'icon', icon: 'app-window', background: '#e2ecfb', color: '#2b62b8' }, abilities: ['根据描述生成网页', '适配电脑和手机', '支持对话修改样式'], examples: ['制作一个陶艺课预约网页'], added: true }),
  item('skill', { id: 'skill-read', name: '文档解读', summary: '提取 PDF、Word 重点内容', art: { kind: 'icon', icon: 'file-text', background: '#fdebe2', color: '#c0592c' }, abilities: ['批量读取文件', '提取重点和风险项', '标注所在页码'], examples: ['列出这份合同的风险条款'], added: true }),
  item('skill', { id: 'skill-find', name: '资料检索', summary: '联网检索并标注来源', art: { kind: 'icon', icon: 'globe', background: '#e0f1f6', color: '#1f7690' }, abilities: ['检索最新信息', '逐条标注来源', '提示信息冲突'], examples: ['分析 5 家同行的定价'], added: true }),
  item('skill', { id: 'skill-ppt', name: '演示文稿', summary: '生成可编辑的演示文稿', art: { kind: 'icon', icon: 'presentation', background: '#fdf0d8', color: '#a56a10' }, abilities: ['根据文字生成演示文稿', '自动配图、排版并撰写讲稿', '导出为 PPT 文件'], examples: ['将这段内容制作成 6 页演示文稿'], added: true }),
  item('skill', { id: 'skill-mail', name: '邮件撰写', summary: '撰写邮件，发送前确认', art: { kind: 'icon', icon: 'mail', background: '#ebe7fa', color: '#5a45b4' }, abilities: ['匹配个人写作风格', '生成长邮件摘要', '发送前需确认'], examples: ['回复这封邮件，将会议推迟到下周'] }),
  item('skill', { id: 'skill-img', name: '图片整理', summary: '批量重命名、归类与压缩', art: { kind: 'icon', icon: 'images', background: '#fbe5ee', color: '#b03a6c' }, abilities: ['按时间和地点重命名', '自动归类到文件夹', '无损压缩'], examples: ['将相机照片按日期归类'], added: true }),
  item('skill', { id: 'skill-tr', name: '文档翻译', summary: '整份文档翻译，保留格式', art: { kind: 'icon', icon: 'languages', background: '#e0f3f1', color: '#20776d' }, abilities: ['整份文档翻译，保留格式'], examples: ['将这份说明书翻译成英文'] }),
  item('skill', { id: 'skill-mic', name: '录音转写', summary: '录音转文字并提取要点', art: { kind: 'icon', icon: 'mic', background: '#fde5e3', color: '#bb3f34' }, abilities: ['录音转文字并提取要点'], examples: ['提取这段录音的要点'] }),
  item('skill', { id: 'skill-chart', name: '图表制作', summary: '将数据生成图表', art: { kind: 'icon', icon: 'chart-column', background: '#e2ecfb', color: '#2b62b8' }, abilities: ['将数据生成图表'], examples: ['将上月销售数据生成图表'] }),
  item('skill', { id: 'skill-copy', name: '文案撰写', summary: '标题、卖点与社交文案', art: { kind: 'icon', icon: 'pen-line', background: '#fdebe2', color: '#c0592c' }, abilities: ['标题、卖点与社交文案'], examples: ['为新品撰写 5 个标题'] }),
  item('skill', { id: 'skill-meet', name: '会议纪要', summary: '生成纪要与待办分工', art: { kind: 'icon', icon: 'notebook-pen', background: '#ebe7fa', color: '#5a45b4' }, abilities: ['生成纪要与待办分工'], examples: ['将今天的会议整理为纪要'] }),
  item('skill', { id: 'skill-inv', name: '发票识别', summary: '识别发票并录入表格', art: { kind: 'icon', icon: 'receipt-text', background: '#fdf0d8', color: '#a56a10' }, abilities: ['识别发票并录入表格'], examples: ['将这些发票录入表格'] }),
  item('skill', { id: 'skill-pdf', name: 'PDF 处理', summary: '合并、拆分与添加页码', art: { kind: 'icon', icon: 'file-stack', background: '#fbe5ee', color: '#b03a6c' }, abilities: ['合并、拆分与添加页码'], examples: ['合并这几份 PDF'] }),
  item('skill', { id: 'skill-calc', name: '利润核算', summary: '核算成本、运费与平台费用', art: { kind: 'icon', icon: 'calculator', background: '#e1f2e8', color: '#2a7a50' }, abilities: ['核算成本、运费与平台费用'], examples: ['计算这件商品售价 99 元时的利润'] }),
]

export const sampleBundles: ReadonlyArray<ExtensionBundle> = [
  { id: 'office', title: '办公套件', imageUrl: officeBundle, itemIds: ['lark', 'ding', 'notion'] },
  { id: 'shop', title: '电商套件', imageUrl: shopBundle, itemIds: ['alipay', 'shopify', 'wordpress'] },
  { id: 'code', title: '开发套件', imageUrl: codeBundle, itemIds: ['github', 'chrome', 'supabase'] },
]
