import type { ChatActivityRecord, ChatApprovalDetails, ChatConversationDetail, ChatErrorCode, ChatFileChangeItem, ChatInteractiveRequest, ChatMessageAttachmentInput, ChatMessageRecord, ChatTurnFileChanges } from '../../core/chat-contract'
import type { ComposerSelection } from '../pages/home/types'
import type { ConversationPageProps } from '../pages/conversation/ConversationPage'
import type { FileDiff } from '../pages/conversation/FileChanges'
import { projectScenarios } from './projects'
import { questionScenarios } from './questions'

/** 示例数据里的一刻：正在跑的那一步从这时往前算。 */
const now = new Date(2025, 11, 26, 14, 32, 0)

function at(seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString()
}

const turnId = 'turn-1'
const conversationId = 'conversation-orders'
const orderFiles: ReadonlyArray<ChatMessageAttachmentInput> = ['订单_11月.xlsx', '订单_12月.xlsx', '退货记录.xlsx'].map((name, index) => ({ attachmentId: `order-${index}`, name, kind: 'file', sizeBytes: 48_000 }))
const question = '合并 11 月、12 月的订单表和退货记录，去除重复订单，按客户汇总实收金额'
const thoughts = [
  '先核对三张表的列名是否一致，再确定去重依据。退货记录没有客户名称，只能通过订单号关联。',
  '11 月和 12 月的表中有 9 个订单号重复，都是月底跨月的订单，保留付款时间较早的一条。',
  '金额按“实付金额”计算，不使用“订单金额”，否则会包含优惠券抵扣的部分。',
]
const mergeCommand = 'python 合并订单.py --orders 订单_11月.xlsx 订单_12月.xlsx --refunds 退货记录.xlsx --out 客户汇总.xlsx'
const mergeOutput = '读取 订单_11月.xlsx：198 行\n读取 订单_12月.xlsx：223 行\n读取 退货记录.xlsx：17 行\n重复订单：9\n写入 客户汇总.xlsx：86 行'

function userMessage(content = question, attachments = orderFiles): ChatMessageRecord {
  return { messageId: 'user', turnId, role: 'user', content, attachments, createdAt: at(-72), status: 'completed' }
}

let activityCount = 0

function activity(kind: ChatActivityRecord['kind'], change: Partial<ChatActivityRecord> = {}, content = '', startedAt = at(-60)): ChatMessageRecord {
  activityCount += 1
  const activityId = `activity-${activityCount}`
  return {
    messageId: activityId,
    turnId,
    role: kind === 'thinking' ? 'reasoning' : 'tool',
    content,
    createdAt: startedAt,
    status: change.status === 'running' ? 'streaming' : 'completed',
    activity: { activityId, sequence: activityCount, kind, status: 'completed', ...change },
  }
}

function answer(content: string, change: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  activityCount += 1
  return { messageId: `answer-${activityCount}`, turnId, role: 'assistant', content, createdAt: at(0), status: 'completed', ...change }
}

const thinking = activity('thinking', { durationMs: 8000 }, thoughts.join('\n'))
const reading = activity('read-file', { fileNames: orderFiles.map(({ name }) => name) })
const remark = answer('列名一致。11 月和 12 月的表中有 9 个订单号重复，将保留付款时间较早的一条。', { createdAt: at(-50) })
const checking = activity('command', { durationMs: 2000, command: 'python 检查列名.py', output: '三张表列名一致' })
const merging = activity('command', { durationMs: 12000, command: mergeCommand, output: mergeOutput })
const editing = activity('edit-file', { fileNames: ['客户汇总.xlsx', '合并说明.md', '客户名单.csv', '客户汇总_旧.xlsx'] })
/** 从头做到哪一步。界面稿里的几张停在不同的地方。 */
const started = [thinking, reading]
const read = [...started, remark]
const merged = [...read, checking, merging]
const edited = [...merged, editing]

const partialAnswer = '已合并三张表，共 412 单，去除重复订单 9 单，涉及 86 位客户。实收金额最高的是木南花艺，38 单，¥12,460；其次是青山窑，31 单，¥9,870。'
const fullAnswer = `已合并三张表，共 **412 单**，去除重复订单 9 单，涉及 86 位客户。实收金额最高的三位客户：

| 客户 | 订单 | 退款 | 实收金额 |
|---|---:|---:|---:|
| 木南花艺 | 38 | 1 | ¥12,460 |
| 青山窑 | 31 | 0 | ¥9,870 |
| 北野茶室 | 27 | 2 | ¥8,215 |

苏州青木有 2 单的实付金额为 0，已保留并标注，请确认是否为赠品。`
const giftNote = '苏州青木有 2 单的实付金额为 0，已保留并标注，请确认是否为赠品。'
const plan = `### 执行计划

1. 核对三张表的列名，确定去重依据
2. 合并订单并去重，用订单号关联退货记录
3. 按客户汇总订单数、退款和实收金额，写入 \`客户汇总.xlsx\`
4. 补全 \`客户名单.csv\` 中缺少的地区和首次下单时间

不修改原订单表。实付金额为 0 的订单单独标注。`

const script = `import csv
from collections import defaultdict
from pathlib import Path

import openpyxl

FOLDER = Path("客户对账")
ORDERS = ["订单_11月.xlsx", "订单_12月.xlsx"]
REFUNDS = "退货记录.xlsx"


def read_rows(name):
    sheet = openpyxl.load_workbook(FOLDER / name, read_only=True).active
    rows = sheet.iter_rows(values_only=True)
    header = [str(cell).strip() for cell in next(rows)]
    for row in rows:
        yield dict(zip(header, row))


def merge(orders):
    seen = {}
    for name in orders:
        for row in read_rows(name):
            key = row["订单号"]
            # 同一订单号保留付款时间较早的一条，月底跨月的订单会在两张表里各出现一次，不能直接相加，否则实收金额会偏高
            if key not in seen or row["付款时间"] < seen[key]["付款时间"]:
                seen[key] = row
    return seen


def refunds():
    total = defaultdict(float)
    for row in read_rows(REFUNDS):
        total[row["订单号"]] += float(row["退款金额"] or 0)
    return total


def main():
    orders = merge(ORDERS)
    back = refunds()
    result = defaultdict(lambda: [0, 0, 0.0])
    for key, row in orders.items():
        item = result[row["客户"]]
        item[0] += 1
        item[1] += 1 if back[key] else 0
        item[2] += float(row["实付金额"] or 0) - back[key]
    with open(FOLDER / "客户汇总.csv", "w", newline="", encoding="utf-8-sig") as file:
        writer = csv.writer(file)
        writer.writerow(["客户", "订单", "退款", "实收金额"])
        for name, item in sorted(result.items(), key=lambda pair: -pair[1][2]):
            writer.writerow([name, *item])


if __name__ == "__main__":
    main()`
const scriptAnswer = `脚本如下，保存后可重复使用：

\`\`\`python
${script}
\`\`\`

按月对比：

| 客户 | 11 月订单 | 11 月金额 | 12 月订单 | 12 月金额 | 退款订单 | 退款金额 | 实收金额 | 最近下单 | 地区 |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| 木南花艺 | 17 | ¥5,820 | 21 | ¥6,790 | 1 | ¥150 | ¥12,460 | 2025-12-24 | 华东 |
| 青山窑 | 14 | ¥4,310 | 17 | ¥5,560 | 0 | ¥0 | ¥9,870 | 2025-12-22 | 华东 |
| 北野茶室 | 12 | ¥3,980 | 15 | ¥4,655 | 2 | ¥420 | ¥8,215 | 2025-12-25 | 华北 |
| 苏州青木 | 9 | ¥2,760 | 11 | ¥3,105 | 0 | ¥0 | ¥5,865 | 2025-12-19 | 华东 |`
const styleSample = `# 一级标题：对账结果

正文段落，**重点内容**用粗体，*补充说明*用斜体，~~作废内容~~加删除线，文件名写作 \`客户汇总.xlsx\`，网址写作[对账说明](https://example.com/help)。

## 二级标题：处理规则

- 重复订单保留付款时间较早的一条
- 金额使用实付金额
  - 不使用订单金额
  - 减去已退款金额

1. 核对列名
2. 合并并去重
3. 按客户汇总

### 三级标题：待确认

- [x] 合并三张表
- [ ] 确认 2 单赠品

> 退货记录中没有客户名称，通过订单号关联。

---

![订单趋势图](https://example.com/trend.png)`
const longQuestion = `请根据下面的客户留言整理一份回复：
1. 木南花艺：上次订的 12 个花器有 1 个口沿有裂，想补发，不想退款。
2. 青山窑：发票抬头写错了，应该是“青山窑陶艺工作室”。
3. 北野茶室：春节前能不能再送一批 200 ml 的杯子，数量 60。
4. 苏州青木：两单赠品什么时候发出？
5. 小满工作室：想预约 1 月 10 日的团体课，8 人。
6. 远山陶社：寄卖的 5 件作品卖出了几件？
7. 林女士：给孩子报的周末班想改到周日上午。
8. 周先生：定制的壶盖尺寸不合适，想寄回修改。
每条回复不超过 60 字，语气礼貌，先答复问题，再说明时间。`

function change(relativePath: string, kind: ChatFileChangeItem['kind'], linesAdded?: number, linesRemoved?: number): ChatFileChangeItem {
  const isText = linesAdded !== undefined
  return { changeId: relativePath, relativePath, kind, linesAdded, linesRemoved, isText, diffAvailable: isText, outsideProjectFolder: false }
}

const changedFiles: ChatTurnFileChanges = {
  turnId,
  items: [change('客户汇总.xlsx', 'added'), change('合并说明.md', 'added', 5, 0), change('客户名单.csv', 'modified', 4, 2), change('客户汇总_旧.xlsx', 'deleted')],
  totalCount: 4,
  complete: true,
}
const customerDiff = '@@ -41,4 +41,6 @@\n 木南花艺,华东,2025-03\n-青山窑,华东,\n+青山窑,华东,2025-08\n 苏州青木,华东,2025-06\n-北野茶室,,2024-11\n+北野茶室,华北,2024-11\n+小满工作室,华南,2025-12\n+远山陶社,西南,2025-12\n'
const noteDiff = '--- /dev/null\n+++ b/合并说明.md\n@@ -0,0 +1,5 @@\n+# 合并说明\n+\n+- 数据来源：订单_11月.xlsx、订单_12月.xlsx、退货记录.xlsx\n+- 去重依据：订单号，保留付款时间较早的一条\n+- 金额口径：实付金额，减去已退款金额\n'
export const conversationDiffs: Readonly<Record<string, FileDiff>> = {
  '客户名单.csv': { status: 'ready', text: customerDiff, truncated: false },
  '合并说明.md': { status: 'ready', text: noteDiff, truncated: false },
}

function approval(details: Partial<ChatApprovalDetails> & Pick<ChatApprovalDetails, 'kind'>): ChatInteractiveRequest {
  return {
    kind: 'permission', requestId: 'request-1', conversationId, turnId, sessionRevision: 1, toolName: 'command', allowAlwaysSupported: false, createdAt: at(0),
    approval: { files: [], folderName: '客户对账', trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true, ...details },
  }
}

const deletedFiles = [['客户汇总_旧.xlsx', 48], ['客户汇总_旧(1).xlsx', 48], ['临时合并.csv', 126]] as const
const deletion = approval({ kind: 'delete-file', trashDisposition: 'permanent', files: deletedFiles.map(([displayName, size]) => ({ displayName, sizeBytes: size * 1024, outsideProjectFolder: false })), command: 'rm "客户汇总_旧.xlsx" "客户汇总_旧(1).xlsx" 临时合并.csv' })
const simpleCommand = approval({ kind: 'command', aiPurpose: '合并三张表并统计金额', command: mergeCommand })
const edition = approval({
  kind: 'edit-file',
  aiPurpose: '更新客户信息，写入合并说明',
  files: [{ displayName: '客户名单.csv', outsideProjectFolder: false, previewDiff: customerDiff }, { displayName: '合并说明.md', outsideProjectFolder: false, previewDiff: noteDiff }],
})
const planRequest: ChatInteractiveRequest = { kind: 'plan', requestId: 'plan-1', conversationId, turnId, sessionRevision: 1, planMarkdown: plan, createdAt: at(0) }
const refunds = { subagentId: 'refunds', displayName: '核对退款订单', taskSummary: '核对退款订单' }
const names = { subagentId: 'names', displayName: '统一客户名称', taskSummary: '统一客户名称' }

export interface ConversationScenario {
  theme?: 'dark'
  provider?: 'codex' | 'claude-code' | 'deepseek'
  title?: string
  questionLog?: ConversationPageProps['questionLog']
  /** 打开、点完以后往提问卡片里填的字。 */
  typed?: string
  /** 右边的“文件、过程”摊开。 */
  workPanelOpen?: boolean
  diffs?: Readonly<Record<string, FileDiff>>
  selection?: Partial<ComposerSelection>
  state?: ConversationPageProps['state']['status']
  detail?: Partial<ChatConversationDetail>
  outgoing?: ConversationPageProps['outgoing']
  earlier?: ConversationPageProps['earlier']
  rechargedBalanceLabel?: string
  installPercent?: number
  /** 左下角的余额，不写就用平常那个数。 */
  balance?: { text: string; low?: boolean }
  /** 打开以后依次点哪些按钮。 */
  open?: ReadonlyArray<string>
  /** 打开、点完以后停在哪。不写就是对话页自己停的地方；`table-end` 是把宽表格滚到最右边。 */
  scroll?: 'top' | 'bottom' | 'table-end'
  /** 界面稿这几张停在上面，但没画“回到最新”。 */
  hidesLatestButton?: boolean
}

function finished(messages: ReadonlyArray<ChatMessageRecord>, user = userMessage()): ConversationScenario {
  return { detail: { messages: [user, ...messages] } }
}

function running(messages: ReadonlyArray<ChatMessageRecord>, change: Partial<ChatConversationDetail> = {}): ConversationScenario {
  return { detail: { messages: [userMessage(), ...messages], runState: 'running', activeTurnId: turnId, ...change } }
}

function waiting(messages: ReadonlyArray<ChatMessageRecord>, pendingRequest: ChatInteractiveRequest): ConversationScenario {
  return running(messages, { runState: 'awaiting-answer', pendingRequest, hasPendingRequest: true })
}

function failed(messages: ReadonlyArray<ChatMessageRecord>, code: ChatErrorCode, hasProgress = messages.length > 0): ConversationScenario {
  const failure = { status: 'failed', hasProgress, failure: { code, customerMessage: '', retryable: false } } as const
  const end = messages.at(-1)
  return finished(end?.role === 'assistant' ? [...messages.slice(0, -1), { ...end, ...failure }] : [...messages, { messageId: 'end', turnId, role: 'system', content: '', createdAt: at(0), ...failure }])
}

function plainQuestion(content: string): ChatMessageRecord {
  return userMessage(content, [])
}

const cut = answer(partialAnswer.slice(0, 57), { fileChanges: changedFiles })
const completed = finished([...edited, answer(fullAnswer, { fileChanges: changedFiles })])
const longConversation = finished([answer(scriptAnswer)], plainQuestion('把合并步骤写成脚本，并按月对比各客户的金额'))
const styles = finished([answer(styleSample)], plainQuestion('用一段示例说明对账结果的排版'))
const interrupted = failed([...edited, cut], 'NETWORK_ERROR')
const answering = running([...edited, answer(`${partialAnswer}\n\n${giftNote.slice(0, 96 - partialAnswer.length)}`, { status: 'streaming' })])
const incomplete = waiting(merged, approval({ kind: 'command', complete: false, command: 'python 合并订单.py --orders 订单_11月.xlsx 订单_12月.xlsx --refunds 退货记录.xlsx --filter "实付金额' }))
const thinkingNow = activity('thinking', { status: 'running' }, thoughts.slice(0, 2).join('\n'), at(-8))
const runningNow = activity('command', { status: 'running', command: mergeCommand, output: mergeOutput.split('\n').slice(0, 2).join('\n') }, '', at(-12))
const refused = activity('command', { status: 'denied', label: '已拒绝删除 3 个文件', fileNames: deletedFiles.map(([name]) => name) })
const subagents = [
  activity('subagent', { status: 'running', awaitingApproval: true, subagent: { ...refunds, status: 'running' } }),
  activity('subagent', { status: 'running', subagent: { ...names, status: 'running' } }),
]
const subagentRequest = approval({ kind: 'command', aiPurpose: '按订单号核对退款金额', command: 'python 核对退款.py 退货记录.xlsx --by 订单号', subagent: refunds, queuePosition: 1, queueTotal: 2 })
const noUsage = { usedPercent: null }

/** 从首页或别处点进来时看到的：答完了一轮，上面还有更早的。 */
export const openedConversation: ConversationScenario = { detail: { ...completed.detail, historyPagination: { hasEarlier: true, nextBeforeMessageId: 'user' } } }

/** 键是界面稿里的画面名。 */
export const conversationScenarios: Readonly<Record<string, ConversationScenario>> = {
  对话状态01_正在启动: { detail: { messages: [] }, selection: noUsage, outgoing: { text: question, attachments: orderFiles.map(({ attachmentId, name }) => ({ key: attachmentId, icon: 'sheet', name })), status: { kind: 'sending' } } },
  对话状态02_正在思考: running([thinkingNow]),
  对话状态03_思考过程展开: { ...running([thinkingNow]), open: ['正在思考'] },
  对话状态04_正在运行命令: running([...read, runningNow]),
  对话状态05_步骤展开: { ...running([...read, runningNow]), open: ['正在运行命令'] },
  对话状态06_正在回答: answering,
  对话状态07_已停止: finished([...edited, { ...cut, status: 'stopped', stopReason: 'user-stopped', hasProgress: true }]),
  对话状态08_回答完成: completed,
  对话状态09_处理过程展开: { ...completed, open: ['处理过程'], scroll: 'top', hidesLatestButton: true },
  对话状态10_命令和输出: { ...completed, open: ['处理过程', '已运行 2 条命令'], scroll: 'top', hidesLatestButton: true },
  对话状态11_文件改动展开: { ...completed, open: ['客户名单.csv'], scroll: 'bottom' },
  对话状态12_批准运行命令: waiting(read, simpleCommand),
  对话状态13_批准运行命令_查看命令: { ...waiting(read, simpleCommand), open: ['查看命令'] },
  对话状态14_批准运行命令_无说明: waiting(read, approval({ kind: 'command', command: 'node 导出客户名单.js --format csv', showCommandReasons: [{ code: 'missing-purpose' }] })),
  对话状态15_批准修改文件: waiting(merged, edition),
  对话状态16_批准修改文件_查看改动: { ...waiting(merged, edition), open: ['客户名单.csv'] },
  对话状态17_批准删除文件: waiting(merged, deletion),
  对话状态18_批准删除_未识别文件: waiting(merged, approval({ kind: 'ambiguous-delete', command: 'find . -name "*_旧*" -mtime +30 -delete', showCommandReasons: [{ code: 'ambiguous-delete' }] })),
  对话状态19_批准_子智能体: waiting([...read, ...subagents], subagentRequest),
  对话状态20_已拒绝: finished([...merged, refused, answer('已保留原文件。新的汇总表已写入 `客户汇总.xlsx`，旧文件可稍后自行处理。')]),
  对话状态21_未发送: { detail: { messages: [] }, outgoing: { text: question, attachments: orderFiles.map(({ attachmentId, name }) => ({ key: attachmentId, icon: 'sheet', name })), status: { kind: 'unsent' } } },
  对话状态22_回答失败: failed([], 'PROVIDER_RESPONSE_FAILED'),
  对话状态23_网络中断: interrupted,
  对话状态24_重启后中断: failed([...edited, cut], 'APP_RESTARTED'),
  对话状态25_余额不足: { ...failed(merged, 'INSUFFICIENT_BALANCE'), balance: { text: '0.08', low: true } },
  对话状态26_充值后继续: { ...failed(merged, 'INSUFFICIENT_BALANCE'), rechargedBalanceLabel: '$100.08', balance: { text: '100.08' } },
  对话状态27_未安装: { detail: { messages: [] }, provider: 'claude-code', selection: noUsage, outgoing: { text: question, attachments: [], status: { kind: 'blocked', code: 'TOOL_NOT_INSTALLED' } } },
  对话状态28_正在安装: { detail: { messages: [] }, provider: 'claude-code', installPercent: 42, outgoing: { text: question, attachments: [], status: { kind: 'blocked', code: 'TOOL_NOT_INSTALLED' } } },
  对话状态29_登录已失效: failed([], 'UNAUTHENTICATED'),
  对话状态30_上下文已满: { ...failed(merged, 'CONTEXT_FULL'), selection: { usedPercent: 100 } },
  对话状态31_模型不可用: failed([], 'MODEL_UNAVAILABLE'),
  对话状态32_正在读取对话: { state: 'loading' },
  对话状态33_内容读取失败: { state: 'failed' },
  对话状态34_较早内容读取失败: { ...completed, earlier: 'failed', scroll: 'top', hidesLatestButton: true },
  对话状态35_排版样式: { ...styles, scroll: 'top', hidesLatestButton: true },
  对话状态36_长代码: { ...longConversation, scroll: 'top', hidesLatestButton: true },
  对话状态37_宽表格: { ...longConversation, scroll: 'table-end' },
  对话状态38_长提问: { ...finished([answer('已按“先答复问题，再说明时间”整理 8 条回复，每条不超过 60 字。涉及补发和改期的 3 条，日期需要确认后再发送。')], plainQuestion(longQuestion)), scroll: 'top', hidesLatestButton: true },
  对话状态39_回到最新: { detail: { messages: [plainQuestion('把合并步骤写成脚本，并按月对比各客户的金额'), answer(scriptAnswer), answer(partialAnswer.slice(0, 24), { status: 'streaming' })], runState: 'running', activeTurnId: turnId }, scroll: 'top' },
  对话状态40_上下文用量: { ...completed, detail: { ...completed.detail, contextUsage: { status: 'known', usedTokens: 70_000, windowTokens: 500_000, percentage: 14, estimated: false, critical: false, excludesSubagents: true, breakdown: [] } }, open: ['上下文窗口'] },
  对话状态41_计划待确认: waiting([...started, answer(plan)], planRequest),
  对话状态42_批准删除文件_查看命令: { ...waiting(merged, deletion), open: ['查看命令'] },
  对话状态43_批准运行命令_多条命令: waiting(merged, approval({ kind: 'command', aiPurpose: '安装表格组件，并把汇总结果保存一份备份', command: 'pip install openpyxl && python 合并订单.py --out 客户汇总.xlsx && copy 客户汇总.xlsx D:\\备份\\客户汇总.xlsx', showCommandReasons: [{ code: 'chained-commands', commandCount: 3 }, { code: 'outside-project-folder' }] })),
  对话状态44_批准运行命令_管理员权限: waiting(merged, approval({ kind: 'command', aiPurpose: '安装表格转换组件', command: 'winget install --id TheDocumentFoundation.LibreOffice --scope machine', showCommandReasons: [{ code: 'requires-elevation' }] })),
  对话状态45_批准_内容不完整: incomplete,
  对话状态46_文件改动_可能不全: finished([...edited, answer(fullAnswer, { fileChanges: { ...changedFiles, complete: false } })]),
  对话状态47_中途失败: failed([...edited, cut], 'PROVIDER_UNAVAILABLE'),
  对话状态_深色1_正在回答: { ...answering, theme: 'dark' },
  对话状态_深色2_批准删除文件: { ...waiting(merged, deletion), theme: 'dark' },
  对话状态_深色3_文件改动展开: { ...completed, open: ['客户名单.csv'], scroll: 'bottom', theme: 'dark' },
  对话状态_深色4_网络中断: { ...interrupted, theme: 'dark' },
  对话状态_深色5_排版样式: { ...styles, scroll: 'top', hidesLatestButton: true, theme: 'dark' },
  对话状态_深色6_宽表格: { ...longConversation, scroll: 'table-end', theme: 'dark' },
  对话状态_深色7_批准_内容不完整: { ...incomplete, theme: 'dark' },
  ...questionScenarios,
  ...projectScenarios,
}

export const baseDetail: ChatConversationDetail = {
  conversationId,
  owner: { siteId: 'xm', userId: 1 },
  providerId: 'codex',
  billingSourceKind: 'xingmang-account',
  title: '合并订单与退货记录',
  projectLabel: '客户对账',
  projectFolder: { folderId: 'orders', displayName: '客户对账', isDefaultWorkspace: false },
  runState: 'idle',
  activeTurnId: null,
  modelId: null,
  reasoningEffort: null,
  permissionMode: 'ask',
  interactionMode: 'default',
  fastMode: false,
  contextUsage: { status: 'known', usedTokens: 70_000, windowTokens: 500_000, percentage: 14, estimated: false, critical: false, breakdown: [] },
  hasPendingRequest: false,
  nativeAppAccess: { storageDirectoryKind: 'tool-native-home', nativeDesktopVisibility: 'unverified', nativeCliResumeVisibility: 'visible', canForkToCli: true, canOpenNativeDesktopApp: true },
  createdAt: at(-72),
  updatedAt: at(0),
  messages: [],
  pendingRequest: null,
}

type FixtureProps = Pick<ConversationPageProps, 'state' | 'outgoing' | 'earlier' | 'rechargedBalanceLabel' | 'installPercent' | 'diffs' | 'now'>

export function buildConversationFixture({ state = 'ready', detail, outgoing, earlier = 'idle', rechargedBalanceLabel, installPercent }: ConversationScenario): FixtureProps {
  return {
    state: state === 'ready' ? { status: 'ready', detail: { ...baseDetail, ...detail } } : { status: state },
    outgoing,
    earlier,
    rechargedBalanceLabel,
    installPercent,
    diffs: conversationDiffs,
    now: () => now.getTime(),
  }
}
