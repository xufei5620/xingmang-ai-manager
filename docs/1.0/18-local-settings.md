# 18 · 设置页背后的几个领域

设置里除了充值、订阅、用量、订单和账号资料，都走下面这几个领域。接法照 [17](17-add-a-domain.md)，这里只写照代码看不出来的规矩。

| 领域 | 管什么 | 契约 |
| --- | --- | --- |
| `settings` | 通用、通知、网络、隐私各页的开关，自定义指令 | `settings-contract.ts` |
| `access` | API Key | `access-contract.ts` |
| `deviceData` | 占用空间、工具配置备份、运行日志 | `device-data-contract.ts` |
| `updates` | 软件更新 | `updates-contract.ts` |
| `avatars` | 头像，见 [13](13-account-adapter.md) | `avatar-contract.ts` |
| `closeWindow` | 关闭窗口时问一次 | `close-window-contract.ts` |

- 界面那一半在 `xingmang/panels/host/settings/local/`，一页一个文件。
- `settings`、`updates`、`closeWindow` 没登录也能用：登录页要按客户选的主题和字号显示，也要关得掉窗口、更新得了软件。
- **设置和经典界面存在同一处**。退回经典界面，改过的都还在。
- **系统不让改的开关**（开机启动之类）在 `settings` 的快照里单独列出，界面灰掉，不假装改成了。
- **API Key 不进界面**：列表只有掩码，复制由主进程直接写剪贴板。删除和经典界面用同一段代码（`account-key-revoke.ts`）。正被本机工具用着的不许删，会说出是哪个工具；经典界面是删完马上换一把新的，这里没有换新这一步。
- **恢复备份**和经典界面用同一段代码（`account-backup-restore.ts`），备份里是别的账号的密钥、或者说不准是谁的，界面要先提醒用量会计入别处，带上 `acceptOtherOwner` 主进程才还原。
- 开源许可读的是安装包 `resources` 里的 `THIRD-PARTY-NOTICES.txt`，位置写死在主进程，界面不带参数。没打包时没有这份文件，显示读取失败。
- 还没接的不出入口：把数据导出或从别的电脑搬来、用户协议正文、停用 API Key。

## 关闭窗口时问一次

`main.ts` 的 `requestCloseDecision` 先叫 `askUiCloseChoice()`（`electron/platform/close-choice-bridge.ts`）。回 `null` 就照旧弹系统询问框，所以窗口什么时候都关得掉：

- 界面 2 秒内没说画出来了；
- 画出来以后崩了或者重新加载；
- 用的是经典界面。

客户在询问框开着时从托盘或菜单点退出，`window-lifecycle.ts` 会叫 `dismissCloseDecision`（接的是 `dismissUiCloseChoice()`），不然退出一直等着那个框。软件正在退出时没答完的询问当成取消，不再弹系统框。`runningTaskCount` 把正在装的、正在答的都算上：在这个框里选了退出就不再问“还有任务在进行”。

没有托盘的电脑上不问界面，直接用系统询问框：界面那份固定有“保持后台运行”，在那里做不到。

## 从哪里打开

账号菜单、托盘、Mac 应用菜单都走 `HostApp` 的 `openPage`：`settings` 到左边列在最前面的那一页，别的名字对得上设置里哪一页就到哪一页。设置里没登记的页（例如充值还没接上时）左边不列。

切换账号在账号菜单里点自己的名字。要加新账号，或者那个账号的登录过期了，先去登录页，原来的账号一直在线，左上角随时能返回；这时不拿记住的密码去填，那是当前账号的。
