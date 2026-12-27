import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { helpArticles } from './help-content'

// 引号里的字是客户需要在界面上找的。按步骤对照实际入口，避免拿另一个页面的同名按钮作证。
const navigation = '../app/navigation.ts'
const apps = '../../core/app-center-contract.ts'
const guides: Record<string, Record<string, string[]>> = {
  'home-chat': {
    [navigation]: ['首页', '历史对话'],
    'home/Composer.tsx': ['权限', '开始'],
    'conversation/ApprovalCard.tsx': ['拒绝'],
    'conversation/ConversationComposer.tsx': ['停止'],
    'conversation/stop-notice.ts': ['发送结果未确认'],
  },
  teamwork: {
    [navigation]: ['应用中心'],
    'app-center/app-presentation.ts': ['多 AI 分工'],
    'home/Composer.tsx': ['开始'],
    'teamwork/PlanCard.tsx': ['任务清单', '开始'],
    '../host/pages/teamwork/TeamworkComposer.tsx': ['停止'],
    'teamwork/TeamworkPage.tsx': ['继续', '重新生成'],
  },
  'group-chat': {
    [navigation]: ['应用中心'],
    [apps]: ['AI 群聊'],
    'group-chat/GroupChatPage.tsx': ['新建群聊'],
    'group-chat/NewGroupChat.tsx': ['项目文件夹', '发送'],
    'group-chat/FolderMenu.tsx': ['不使用文件夹'],
    'group-chat/group-chat-state.ts': ['采用此版本', '继续', '重试'],
    'group-chat/GroupChatDialogs.tsx': ['写入'],
    'group-chat/FollowUpComposer.tsx': ['全部停止'],
  },
  bots: {
    [navigation]: ['应用中心'],
    [apps]: ['Bot'],
    'bots/BotOverview.tsx': ['新建 Bot', '生成配置', '文件整理'],
    'bots/BotCreate.tsx': ['试运行', '确认并启用', '停止'],
    'bots/TidyBoard.tsx': ['确认整理'],
    'bots/BotDetail.tsx': ['暂停', '继续', '放弃本次'],
  },
  'mail-report': {
    [navigation]: ['应用中心'],
    [apps]: ['邮件汇报'],
    'mail/MailSetup.tsx': ['选择邮箱', '连接', '隐私过滤', '每日更新时间', '分析模型', '同意并开始'],
    'mail/MailColumn.tsx': ['每日汇报', '汇报设置'],
    'mail/MailReportPage.tsx': ['重新分析'],
    'mail/MailSettings.tsx': ['断开'],
  },
  automations: {
    [navigation]: ['自动任务'],
    'automations/AutomationsPage.tsx': ['新建任务', '执行记录', '查看', '停止', '继续'],
    'automations/TaskEditor.tsx': ['执行时间', '创建', '试运行'],
    'automations/automation-state.ts': ['待确认', '结果未确认，请查看对话'],
  },
  canvas: {
    [navigation]: ['应用中心'],
    [apps]: ['无限画布'],
    'storage/StorageFolderSection.tsx': ['选择位置'],
    'storage/ChooseFolderDialog.tsx': ['使用此位置'],
    'canvas/LibraryPages.tsx': ['全部画布', '新建画布'],
    'canvas/GenerationPages.tsx': ['生成图片', '停止'],
    'canvas/GenerationControls.tsx': ['生成'],
    'canvas/OutputTile.tsx': ['结果待核对', '查询结果', '图片没有存下来', '重新保存'],
  },
  classic: {
    '../../../electron/bootstrap/ui-services.ts': ['切回经典界面', '切回 1.0 新界面'],
    'crash/crash-state.ts': ['重新加载', '切回经典界面', '取消', '切回并重新启动'],
  },
}

describe('help guides', () => {
  for (const [id, sources] of Object.entries(guides)) {
    it(`matches the page and control names in ${id} to the corresponding UI`, () => {
      const article = helpArticles.find((item) => item.id === id)
      if (!article) throw new Error(`missing guide ${id}`)
      const text = article.steps.map((step) => step.text).join('\n')
      const labels = Array.from(text.matchAll(/“([^”]+)”/g), (match) => match[1])
      expect(labels.sort()).toEqual(Object.values(sources).flat().sort())
      for (const { action } of article.steps) {
        if (action) expect(labels).toContain(action.label)
      }
      for (const [file, names] of Object.entries(sources)) {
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
