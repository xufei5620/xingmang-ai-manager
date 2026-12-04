## 开发

- 星芒站那套包加「过桥」（yoyo 2026-12-03 选「两包」的第 2 步）：标准 Windows、Mac 正式包在电脑上只存了历史账号
  （一个星芒账号都没有）时，每次检查更新改读历史站目录 `updatesnew.shenfengwl.fun/xingmang-manager-api/`，
  清单和 `service-status.json` 一起换，下一次更新装上的就是历史站那套。历史站目录里清单或状态文件 404、连不上、
  安装包下不成，这一次退回星芒站目录（线路照旧），下一次检查再试；账号库读不出或 3 秒没答也照旧读星芒站目录。
  存了星芒账号、一个账号没存、历史站那套、Linux、自定义更新地址的包都不变（`update-feed-route.ts` 的
  `createUpdateFeedRouter`，单测钉住）。降级开关改在每次真去查之前按撤回名单重设（`updater.ts` 的 `checkWatched`），
  宿主换地址、没查通退回再查都在它之前，过桥那个目录比本机旧时不会被装回去；`feedRoute.prepare` 可以是异步的。
  `readServiceStatus` 多一个 `notFound` 回调，只在 404 时调。不加 IPC 通道，界面不变。
