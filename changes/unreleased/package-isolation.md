## 开发

- 两套包完全分开（yoyo 2026-12-04：「星芒站点不要再有历史站的任何信息」「历史站也不用引导星芒站」「后续两个软件分别只对应两个站点」
  「改不互指」「拆过桥」）。取代 `package-site-switch.md` 里「两套都能登两种账号、登录框默认历史账号」那半句：
  星芒站那套只认星芒账号（能注册），历史站那套只认历史账号（不能注册）。主进程 `createRealmAccountService` 多一项
  `accountSite`（`accountSiteFor(packageSite)`），另一种账号登录、切换、注册一律拒绝（「本软件不支持该账号。」）；
  开机时存的是另一种账号的不恢复、不续期、不删记录，登录态快照带 `otherPackage`，欢迎页换成「请登录 + 这一套的账号」那一屏，
  不说存的是哪种、不说去哪儿装；已存账号列表只列这一套认的。界面去掉账号来源切换、另一套的下载地址、「专用版」字样，
  线路只列这一套自己的那行（`connectionRouteSettingsFor`、设置项 `mainPackage` / `historyPackage`），
  顺带提到另一种账号的字改成中性（已存账号、视频剪辑、教程）。`package-site.ts` 只留 `resolvePackageSite` 和 `accountSiteFor`。
- 拆掉 #2272 的「过桥」：两套各升各的，星芒站那套不再在只存了历史账号时改读历史站目录。`update-feed-route.ts` 回到只管直连线路，
  bootstrap、`main.ts`、`service-status.ts` 的 `notFound` 一起去掉；`updater.ts` 里降级开关在真去查那一刻重设、`prepare` 可异步留着。
  0.2.26 及以前的历史账号客户升上来停在星芒站那套，看到「请登录星芒账号」，要自己去历史站教程页下那一套。
  不加 IPC 通道（`AccountSessionState` 多一个可选字段 `otherPackage`）。客户更新说明不写这件事（yoyo 定）。
