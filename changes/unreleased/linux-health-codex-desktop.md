## 开发

- Linux 首发盘点 C：Linux 上打不开 Codex 桌面端，首页本来就没有它那张卡，检查页「可选」里却列着「Codex 桌面端 · 未安装 · 去处理」，
  点了跳首页什么也找不到。`diagnostics-tool-checks.ts` 的 `buildToolChecks` 改成按 `platformCapabilitiesFor(platform, arch).codexDesktop.launch`
  出这一项（和 renderer-v2 `presentTools` 决定首页有没有这张卡看的是同一个开关），打不开时不出、也不去探；Windows、Mac 不变，不改字。
- 跟着改 `diagnostic-group.ts` 的 `missingItemCodes`：报告里没有 `CODEX_DESKTOP` 时当桌面端没装，没装 Codex CLI 的 Linux 客户，
  「Codex CLI 连接设置」那行「尚无连接设置」照旧归「可选」，不跑进「需要处理」、不多数进状态栏。
