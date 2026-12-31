/**
 * 内置 Claude Code 的署名开关也适用于多 AI 分工和群聊，自定义指令只给首页对话用。
 *
 * 首页开的 Claude Code 带着空的 `--setting-sources=`，客户目录和项目里的 `.claude/`、CLAUDE.md 一概不读：那里面能写
 * 钩子和命令。星芒把「自定义指令」「提交代码时不添加 AI 署名」写进那些文件，对命令行工具管用，对首页就等于没设。
 * 所以这两样由主进程从星芒自己的设置里读出来，直接交给它。Codex 照旧读自己目录里的 AGENTS.md，不走这里。
 */
export interface ClaudeSessionPreferences {
  /** 缺省时不加提示。首页没有自定义指令时传空串，保留默认回复语言。 */
  readonly instructions?: string
  readonly hidesCommitAttribution: boolean
}

// 跟命令行那边一样默认用中文回：Codex 靠 AGENTS.md 里的「用中文回复」，Claude Code 靠 settings.json 的 language。
// 不写 language：它的话是「一律用」，客户在自定义指令里写了别的语言就会打架。
const responseLanguage = [
  '# 回复语言',
  '',
  '- 始终用简体中文回复，包括计划、进度说明和最后的总结。',
  '- 代码、命令、文件路径和报错原文保持原样，不要翻译。',
].join('\n')

export function buildClaudeSystemPromptAddition(instructions: string): string {
  const text = instructions.trim()
  if (!text) return responseLanguage
  return [
    responseLanguage, '',
    '# 用户的自定义指令', '',
    '以下是用户在设置里写的，每次对话都适用。跟上面不一样的，以这里为准。', '',
    text,
  ].join('\n')
}
