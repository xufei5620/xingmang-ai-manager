import type { AutomationSchedule } from '../../../core/automation-contract'
import bday from '../../assets/automations/bday.webp'
import bill from '../../assets/automations/bill.webp'
import check from '../../assets/automations/check.webp'
import clean from '../../assets/automations/clean.webp'
import hist from '../../assets/automations/hist.webp'
import mom from '../../assets/automations/mom.webp'
import news from '../../assets/automations/news.webp'
import night from '../../assets/automations/night.webp'
import plan from '../../assets/automations/plan.webp'
import prep from '../../assets/automations/prep.webp'
import rain from '../../assets/automations/rain.webp'
import review from '../../assets/automations/review.webp'
import stock from '../../assets/automations/stock.webp'
import story from '../../assets/automations/story.webp'
import tidy from '../../assets/automations/tidy.webp'
import wall from '../../assets/automations/wall.webp'
import week from '../../assets/automations/week.webp'
import word from '../../assets/automations/word.webp'
import type { AutomationNeed } from './types'

export type TemplateGroup = '工作' | '电商' | '系统' | '学习' | '生活'

export interface AutomationTemplate {
  id: string
  title: string
  group: TemplateGroup
  detail: string
  content: string
  schedule: AutomationSchedule
  image: string
  needs: ReadonlyArray<AutomationNeed>
}

function daily(time: string): AutomationSchedule {
  return { frequency: 'daily', time }
}

function workdays(time: string): AutomationSchedule {
  return { frequency: 'workdays', time }
}

export const templateGroups: ReadonlyArray<TemplateGroup> = ['工作', '电商', '系统', '学习', '生活']

export const automationTemplates: ReadonlyArray<AutomationTemplate> = [
  { id: 'news', title: '每日资讯', group: '工作', detail: '精选行业资讯，附原文链接', content: '检索与我所在行业相关的新闻，精选 5 条，每条一句话概括并附原文链接。', schedule: daily('08:30'), image: news, needs: ['web'] },
  { id: 'plan', title: '每日日程', group: '工作', detail: '汇总日历与待办，按优先级排序', content: '读取我的日历和待办，按优先级排列今天的事项，并提示时间冲突。', schedule: workdays('08:00'), image: plan, needs: ['calendar'] },
  { id: 'prep', title: '会议准备', group: '工作', detail: '会前 1 小时整理会议资料', content: '会议开始前 1 小时，列出上次会议结论、相关文件和待讨论的问题。', schedule: workdays('09:00'), image: prep, needs: ['calendar'] },
  { id: 'week', title: '每周周报', group: '工作', detail: '汇总本周工作并生成周报', content: '汇总本周完成的任务和文件，生成一页周报，发送前由我确认。', schedule: { frequency: 'weekly', weekday: 5, time: '17:00' }, image: week, needs: [] },
  { id: 'review', title: '差评提醒', group: '电商', detail: '识别新差评并撰写回复草稿', content: '筛选店铺新增差评，分析原因并逐条撰写回复，由我确认后发送。', schedule: daily('10:00'), image: review, needs: ['shop'] },
  { id: 'stock', title: '库存预警', group: '电商', detail: '列出库存不足的商品', content: '分析库存表，列出三天内将售罄的商品，并计算建议补货量。', schedule: daily('18:00'), image: stock, needs: [] },
  { id: 'bill', title: '每日对账', group: '电商', detail: '核对收款与订单', content: '核对今天的收款与订单，标记不一致的记录并说明原因。', schedule: daily('23:00'), image: bill, needs: ['payment'] },
  { id: 'story', title: '睡前故事', group: '生活', detail: '3 分钟读完，附插画', content: '为 5 岁孩子创作一个 3 分钟的睡前故事，风格温和，附一张插画。', schedule: daily('20:30'), image: story, needs: ['image'] },
  { id: 'word', title: '每日单词', group: '学习', detail: '5 个新单词，附例句', content: '每天提供 5 个新单词及例句，并复习前一天的内容。', schedule: daily('07:30'), image: word, needs: [] },
  { id: 'hist', title: '历史上的今天', group: '学习', detail: '每天一则历史事件', content: '从科技、电影、音乐领域选取一则历史上的今天，简要介绍并附图。', schedule: daily('07:50'), image: hist, needs: ['web', 'image'] },
  { id: 'rain', title: '天气提醒', group: '生活', detail: '天气、穿衣与带伞建议', content: '查询今天的天气，提供穿衣和带伞建议。', schedule: daily('07:00'), image: rain, needs: ['web'] },
  { id: 'mom', title: '家人联系提醒', group: '生活', detail: '每周提醒，附聊天话题', content: '提醒我给父母打电话，附当地天气和两个聊天话题。', schedule: { frequency: 'weekly', weekday: 7, time: '10:00' }, image: mom, needs: ['web'] },
  { id: 'tidy', title: '文件整理', group: '系统', detail: '按类型归类，执行前确认', content: '将下载文件夹按类型和月份归类，无法判断的文件由我确认。', schedule: { frequency: 'weekly', weekday: 7, time: '21:00' }, image: tidy, needs: [] },
  { id: 'clean', title: '磁盘清理', group: '系统', detail: '查找大文件和重复文件', content: '查找大文件和重复文件并列表展示，由我确认后删除。', schedule: { frequency: 'monthly', day: 1, time: '20:00' }, image: clean, needs: [] },
  { id: 'night', title: '夜间测试', group: '系统', detail: '自动运行测试并分析失败原因', content: '运行项目测试，如有失败，分析原因并在早上汇报。', schedule: daily('02:00'), image: night, needs: [] },
  { id: 'bday', title: '生日提醒', group: '生活', detail: '提前 3 天提醒，附礼物建议', content: '家人朋友生日前 3 天提醒我，并推荐三种礼物。', schedule: daily('09:00'), image: bday, needs: ['calendar'] },
  { id: 'check', title: '体检提醒', group: '生活', detail: '时间、证件与空腹要求', content: '体检前一天提醒我到达时间、所需证件和禁食时间。', schedule: { frequency: 'monthly', day: 1, time: '20:00' }, image: check, needs: ['calendar'] },
  { id: 'wall', title: '每周壁纸', group: '生活', detail: '根据照片生成新壁纸', content: '每周一根据我家猫的照片，生成一张不同画风的手机壁纸。', schedule: { frequency: 'weekly', weekday: 1, time: '08:00' }, image: wall, needs: ['image'] },
]

export function findTemplate(id: string | null): AutomationTemplate | undefined {
  return id === null ? undefined : automationTemplates.find((template) => template.id === id)
}
