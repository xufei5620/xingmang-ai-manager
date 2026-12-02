## 开发

- 画图技能：画图工具这一次才登记进某个工具时，首页说一句要重新打开它（「星芒画图 skill 优化需求」A4 的界面那一半，
  yoyo 12-02 回「这些都按照建议」）。客户以前不知道登记上以后要重新打开 Codex 才看得到。`syncXingmangImageMcpConfigs` 的结果
  新加 `registered`：只列这一次才写进条目的那几家，改之前先看原来有没有这一条；只是跟着换了位置的、只补了 Claude Code
  调用许可的不算。经 `syncImageMcp`（返回值可以带 `registered`，只回数组的照旧）→ `syncXingmangAiSkill` 的
  `imageMcpRegistered`（第一次和自动再试的那一次合在一起）→ `account:sync-managed-cli-keys` 结果的 `imageToolInstalled`
  （只有工具名）。首页提示区出一句「画图工具已安装至 Codex。重新打开 Codex 后，输入「画一张图」即可使用。」，右边「×」；
  记在 sessionStorage（`features/tools/image-tool-installed.ts`），后面几轮同步不会把它顶掉，点「×」或关掉星芒就没有了。
  没有新加通道，各家配置文件里写的内容一个字没变。
