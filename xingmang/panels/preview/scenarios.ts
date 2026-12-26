import { loginFixtures, type LoginFixtureConfig } from '../fixtures/login'
import { loadingBalanceAccount, lowBalanceAccount, maintenanceNotice, offlineNotice, unreadBalanceAccount } from '../fixtures/shell'
import type { SidebarAccount, SidebarNotice } from '../app/types'
import type { ComposerAttachment, HeroScene, VoiceInputState } from '../pages/home/types'
import type { ToastMessage } from '../ui/Toast'
import { appCenterScenarios, type AppCenterScenario } from './scenarios-app-center'
import { diagnosisScenarios } from './scenarios-diagnosis'
import { helpScenarios, type SupportScenario } from './scenarios-help'
import { logScenarios } from './scenarios-logs'

export interface PreviewScenario {
  page?: 'home' | 'login'
  login?: LoginFixtureConfig
  theme?: 'light' | 'dark'
  scene?: Partial<HeroScene>
  account?: SidebarAccount
  notice?: SidebarNotice
  text?: string
  attachments?: ReadonlyArray<ComposerAttachment>
  /** 打开画面以后依次点哪些按钮，按它们的读屏名字或字找。 */
  open?: string | ReadonlyArray<string>
  /** 软件一打开就在的弹窗，不是点出来的。 */
  dialog?: 'announcement' | 'search' | 'new-conversation' | 'relogin'
  /** 一打开就在的左下角面板。 */
  panel?: 'account' | 'messages'
  pageFailed?: boolean
  folderId?: string
  voice?: VoiceInputState
  toast?: ToastMessage
  /** 一打开就在哪一页，写左侧栏或搜索里的编号。 */
  startId?: string
  appCenter?: AppCenterScenario
  support?: SupportScenario
}

const weekday = { time: 'day', weather: 'clear', festival: undefined } as const
const monday: Partial<HeroScene> = { ...weekday, scene: 'origami-birds' }

/** 键是界面稿里的画面名，比对脚本按这个名字找到两边的同一张。 */
export const scenarios: Readonly<Record<string, PreviewScenario>> = {
  首页1_首页: { scene: monday },
  首页2_选择厂商: { scene: monday, open: '切换 AI，当前：DeepSeek' },
  首页3_公告: { scene: monday, dialog: 'announcement' },
  首页4_账号菜单: { scene: monday, open: 'Alex 的账号' },
  首页5_消息: { scene: monday, panel: 'messages' },
  首页6_搜索: { scene: monday, dialog: 'search' },
  首页7_新建对话: { scene: monday, dialog: 'new-conversation' },
  首页8_更换背景: { scene: { ...weekday, scene: 'kites' }, open: '更换背景' },
  首页9_选择城市: { scene: { ...weekday, scene: 'kites' }, open: ['更换背景', '杭州'] },
  首页_深色: { theme: 'dark', scene: { ...monday, time: 'night' } },
  首页背景_1周一_折纸鸟: { scene: monday },
  首页背景_2周二_纸飞机: { scene: { ...weekday, scene: 'paper-planes' } },
  首页背景_3周三_白鹤: { scene: { ...weekday, scene: 'cranes' } },
  首页背景_4周四_纸鸢: { scene: { ...weekday, scene: 'kites' } },
  首页背景_5周五_晚霞: { scene: { ...weekday, scene: 'sunset' } },
  首页背景_6周六_热气球: { scene: { ...weekday, scene: 'balloons' } },
  首页背景_7周日_日出: { scene: { ...weekday, scene: 'sunrise' } },
  首页背景_时间1清晨: { scene: { ...weekday, scene: 'cranes', time: 'dawn' } },
  首页背景_时间2傍晚: { scene: { ...weekday, scene: 'kites', time: 'dusk' } },
  首页背景_时间3夜晚: { scene: { ...weekday, scene: 'origami-birds', time: 'night' } },
  首页背景_天气1雨: { scene: { ...weekday, scene: 'paper-planes', weather: 'rain' } },
  首页背景_天气2雪: { scene: { ...weekday, scene: 'balloons', weather: 'snow' } },
  首页背景_节日1圣诞: { scene: { ...weekday, scene: 'kites', time: 'night', festival: 'christmas' } },
  首页背景_节日2元旦: { scene: { ...weekday, scene: 'kites', time: 'night', festival: 'new-year' } },
  首页背景_节日3春节: { scene: { ...weekday, scene: 'sunset', time: 'night', festival: 'spring-festival' } },
  首页背景_节日4中秋: { scene: { ...weekday, scene: 'sunset', time: 'night', festival: 'mid-autumn' } },
  首页背景_深色1周六: { theme: 'dark', scene: { ...weekday, scene: 'balloons', time: 'night' } },
  首页背景_深色2圣诞: { theme: 'dark', scene: { ...weekday, scene: 'paper-planes', time: 'night', festival: 'christmas' } },
  状况1_网络断开: { scene: monday, notice: offlineNotice },
  状况2_服务维护: { scene: monday, notice: maintenanceNotice },
  状况3_余额不足: { scene: monday, account: lowBalanceAccount },
  状况4_登录过期: { scene: monday, dialog: 'relogin' },
  状况5_页面加载失败: { pageFailed: true },
  状况6_余额读取失败: { scene: monday, account: unreadBalanceAccount },
  状况7_余额读取中: { scene: monday, account: loadingBalanceAccount },
  菜单_模型: { scene: monday, open: '模型' },
  菜单_思考强度: { scene: monday, open: '思考强度' },
  菜单_权限: { scene: monday, open: '权限' },
  菜单_添加内容: { scene: monday, open: '添加内容' },
  菜单_工作文件夹: { scene: monday, open: ['添加内容', '工作文件夹'] },
  菜单_使用技能: { scene: monday, open: ['添加内容', '使用技能'] },
  菜单_上下文: { scene: monday, open: '上下文窗口' },
  菜单_语音输入: { scene: monday, open: '语音输入' },
  菜单_正在听写: { scene: monday, voice: { status: 'listening', elapsedSeconds: 0 }, text: '将' },
  提示条: { scene: monday, toast: { text: '语音包已删除，释放 241 MB', actionLabel: '撤销' } },
  输入_附件: {
    scene: monday,
    text: '你好',
    folderId: 'pottery',
    attachments: [
      { id: 'timetable', name: '上课时间表.xlsx', icon: 'table-2' },
      { id: 'studio', name: '工作室照片.jpg', icon: 'image', image: true },
    ],
  },
  登录1_登录: { page: 'login', login: loginFixtures.登录1_登录 },
  登录1_密码错误: { page: 'login', login: loginFixtures.登录1_密码错误 },
  登录1_网络中断: { page: 'login', login: loginFixtures.登录1_网络中断 },
  登录2_注册: { page: 'login', login: loginFixtures.登录2_注册 },
  登录2_注册_邮箱拼写提示: { page: 'login', login: loginFixtures.登录2_注册_邮箱拼写提示 },
  登录2_注册_邮箱已注册: { page: 'login', login: loginFixtures.登录2_注册_邮箱已注册 },
  登录2_注册_填写信息: { page: 'login', login: loginFixtures.登录2_注册_填写信息 },
  登录2_注册_验证码错误: { page: 'login', login: loginFixtures.登录2_注册_验证码错误 },
  登录2_注册_重新发送: { page: 'login', login: loginFixtures.登录2_注册_重新发送 },
  登录2_注册_注册后未登录: { page: 'login', login: loginFixtures.登录2_注册_注册后未登录 },
  登录3_找回密码: { page: 'login', login: loginFixtures.登录3_找回密码 },
  登录3_粘贴重置链接: { page: 'login', login: loginFixtures.登录3_粘贴重置链接 },
  登录3_重新发送: { page: 'login', login: loginFixtures.登录3_重新发送 },
  登录3_链接已过期: { page: 'login', login: loginFixtures.登录3_链接已过期 },
  登录3_设置新密码: { page: 'login', login: loginFixtures.登录3_设置新密码 },
  登录4_两步验证: { page: 'login', login: loginFixtures.登录4_两步验证 },
  登录5_历史账号: { page: 'login', login: loginFixtures.登录5_历史账号 },
  登录6_退出后: { page: 'login', login: loginFixtures.登录6_退出后 },
  登录6_已保存的密码不正确: { page: 'login', login: loginFixtures.登录6_已保存的密码不正确 },
  登录_深色: { page: 'login', theme: 'dark', login: loginFixtures.登录_深色 },
  登录2_深色: { page: 'login', theme: 'dark', login: loginFixtures.登录2_深色 },
  登录_验证码方式1_登录: { page: 'login', login: loginFixtures.登录_验证码方式1_登录 },
  登录_验证码方式2_输入验证码: { page: 'login', login: loginFixtures.登录_验证码方式2_输入验证码 },
  登录_验证码方式3_验证码错误: { page: 'login', login: loginFixtures.登录_验证码方式3_验证码错误 },
  登录_验证码方式4_首次注册: { page: 'login', login: loginFixtures.登录_验证码方式4_首次注册 },
  登录_验证码方式5_设置新密码: { page: 'login', login: loginFixtures.登录_验证码方式5_设置新密码 },
  应用中心: { ...appCenterScenarios.应用中心 },
  应用中心_未连接邮箱: { ...appCenterScenarios.应用中心_未连接邮箱 },
  应用中心_添加作品: { ...appCenterScenarios.应用中心_添加作品 },
  应用中心_深色: { ...appCenterScenarios.应用中心_深色 },
  帮助与客服1_首页: { ...helpScenarios.帮助与客服1_首页 },
  帮助与客服2_搜索问题: { ...helpScenarios.帮助与客服2_搜索问题 },
  帮助与客服3_解决步骤: { ...helpScenarios.帮助与客服3_解决步骤 },
  帮助与客服4_服务异常: { ...helpScenarios.帮助与客服4_服务异常 },
  帮助与客服5_联系客服: { ...helpScenarios.帮助与客服5_联系客服 },
  帮助与客服5_联系客服_诊断报告: { ...helpScenarios.帮助与客服5_联系客服_诊断报告 },
  帮助与客服5_联系客服_已复制: { ...helpScenarios.帮助与客服5_联系客服_已复制 },
  帮助与客服_深色: { ...helpScenarios.帮助与客服_深色 },
  检测修复1_检测中: { ...diagnosisScenarios.检测修复1_检测中 },
  检测修复2_需要处理: { ...diagnosisScenarios.检测修复2_需要处理 },
  检测修复3_已修复: { ...diagnosisScenarios.检测修复3_已修复 },
  检测修复_深色: { ...diagnosisScenarios.检测修复_深色 },
  运行日志: { ...logScenarios.运行日志 },
}
