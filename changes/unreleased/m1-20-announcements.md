## 开发

- 1.0 的公告、充值活动提醒、工具更新提醒、装完运行环境提示重启电脑，都由主进程判断和记录，界面缩到托盘关掉以后照样提醒。同一条公告只提醒一次；第一次用 1.0 时，眼前已有的公告和活动只记下、不再弹；同时有几条新的，看完关掉一条再弹下一条。新增 `announcements`、`deviceNotices` 两个领域（M1-20）。
- 公告时间线和充值活动的规则搬到 `electron/announcement-timeline.ts`、`electron/announcement-promos.ts`，经典界面和主进程共用一份，行为不变。
- 主进程新代码不许再用带 `recursive` 的 `fs.rmSync`：在 Windows 上它会顺着联接把别处的文件夹删空。备份、Mac 上的临时副本、加速和拒绝启动时的临时目录已改用 `electron/remove-tree.ts`；剩下两处文件记在 `electron/recursive-rmsync.test.ts`，只许减少。
- 隔离窗口补一处安全设置：`electron/isolated-window.ts`，画布窗口已用上。
- 各领域的公用环境补上 `hostedChats`、`unattendedModel`（对应功能合进来之前是 null）、`windowsExecution`、完整的 `remoteFeatures`；换账号时先等各领域停下，再停对话服务。
