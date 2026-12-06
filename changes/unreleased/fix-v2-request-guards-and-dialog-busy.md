## 用户

- 修复切换账号、移除保存账号及卸载插件过程中按 `Esc` 误关窗口的问题，以及切换账号或快速修改设置后偶发显示旧结果的问题。

## 开发

- `src/renderer-v2/features/tools/useToolAccountActions.ts`：`switchToolAccount`、`repairToolHooks`、`repairBrokenToolConfig` 补齐 `accountEpoch.capture()` 与 `mounted.current` 守卫，防止联网自检或重写期间切换账号/退出登录后串写 `applyManualSourceMarker`、误弹旧账号提示或报错框。
- `src/renderer-v2/features/settings/SettingsPage.tsx`、`src/renderer-v2/features/health/HealthPage.tsx`：为窗口聚焦重读 `closeBehavior` 与检查页 `loadConnections` 补齐 `useLatestRequest` 请求纪元守卫（含在途计数管住 `connectionBusy`、换账号作废并清空旧连接自检结果），并为检查页连接自检与 Codex 干活检查挂上 `useBackgroundWork`。
- `src/renderer-v2/App.tsx`、`src/renderer-v2/SavedAccounts.tsx`、`src/renderer-v2/features/extensions/PluginsHub.tsx`：为「切换账号」弹窗（接入 `SavedAccounts` 的 `onBusyChange`）、「移除保存账号？」确认框及插件页卸载/移除、移除市场确认 `<Dialog>` 补传异步 `busy` 与底部关闭/取消按钮 `disabled`。
