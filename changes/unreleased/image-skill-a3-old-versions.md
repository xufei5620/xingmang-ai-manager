## 开发

- 画图技能：没有清单的旧版文件夹也能升级、收掉（「星芒画图 skill 优化需求」A3）。以前认「这个文件还是我们装的原样」，
  没有清单时只认 0.1.28 那一版，别的版本都被当成客户改过：文件升不上来（说明里还写着早就删掉的分组名），留在
  `~/.codex/skills` 的旧名文件夹也收不掉，Codex 里新旧两个画图技能并排。新加 `electron/xingmang-ai-skill-history.ts`：
  09-02 的 0.1.28 到 11-27 合进 main 的每一版文件的摘要（SKILL.md 12 版、references.md 8 版、generate.mjs 9 版、
  mcp-server.mjs 12 版、image-preview.mjs 1 版），换行只差 CRLF、装在旧名文件夹里 name 一行写旧名的也算原样。
  真被客户改过的照旧不动，`syncXingmangAiSkill` 的结果新加 `staleCopies` 报出来，同步时写进运行日志
  （`xingmang-ai-skill.stale`）。另加 `updateStaleXingmangAiSkillCopies`（客户点「更新」才做：改过的文件换成这一版、
  原来的另存成 `.bak`；并排的旧名文件夹把 SKILL.md 改存成 `SKILL.md.bak`、拿掉我们写的 config.json，别的不动），
  首页的提示和按钮等界面文字确认后再接。用例拿 9 月三版的真文件（`electron/test-fixtures/xingmang-ai-skill-history/`）。
