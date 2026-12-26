## 用户

- 智能体页可以给 Claude Code、Codex 和 Grok 填写自己的 API Key，保存后不能再查看，只能更换。

## 开发

- 1.0 智能体页新增 `agents.saveOwnKey` 单独通道：明文只进主进程，返回内容、事件和日志里都没有；核对和写入走现有的 `models:list`、`config:save`，已登记进 `AGENTS.md` I3。
