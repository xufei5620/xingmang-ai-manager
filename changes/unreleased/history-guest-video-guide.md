## 开发

- 历史站那套没登录时引导第 1 步不再给「生成图片和视频」（0.2.27 外部审查核实第 1 条）：`App.tsx` 的
  `createAvailable` 和 `pageVisible('video')` 原来用 `signedInSiteId(session)`，访客是 null，就当成能用；
  客户选了去登录，登上历史账号又说不支持。改用 `account-context.ts` 新加的 `featureSiteId(session, packageSite)`：
  登着或正在恢复的按账号，访客按这套包认的那种账号（`packageAccountCopy(platform.packageSite).accountSite`）。
  星芒站那套行为不变。不改字、不加 IPC 通道。历史站那套 0.2.27 首发，不进客户更新说明。
