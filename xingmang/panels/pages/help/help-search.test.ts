import { describe, expect, it } from 'vitest'
import { diagnosisIssues } from '../../fixtures/help'
import { helpArticles, helpCategories } from './help-content'
import { findArticles, findLocalIssue, supportRequestFor } from './help-search'
import type { DiagnosisSummary, HelpArticle } from './types'

const content = { categories: helpCategories, articles: helpArticles }

function search(query: string, categoryId: string | null = null): ReadonlyArray<string> {
  return findArticles(content, { query, categoryId }).map(({ id }) => id)
}

function article(id: string): HelpArticle {
  const found = helpArticles.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`missing article ${id}`)
  return found
}

describe('help content', () => {
  it('points to the canvas library and the location selected during export', () => {
    const steps = article('image-location').steps
    expect(steps[0]?.text).toMatch(/无限画布.*我的素材/)
    expect(steps[0]?.action).toEqual({ label: '无限画布', target: 'canvas' })
    expect(steps[1]?.text).toMatch(/下载.*选择.*位置/)
    expect(steps.map(({ text }) => text).join(' ')).not.toContain('“图片”文件夹')
  })

  it('does not promise how many minutes a payment takes to arrive', () => {
    expect(article('payment').steps[0]?.text).toContain('通常很快到账')
    expect(helpArticles.flatMap(({ steps }) => steps).map(({ text }) => text).join('\n')).not.toMatch(/分钟内?到账/)
  })

  it('directs usage questions to individual requests, not a conversation rollup', () => {
    const text = article('usage').steps.map(({ text }) => text).join(' ')
    expect(text).toMatch(/使用记录.*请求编号.*扣费方式/)
    expect(text).not.toContain('按对话汇总')
  })

  it('uses actual installation, download and diagnostic controls', () => {
    const steps = article('tool-install').steps
    expect(steps.map(({ text, action }) => text + action?.label).join('')).not.toMatch(/选择安装位置|其他磁盘|2 GB|自动补全/)
    expect(steps[0]?.action).toEqual({ label: 'AI 智能体', target: 'agents' })
    expect(steps[1]?.action?.target).toBe('network-settings')
  })

  it('only suggests reinstalling when the managed tool offers that command', () => {
    expect(article('tool-crash').steps[1]?.text).toMatch(/三个点.*部分.*重新安装/)
    expect(article('antivirus').steps.at(-1)?.text).toMatch(/“重试”.*“安装”/)
    expect(article('antivirus').steps.map(({ text }) => text).join('')).not.toContain('添加到信任区')
  })

  it('distinguishes exit-time updates from a successful switch', () => {
    const text = article('classic').steps.map(({ text }) => text).join(' ')
    expect(text).toMatch(/等待完成.*继续安装.*仍然退出/)
    expect(text).toMatch(/退出，下次再安装.*更新后.*切换/)
    expect(text).toMatch(/重新加载.*取消.*切回并重新启动/)
  })

  it('explains how to take notes to a new chat when compression is unavailable', () => {
    const guide = article('context-full')
    expect(guide.steps[0]?.text).toMatch(/复制.*新建对话.*粘贴/)
    expect(guide.steps[0]?.text).not.toMatch(/选择携带摘要|压缩并继续/)
    expect(guide.steps[0]?.action?.target).toBe('new-conversation')
  })

  it('takes the customer to history without promising cross-tool continuation', () => {
    const guide = article('native-app')
    expect(guide.steps[0]?.action?.target).toBe('history')
    expect(guide.steps[0]?.text).toContain('历史对话')
    expect(guide.steps[0]?.text).not.toContain('同步写入')
  })

  it('explains how to make the sales Bot example ready for a trial', () => {
    const text = article('bots').steps.map(({ text }) => text).join(' ')
    expect(text).toMatch(/“权限”.*“选择”.*允许访问此文件夹.*发送给 AI 的文件.*勾选.*“试运行”/)
    expect(search('发送给 AI 的文件')).toContain('bots')
  })

  it('locates interrupted tasks, files and billable requests in both task guides', () => {
    const text = article('teamwork').steps.map(({ text }) => text).join('\n')
    expect(text).toMatch(/右侧.*“文件”/)
    expect(text).toMatch(/右上角.*“继续”.*所有/)
    expect(text).toMatch(/没有进展.*“重试”.*再次扣费/)
    expect(text).toMatch(/“由另一个 AI 检查”默认开启.*按实际用量计费.*关闭/)
    expect(article('automations').steps.at(-1)?.text).toMatch(/已有进展.*“继续”.*“重试”.*再次扣费/)
  })

  it('separates stopping a run, disabling a schedule and pending requests', () => {
    const text = article('automations').steps.map(({ text }) => text).join('\n')
    expect(text).toMatch(/开关.*排队.*不再定时运行.*不会停止正在执行.*“停止本次”.*已发出.*仍可能扣费/)
    expect(text).toMatch(/仍需.*“执行记录”.*单独处理.*“待回答”.*“回答”.*“待确认”.*“查看”/)
  })

  it('distinguishes the group stop icon from stopping just one waiting member', () => {
    const text = article('group-chat').steps.map(({ text }) => text).join('\n')
    expect(text).toMatch(/方块.*全部停止/)
    expect(text).toMatch(/待确认.*“停止”只停.*一家/)
    expect(text).toMatch(/未确认停止.*再次停止/)
  })

  it('explains what checking a picture can recover before asking again', () => {
    const text = article('canvas').steps.map(({ text }) => text).join('\n')
    expect(text).toMatch(/查询结果.*本机.*链接/)
    expect(text).toMatch(/没找回.*用量明细/)
    expect(text).toMatch(/重试.*重新生成.*扣费/)
  })

  it('distinguishes a single retry from the group button and the confirmation dialog', () => {
    const steps = article('canvas').steps.map(({ text }) => text)
    expect(steps.find((text) => text.includes('没找回'))).toMatch(/先.*用量明细.*别点其他组/)
    expect(steps.find((text) => text.includes('“重试”'))).toMatch(/卡片.*“重试”只.*这一张.*全部成功.*标题.*“重新生成”.*整组/)
    expect(steps.find((text) => text.includes('确认框'))).toMatch(/“重新生成”.*重试一张.*只.*一张.*“先不生成”/)
  })

  it('distinguishes editing a refused board prompt from retrying the original picture', () => {
    const steps = article('image-failed').steps.map(({ text }) => text)
    expect(steps.find((text) => text.includes('“改描述”'))).toMatch(/“生成图片”页.*先.*复制.*“改描述”.*原描述.*替换.*输入框/)
    expect(steps).toContainEqual(expect.stringMatching(/画布.*审核.*“改描述”.*不会.*生成/))
    expect(steps).toContainEqual(expect.stringMatching(/“重试”.*原描述.*可能已扣费.*“先不生成”/))
    expect(steps.join('')).not.toContain('只有“重试”')
    expect(search('修改描述 输入框')).toContain('image-failed')
    expect(search('改描述 审核')).toContain('image-failed')
  })

  it('separates possible image charges, recovery and a new paid attempt', () => {
    const steps = article('image-failed').steps
    const text = steps.map((step) => step.text).join('\n')
    expect(text).not.toMatch(/失败不扣费|重新下载/)
    expect(text).toMatch(/“未扣费”.*“可能已扣费，以用量明细为准”/)
    expect(text).toMatch(/“结果待核对”.*“查询结果”/)
    expect(text).toMatch(/“图片没有存下来”.*“重新保存”/)
    expect(text).toMatch(/“重试”.*重新生成.*扣费/)
    expect(steps.some(({ action }) => action?.target === 'usage')).toBe(true)
    expect(steps.flatMap(({ action }) => action ? [action.target] : [])).toEqual(['usage'])
  })

  it('gives every article a unique id, a known category and at least one step', () => {
    expect(new Set(helpArticles.map(({ id }) => id)).size).toBe(helpArticles.length)
    const known = helpCategories.map(({ id }) => id)
    for (const { categoryId, steps } of helpArticles) {
      expect(known).toContain(categoryId)
      expect(steps.length).toBeGreaterThan(0)
    }
    for (const id of known) expect(search('', id).length).toBeGreaterThan(0)
  })
})

describe('findArticles', () => {
  it('also finds visible steps and actions while keeping title and keyword matches first', () => {
    expect(search('权限')).toContain('home-chat')
    expect(search('发送结果未确认')).toEqual(['interrupted', 'home-chat'])
    expect(search('隐私过滤 立即更新')).toContain('mail-report')
    expect(search('群聊 未确认停止')).toEqual(['group-chat'])
    expect(search('没有存下来')).toEqual(expect.arrayContaining(['canvas', 'image-failed']))
    expect(search('用量明细')[0]).toBe('usage')
    expect(search('试运行')).toEqual(expect.arrayContaining(['bots', 'automations']))
  })

  it('lists everything or one category when nothing is typed', () => {
    expect(search('')).toHaveLength(helpArticles.length)
    expect(search('   ', 'network')).toEqual(['offline', 'proxy', 'send-logs'])
  })

  it('needs every word to match when an exact match exists, ignoring case', () => {
    expect(search('API 无效')).toEqual(['api-key'])
    expect(search('api KEY')).toEqual(search('API Key'))
    expect(search('clash')).toEqual(['proxy'])
  })

  it('finds a casually worded sentence by its closest pieces', () => {
    expect(search('连不上网')[0]).toBe('offline')
  })

  it('searches all categories even after one was picked', () => {
    expect(search('clash', 'account')).toEqual(['proxy'])
  })

  it('finds the Bot and group chat guides by the actions shown on screen', () => {
    expect(search('打开表格')[0]).toBe('bots')
    expect(search('采用此版本')[0]).toBe('group-chat')
  })

  it.each([
    ['由另一个 AI 检查', 'teamwork'],
    ['立即更新', 'mail-report'],
    ['待回答', 'automations'],
    ['待确认', 'automations'],
    ['重命名', 'canvas'],
    ['创建副本', 'canvas'],
  ])('finds the relevant guide first for %s', (query, id) => {
    expect(search(query)[0]).toBe(id)
  })

  it('finds the new guides by everyday names, charges and ways to stop', () => {
    const guides = [
      ['首页对话', 'home-chat'], ['分工', 'teamwork'], ['群聊', 'group-chat'], ['bot', 'bots'],
      ['每日汇报', 'mail-report'], ['自动任务', 'automations'], ['画布', 'canvas'], ['经典界面', 'classic'],
    ]
    for (const [query, id] of guides) {
      expect(search(query, 'network'), query).toContain(id)
      expect(search(`${query} 扣费`), query).toContain(id)
      expect(search(`${query} 停止`), query).toContain(id)
    }
    expect(search('群聊')[0]).toBe('group-chat')
    expect(search('停止')).toContain('automations')
    expect(search('扣费')).toContain('mail-report')
  })

  it('returns nothing instead of guessing when no piece matches', () => {
    expect(search('zzzz')).toEqual([])
  })
})

describe('findLocalIssue', () => {
  const diagnosis: DiagnosisSummary = { status: 'done', issues: diagnosisIssues, fixed: [] }

  it('points at the problem this computer really has', () => {
    expect(findLocalIssue(diagnosis, '连不上网')?.id).toBe('proxy')
    expect(findLocalIssue(diagnosis, 'CODEX')?.id).toBe('key')
  })

  it('says nothing without a query, without a match, or before a finished check', () => {
    expect(findLocalIssue(diagnosis, '')).toBeUndefined()
    expect(findLocalIssue(diagnosis, '发票')).toBeUndefined()
    expect(findLocalIssue({ status: 'running' }, '连不上网')).toBeUndefined()
    expect(findLocalIssue({ status: 'done', issues: [], fixed: [] }, '连不上网')).toBeUndefined()
  })
})

describe('supportRequestFor', () => {
  it('files money questions under billing and the rest under problems', () => {
    expect(supportRequestFor(article('payment'))).toEqual({ topic: 'billing', text: '已付款但余额未到账' })
    expect(supportRequestFor(article('password')).topic).toBe('problem')
  })
})
