## 用户

- 修复了若干问题：只装了 Codex 桌面端时，「全部工具」备份按不了、「插件」页筛到 GPT 后仍能打开「添加插件」表单；切换账号、移除已保存的账号、卸载插件过程中按 Esc 键会关闭对话框；切换账号后检查页仍显示上一个账号的连接检查结果；恢复工具配置备份时，恢复出来的配置偶尔被后台自动切换线路、补全设置改掉。

## 开发

- 接手 #2317（Antigravity 12-06 开）。
- `useToolAccountActions.ts`：首页「改用当前账号 / 切回官方账号」「立即修复」（提醒设置、配置文件坏了）三处在主进程回话前记下账号（`accountEpoch.capture()`）和是否还挂着；回来时换过账号或已卸载就不再弹提示、报错框，不写「手动填写密钥」标记，也不重读首页。
- `HealthPage.tsx`：连接自检改成只认最后一次（`createConnectionsLoader` + `useLatestRequest`），重新写入密钥后的那次不会被先前那次慢的盖掉；换账号时作废在途的、清掉上一个账号的结果；在途计数管「检测中」，两次叠着跑时不会先跑完的那次就把按钮放开。连接自检和 Codex 干活检查花账上额度，跑的时候登记 `useBackgroundWork`，缩到托盘久了主进程不会把界面关掉省内存。
- `SettingsPage.tsx`：回到窗口重读「关闭窗口时」（`createCloseBehaviorRefresher`）只认最后一次；在途时客户改了设置并很快存完，慢回来的那份不再把刚存的值盖回去。
- `App.tsx`、`SavedAccounts.tsx`、`PluginsHub.tsx`：上面四个框在做事期间传 `busy`，底部关闭、取消按钮一起 `disabled`。几个框抽成组件（`AccountSwitcherDialog`、`SavedAccountRemoveDialog`、`HubDeleteConfirmDialog`、`HubMarketRemoveDialog`）好在 `renderToStaticMarkup` 下测，字一个没改。
