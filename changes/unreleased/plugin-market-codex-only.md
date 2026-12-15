## 开发

- 插件页「添加插件市场」只加给 Codex CLI（`api.addMarketplace` 走 `marketplaces:add`）：筛到 Claude、Grok 时这一项灰着，
  跟 #2387 筛到某一家时的「添加插件」同一个做法；表单标题「添加插件市场」→「给 Codex CLI 添加插件市场」；加好后筛选换到 GPT
  （`PluginsHub.tsx` 的 `reloadAfterMarket`）。以前筛到 Claude 时也能点，提示「已添加，列表已更新」，列表却没变化。
  发版前复查第 4 块 C4-14，yoyo 12-14 回「第四块字全按推荐」。
