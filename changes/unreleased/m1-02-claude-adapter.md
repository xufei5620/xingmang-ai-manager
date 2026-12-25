## 开发

- 新增并完成 Claude Code (`claude`) 原生对话适配器及隔离收口（`electron/native-chat/claude/` 与 `vendor/codexhost`）：注入 `CLAUDE_CODE_MAX_RETRIES=0` 与 `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1` 禁止隐式重发及非流式回退重发、全模式强制 `--setting-sources=` 与 `--strict-mcp-config` 屏蔽项目目录设置、`loopback-timeout.ts` 双阶段建连/分片空闲超时移除 2 分钟总时长封顶、接入主进程安全附件解析与显式拒绝不受支持技能、`AskUserQuestion` 迁入 `question-requested` / `respondQuestion` 契约且绝不代填推荐项、按 `resolvedModel` 真实型号去重并剔除 `default`、统一 `options.ts` 中文思考强度（`低/中/高/极高/最高`）、每轮强验计划模式与空档位且强杀未退出严禁虚报已停止，并新增真机离线验收脚本 `scripts/native-chat-real-check/claude-real-check.mjs`。
