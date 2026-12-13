import { lazyPanel } from './features/app/lazy-panel'
import { sessionScope } from './account-context'
import { AccountPage } from './pages-account'
import { CodexRemotePage } from './features/settings/codex-remote/CodexRemotePage'
import { SessionsPage } from './pages-management'
import { HealthPage } from './features/health/HealthPage'
import { FeedbackPage } from './features/feedback/FeedbackPage'
import { SettingsPage } from './features/settings/SettingsPage'
import type { BusinessActions } from './business-actions'
import type { V2Bridge, V2Page, V2SystemState } from './types'
// 教程样式仍排在插件、business.css 前面（#1335 第 6 条），不让打开页面的先后改变层叠顺序。
import './features/tutorial/tutorial-illustration.css'
import './features/tutorial/tutorial.css'
import './extensions.css'
import './features/extensions/extensions-polish.css'
import './business.css'

// 只有这两页需要整套插件图标或教程正文。沿用 App 的 Suspense，设置和个人中心不用先读两份目录。
const PluginsHub = lazyPanel(
  () => import('./features/extensions/PluginsHub'),
  import.meta.glob<typeof import('./features/extensions/PluginsHub')>('./features/extensions/PluginsHub.tsx', { query: '?panel-retry' }),
  module => module.PluginsHub,
)
const TutorialPage = lazyPanel(
  () => import('./features/tutorial/TutorialPage'),
  import.meta.glob<typeof import('./features/tutorial/TutorialPage')>('./features/tutorial/TutorialPage.tsx', { query: '?panel-retry' }),
  module => module.TutorialPage,
)

export type BusinessPageProps = Omit<BusinessActions, 'navigate'> & {
  /** 第二个参数是要落的分页（个人中心、设置），只有教程页会传；其他页照旧只传页面。 */
  navigate?: (page: V2Page, section?: string) => void
  api: V2Bridge
  page: V2Page
  state?: V2SystemState
  refresh?: () => void
  accountTab?: Parameters<typeof AccountPage>[0]['initialTab']
  accountTabRequest?: number
  /** 个人中心现在摆出来的是哪个分页（顶栏面包屑用）；缺省 = 不报。 */
  onAccountTabChange?: Parameters<typeof AccountPage>[0]['onTabChange']
  /** 从活动卡片点某一档进来时要选好的充值金额；缺省 = 充值页照常从默认金额开始。 */
  accountRechargeAmount?: number
  /** 密钥管理「配置到工具」下拉里的工具和它们的状态；缺省 = 只列名字。 */
  accountKeyTools?: Parameters<typeof AccountPage>[0]['keyTools']
  /**
   * 外壳手上的登录状态，个人中心自己读回来之前先拿它摆出页签；检查页拿它认「星芒 AI 网络」
   * 给不给「去处理」。缺省 = 等个人中心自己读，检查页按访客算。
   */
  accountSession?: Parameters<typeof AccountPage>[0]['accountSession']
  /** 教程页要停在哪一章；缺省 = 从第一章开始（旧行为）。 */
  tutorialTopic?: Parameters<typeof TutorialPage>[0]['topic']
  /** 哪一套包，教程页按它讲登录那一步；缺省 = 星芒站那套。 */
  packageSite?: Parameters<typeof TutorialPage>[0]['packageSite']
  paymentReturn?: { sequence: number; order: string | null }
  /** 记录页「继续对话」成功、归档或恢复后回调，用来作废并重读首页那份「最近」缓存。 */
  onSessionsChanged?: () => void
  /** 记录页「继续对话」真打开之前，先过首页「打开」那几道关；缺省 = 不检查（旧行为）。 */
  beforeResume?: Parameters<typeof SessionsPage>[0]['beforeResume']
  /** 设置 › 备份迁移里恢复成功后回调，用来让首页重读这份配置。 */
  onBackupRestored?: Parameters<typeof SettingsPage>[0]['onBackupRestored']
  /** 密钥页「配置到工具」写成功后回调，让首页重读工具配置（#479）。 */
  onToolConfigSaved?: () => void
  /** 工具设置窗口保存成功并读回之后的信号，用来收起密钥页「还在用刚撤销的密钥」（#546）。 */
  toolConfigConfirmed?: Parameters<typeof AccountPage>[0]['toolConfigConfirmed']
  /** 装好的命令行工具：扩展三页用它挑默认显示哪个，记录页用它把没装的那家「继续对话」按灰；缺省 = 默认 Claude、不按灰（旧行为）。 */
  installedProviders?: readonly string[]
  /** 装没装 Codex 桌面端：只装了它时，扩展几页和精选照样替 Codex 加外接工具和技能；缺省 = 当没装（旧行为）。 */
  codexDesktopInstalled?: boolean
  /** 订阅开通后把用得上它的工具换过去；缺省 = 不换（旧行为）。 */
  subscriptionApplication?: Parameters<typeof AccountPage>[0]['subscriptionApplication']
  onSubscriptionActivated?: Parameters<typeof AccountPage>[0]['onSubscriptionActivated']
  onSubscriptionPurchased?: () => void
  /** 个人中心「退出登录」走外壳那一条，外壳才认得出是自己退的（#1098）；缺省 = 页面直接让主进程退出。 */
  onLogout?: Parameters<typeof AccountPage>[0]['onLogout']
  /** 个人中心退出登录确认框里补的那句（有工具正在装、卸时）；缺省 = 只说原来那句。 */
  logoutNote?: Parameters<typeof AccountPage>[0]['logoutNote']
  /** 从个人中心左上角返回来源页；缺省 = 回到首页。 */
  onAccountBack?: () => void
  /** 个人中心左上角返回按钮文案（例如「返回创作」）；缺省 = 「回首页」。 */
  accountBackLabel?: string
}

export function BusinessPage({
  api,
  page,
  accountTab,
  accountTabRequest,
  accountRechargeAmount,
  accountSession,
  accountKeyTools,
  tutorialTopic,
  packageSite,
  paymentReturn,
  onSessionsChanged,
  beforeResume,
  onBackupRestored,
  onToolConfigSaved,
  toolConfigConfirmed,
  installedProviders,
  codexDesktopInstalled,
  subscriptionApplication,
  onSubscriptionActivated,
  onSubscriptionPurchased,
  onAccountTabChange,
  onLogout,
  logoutNote,
  onAccountBack,
  accountBackLabel,
  ...actions
}: BusinessPageProps) {
  if (page === 'account')
    return (
      <AccountPage
        api={api}
        initialTab={accountTab}
        tabRequest={accountTabRequest}
        rechargeAmount={accountRechargeAmount}
        paymentReturn={paymentReturn}
        accountSession={accountSession}
        keyTools={accountKeyTools}
        onLogin={actions.openLogin}
        onAccountChanged={actions.onAccountChanged ?? actions.refresh}
        onBack={onAccountBack ?? (actions.navigate ? () => actions.navigate?.('home') : undefined)}
        backLabel={accountBackLabel}
        onSwitchAccount={actions.switchAccount}
        onOpenHealth={actions.navigate ? () => actions.navigate?.('health') : undefined}
        onRequestApp={actions.navigate ? () => actions.navigate?.('feedback', 'form') : undefined}
        onRewriteKey={actions.onRewriteKey}
        onConfigureTool={actions.openConfig}
        onToolConfigSaved={onToolConfigSaved}
        toolConfigConfirmed={toolConfigConfirmed}
        subscriptionApplication={subscriptionApplication}
        onSubscriptionActivated={onSubscriptionActivated}
        onSubscriptionPurchased={onSubscriptionPurchased}
        onOpenHelp={actions.openHelp}
        onTabChange={onAccountTabChange}
        onLogout={onLogout}
        logoutNote={logoutNote}
        active={actions.active}
      />
    )
  if (page === 'sessions')
    return <SessionsPage api={api} onSessionsChanged={onSessionsChanged} beforeResume={beforeResume} installedProviders={installedProviders} onOpenTools={actions.navigate ? () => actions.navigate?.('home') : undefined} active={actions.active} />
  if (page === 'extensions')
    return <PluginsHub key={accountSession && sessionScope(accountSession)} api={api} installedProviders={installedProviders} codexDesktopInstalled={codexDesktopInstalled} onRecommend={actions.navigate ? () => actions.navigate?.('feedback', 'form') : undefined} onOpenHelp={actions.openHelp} onSystemChanged={actions.onSystemChanged} onOpenHome={actions.navigate ? () => actions.navigate?.('home') : undefined} active={actions.active} />
  if (page === 'health') return <HealthPage api={api} accountSession={accountSession} {...actions} />
  if (page === 'feedback') return <FeedbackPage api={api} {...actions} />
  if (page === 'remote') return <CodexRemotePage api={api} active={actions.active} navigate={actions.navigate} onOpenHelp={actions.openHelp} />
  if (page === 'settings') {
    // Codex 桌面端和命令行共用一份备份，不能因此把命令行也算作已安装。
    const backups = codexDesktopInstalled && installedProviders && !installedProviders.includes('codex') ? [...installedProviders, 'codex'] : installedProviders
    return <SettingsPage api={api} {...actions} onBackupRestored={onBackupRestored} installedProviders={backups} />
  }
  if (page === 'tutorial') return <TutorialPage {...actions} topic={tutorialTopic} packageSite={packageSite} />
  // 聊天、画布、视频剪辑合成了「创作」（融合第 1 步）：视频工作台在 features/create 里，跟对话同一页，不在这里画。
  return null
}

export {
  AccountPage,
  SessionsPage,
  FeedbackPage,
  HealthPage,
  SettingsPage,
  TutorialPage,
}
export { SavedAccounts } from './SavedAccounts'
