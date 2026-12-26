## 开发

- M1-10、M1-11：新增 `electron/orchestration/`，由主进程派活、排队、检查、换人、停止和重启后续接；每一轮先写盘再发送，说不准的不自动再发。规矩见 `docs/1.0/18-teamwork.md`，界面接口在 `xingmang/core/teamwork-contract.ts`。已接进 1.0 界面。
- M1-23b：新增 `electron/task-rollback/`，改文件前先留副本并核对，按文件撤销，撤错了能恢复；命令改的文件照实列出、写明不能撤销。已接进 1.0 界面。
- 新界面首页可以打开「多 AI 分工」，分工页接上真数据（`xingmang/panels/host/pages/teamwork/`），历史对话和搜索里能找到以前的几组；分工接口加了 `list`、`showInFolder`，内部对话入口加了 `inspectFolder`，只看客户在首页选的文件夹、不用掉那次选择。
- 分工再写同一个文件前，是不是客户改过一律比内容，不再只看大小和修改时间：两样都碰巧没变时，以前会不问就盖掉客户的改动。
