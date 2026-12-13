## 开发

- 存储桶临时地址（yoyo 2026-12-13「桶那边也要有凭证」，桶上锁的准备）：下桶里的安装包前，新模块 `electron/desktop-bucket-ticket.ts` 拿当前登录的凭证向教程站上的小服务要这个文件的临时签名地址（星芒站那套包问 `docs-new.solov.cc/api/bucket-ticket`，历史站那套问 `docs-sub.solov.cc/api/bucket-ticket`，约定在项目文件「存储桶上锁/临时地址服务约定.md」）。服务回 401 / 402（没认出登录、余额为 $0）时这次不走桶；服务还没上线（404、503、连不上、超时）时照旧用公开地址、5 分钟内不再问，所以不用等服务和锁桶。`desktop-package-bucket.ts` 多了 `setDesktopBucketObjectSigner` 和 `validateSignedDesktopBucketUrl`（临时地址只认桶 origin + 原 key + 签名查询串），下载途中桶回 403 就重新要，一次最多 2 次；`.json` 清单照旧匿名读。
- 凭证只在主进程里借：`realm-account-service.ts` 新增 `withServiceAuthorization`（借的途中换了账号、退出了，结果不算数），星芒账号走 `new-api-client.ts` 同名方法（对方说凭证不对先续一次再问，不会因此退出登录），历史账号借 `bootstrap/accounts.ts` 里那份访问令牌、要续时让它自己的查询去续（`sub2api-relay-backend.ts` 没改）。没加 IPC 通道，凭证不过渲染进程、不进日志，只发上面两个写死的地址，拒绝重定向。
