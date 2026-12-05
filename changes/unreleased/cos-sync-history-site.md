## 开发

- 历史站那套星芒也进 COS（yoyo 2026-12-04 定两站完全隔离，教程站 docs-sub 只能下载历史站那套）：publish-release 加
  `cos-sync-api` 作业，和 `cos-sync` 同时跑、各自单独重跑，把 `release-artifacts-api` 传进 `xingmang/api/releases/<版本>/`、
  写 `xingmang/api/latest.json`（并发组 `cos-manager-publish-api`，挂 `cos-sync` 环境，不多批准）。
  `sync-manager-release-cos.cjs` 加 `--site xm|api`（缺省 xm，星芒站那份一点不变）：历史站那份不收 Linux，两份清单互不收
  对方目录里的文件；`cos-sync-utils.cjs` 的可覆盖指针加上这一份。手动导入只认 GitHub 发布页，所以只补星芒站那份。
  教程站那边读这一份的改动在教程仓库另一个 PR 里。
