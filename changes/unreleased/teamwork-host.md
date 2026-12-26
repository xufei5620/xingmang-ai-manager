## 开发

- M1-10、M1-11：新增 `electron/orchestration/`，由主进程派活、排队、检查、换人、停止和重启后续接；每一轮先写盘再发送，说不准的不自动再发。规矩见 `docs/1.0/18-teamwork.md`，界面接口在 `xingmang/core/teamwork-contract.ts`。还没接线。
- M1-23b：新增 `electron/task-rollback/`，改文件前先留副本并核对，按文件撤销，撤错了能恢复；命令改的文件照实列出、写明不能撤销。还没接线。
