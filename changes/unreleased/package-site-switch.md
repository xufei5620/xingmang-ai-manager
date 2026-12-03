## 开发

- 打包加「哪个站的包」开关 `XINGMANG_PACKAGE_SITE`（只认 `xm` / `api`，不写是 `xm`；yoyo 2026-12-03 选「两包」的第 1 步）。
  历史站那套（`api`）在包里的 package.json 写 `xingmangPackageSite: 'api'`，更新地址改成
  `updatesnew.shenfengwl.fun/xingmang-manager-api/`（状态文件跟着从那个目录读，Windows 线路2 的镜像不接这个目录，只走线路1）；
  打开后登录框默认历史账号、没登录时的客服是历史站的、「打开下载页」和 Claude 桌面端「下载离线安装包」去 docs-sub。
  两套的应用身份、名字、安装文件名、Mac 签名都一样，两套都能登两种账号。不加开关打出来的包跟以前一个字节都不差
  （`macos-build-config.test.cjs` 钉住）。显式给的 `XINGMANG_UPDATE_URL` 是另一个站的标准目录时拒绝出包；
  Linux 暂不出历史站那套。主进程经 `platform:get-capabilities` 叠一项 `packageSite` 告诉界面（不加新通道）。
  发版工作流出两套包、上传历史站目录、COS 与教程站另开线程做。
