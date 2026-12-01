## 开发

- 画图技能的脚本在 Codex 里走得通（「星芒画图 skill 优化需求」B1）：`SKILL.md` 写明 Codex 里跑脚本的固定写法
  （`exec_command` 带 `sandbox_permissions: "require_escalated"`、`justification`、`prefix_rule`，第一次就申请、只为这一个脚本申请）
  和命令超时设到 300 秒以上。登录同步时在每个写好配置的技能文件夹里现写启动入口（`xingmang-ai-skill.ts` 的 `writeSkillLauncher`，
  同步选项 `resolveScriptNode`）：macOS、Linux 是 `scripts/run`，先用终端里的 `node`、没有就用同步时找到的那一份（电脑上装的，或 Codex 桌面端自带的），
  参数用 `exec … "$@"` 原样交给脚本；Windows 不写 `run.cmd`（批处理会把描述里的引号和 `&` 当命令再解析一遍），只写一行 Node 完整路径的
  `scripts\node-path.txt`，说明让 AI 在找不到 `node` 时用它代替。两个文件算我们自己的，收旧文件夹时一起删。
