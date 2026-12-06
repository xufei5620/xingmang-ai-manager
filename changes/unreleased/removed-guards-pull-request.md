## 开发

- 门禁删行提醒（`removed-guards`）从 12-03 起每个 PR 都 `startup_failure`、一次没跑成：GitHub 2026-12-02 起在公开仓库默认拦掉
  `pull_request_target`，它正用这个触发。改成 `pull_request` 触发，检出时写死 PR 的 `base.sha`，名单和脚本仍是 main 上那一份；
  工作流文件本身改由 PR 里那一份决定，改了它的行由脚本的「self」一节报出来。`scripts/ci-workflow-config.test.cjs` 加一条：
  任何工作流都不许再用 `pull_request_target` 触发。
