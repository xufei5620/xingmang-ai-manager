## 用户

- 修复了在 Mac 上未通过星芒打开 Claude Desktop，或打开时它已在运行，对话可能提示无法下载 Claude Code 的问题。

## 开发

- Mac 上替 Claude Desktop 放 Claude Code 程序包（`claude-desktop-mac-code-seed.ts`）不再只在从星芒点「打开」前做：新增 `seed()`，
  开机（`seedClaudeDesktopWorkspace` 先放它再放工作区）、装好或更新好、点「打开」以后、首页检测到 Claude Desktop 时都在后台补放，
  Claude 开着也放（只往全新的 `<编号>/` 里放，它没装完的那份不动，报 `install-in-progress`）；后台失败了同一版 30 分钟内不再试
  （`recently-failed`），点「打开」那次不受限。Claude 已经开着时点「打开」不再等正在后台下的那一次。12-06 在 GitHub 机器上拆
  Claude 18.35363.2 核过：放的位置和认法没变，它每次开对话、点「Try again」都先认盘上这份，盘上一份都没有才去官网下。
