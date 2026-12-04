## 开发

- 发版工作流按站出两套包（yoyo 2026-12-03 选「两包」，接 #2271）：publish-release 的 Windows 出包改成 `xm` / `api`
  两个并排作业，Mac 在同一个作业里先后出两套，每套出完用新加的 `scripts/verify-package-site.cjs` 核一遍更新地址和包里写的站；
  历史站那套传到 `xingmang-manager-api/`，清单、备份、分批放量、状态文件各是各的，上传顺序照旧（两个站都传完安装包、
  都复核、都写好放量、都备份以后才换两个站的清单）。两次批准不变；GitHub Release、Sentry source map 只跟星芒站那套（COS 两套都传，见 `cos-sync-api`），
  出处证明两套都签。Linux 只出星芒站那套。
- `publish-guard.cjs` 加 `--site` / `--other-site`：每个站对照自己的线上清单和撤回名单，两套要同一个版本、不共用安装包；
  `release-tag-plan.cjs` 占 tag 前也读历史站的清单和撤回名单。`verify-update-feed.cjs` 认 `--site=xm|api`。
- service-status 加「改哪套包」、rollback-release 加「退哪套包」（默认两套一起，每个站叠在各自线上那份上）；
  rollout-health、update-feed-stats 按站各跑一个作业，每天打卡两套包分不出来，只在星芒站那份里数并写明是合在一起的。
  第一次两站一起发之前要确认的三件事（R2 凭据能写新前缀、新目录回真 404、缓存规则）写在 `docs/RELEASING.md`「两个站，两套包」。
- 历史站目录里还没有状态文件时，发版、service-status、rollback-release 都先照星芒站线上那份整份抄一份再改
  （`release-rollout.cjs --seed`）：历史站那套的维护提示、远程开关、分组对照、型号表全按这一份。
