import type { ToastMessage } from '../ui/Toast'
import type { BotsPageProps } from '../pages/bots/types'
import {
  allowedDraft, emptyOverview, mailBot, newsBot, newsFewBot, newsLateBot, newsRunningBot, newsSetupBot, overview, overviewWith, quizDraft, reviewDraft,
  salesAskingBot, salesDoneBot, salesDraft, salesFailedBot, salesMissedBot, salesNewFilesBot, salesNoBalanceBot, salesPausedBot, salesRestoredBot, salesRunningBot, salesSkippedBot, salesStoppedBot, salesTooLongBot,
  tidyBot, tidyListingBot, tidyMovedBot, tidyMovingBot, tidyPartlyMovedBot, tidyRestoredBot, tidySetupBot, tryingDraft,
} from './bots'

export interface BotsScenario extends Pick<BotsPageProps, 'view' | 'overview' | 'mail'> {
  readonly theme?: 'dark'
  /** 打开以后依次点哪些按钮。 */
  readonly open?: string | ReadonlyArray<string>
  readonly toast?: ToastMessage
}

function showBot(bot: Extract<BotsPageProps['view'], { page: 'detail' }>['bot'], extra: Partial<BotsScenario> = {}): BotsScenario {
  return { view: { page: 'detail', bot }, overview: overviewWith(bot), mail: mailBot, ...extra }
}

function showDraft(draft: Extract<BotsPageProps['view'], { page: 'create' }>['draft'], extra: Partial<BotsScenario> = {}): BotsScenario {
  return { view: { page: 'create', draft }, overview, mail: mailBot, ...extra }
}

const list: BotsScenario = { view: { page: 'overview' }, overview, mail: mailBot }

/** 键是界面稿里的画面名。 */
export const botsScenarios: Readonly<Record<string, BotsScenario>> = {
  应用7_Bot_首次打开: { view: { page: 'overview' }, overview: emptyOverview, mail: null },
  应用7_Bot_全部Bot: list,
  应用7_Bot_执行中: { ...list, overview: { ...overviewWith(newsRunningBot, salesSkippedBot), recentRuns: overview.recentRuns.filter(({ companionId }) => companionId !== 'news').map((run) => run.companionId === 'sales' ? { ...run, summary: '上次任务未完成，已跳过', outcome: 'skipped-still-running' } : run) } },
  应用7_Bot_深色: { ...list, theme: 'dark' },
  应用7_Bot_资讯1设置主题: showBot(newsSetupBot),
  应用7_Bot_资讯2今日资讯: showBot(newsBot),
  应用7_Bot_资讯3内容较少: showBot(newsFewBot),
  应用7_Bot_资讯4补充执行: showBot(newsLateBot),
  应用7_Bot_整理1选择文件夹: showBot(tidySetupBot),
  应用7_Bot_整理2确认清单: showBot(tidyBot),
  应用7_Bot_整理3移动中: showBot(tidyMovingBot),
  应用7_Bot_整理4已完成: showBot(tidyMovedBot),
  应用7_Bot_整理5部分未还原: showBot(tidyRestoredBot),
  应用7_Bot_新建1描述需求: showDraft(null),
  应用7_Bot_新建2配置: showDraft(salesDraft),
  应用7_Bot_新建2授权文件: showDraft(allowedDraft),
  应用7_Bot_新建2_深色: showDraft(allowedDraft, { theme: 'dark' }),
  应用7_Bot_新建3试运行: showDraft(reviewDraft),
  应用7_Bot_新建3口算题: showDraft(quizDraft),
  应用7_Bot_对账1已完成: showBot(salesDoneBot),
  应用7_Bot_对账2待回答: showBot(salesAskingBot),
  应用7_Bot_对账2新文件待确认: showBot(salesNewFilesBot),
  应用7_Bot_对账3余额不足: showBot(salesNoBalanceBot),
  应用7_Bot_对账4执行失败: showBot(salesFailedBot),
  应用7_Bot_对账5更换AI: showBot(salesFailedBot, { open: '更换 AI' }),
  应用7_Bot_对账6已暂停: showBot(salesPausedBot, { toast: { text: '已暂停 销售对账', actionLabel: '撤销' } }),
  应用7_Bot_提问1_以后按此处理: showBot(salesAskingBot, { open: ['1不计入3 条，视为调货，销售额 ¥2,826', '以后按此处理'] }),
  应用7_Bot_提问2_本次未运行: showBot(salesMissedBot),
  应用7_Bot_提问3_重新启动后: showBot(salesRestoredBot, { open: '1不计入3 条，视为调货，销售额 ¥2,826' }),
  应用7_Bot_提问4_已停止: showBot(salesStoppedBot),
  应用7_Bot_提问_深色: showBot(salesAskingBot, { theme: 'dark' }),
  停下1_Bot运行满1小时: showBot(salesTooLongBot),
  停下2_Bot连续3次未完成: showBot(salesFailedBot),
  停下3_全部Bot待处理: { ...list, overview: { ...overviewWith(salesTooLongBot), recentRuns: overview.recentRuns.map((run) => run.companionId === 'sales' ? { ...run, summary: '运行满 1 小时，已暂停', outcome: 'stopped' } : run) } },
}

/** 界面稿里没有画的，只给自己看。 */
export const extraBotsScenarios: Readonly<Record<string, BotsScenario>> = {
  Bot_没开开机启动: { view: { page: 'detail', bot: salesDoneBot }, overview: { ...overviewWith(salesDoneBot), runsWithoutOpening: false }, mail: mailBot },
  Bot_整理未完成: showBot(tidyPartlyMovedBot),
  Bot_分析文件中: showBot(tidyListingBot),
  Bot_运行中: showBot(salesRunningBot),
  Bot_生成配置: showDraft({ ...salesDraft, phase: 'writing' }),
  Bot_生成配置失败: showDraft({ ...salesDraft, phase: 'failed', failedAt: 'writing', failureMessage: '所选 AI 暂时没有回应，请稍后重试。' }),
  Bot_试运行中: showDraft(tryingDraft),
  Bot_勾了网页: showDraft({ ...allowedDraft, webAllowed: true, sites: [{ siteId: 'clay', name: '陶艺论坛', address: 'example.com/clay' }] }),
}
