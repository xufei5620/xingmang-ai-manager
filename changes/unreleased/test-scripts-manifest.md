## 开发

- 将 `package.json` 的 `test:scripts` 与 `posttest:scripts` 拆分为每行一个测试文件的清单（`scripts/test-scripts.list` 与 `scripts/posttest-scripts.list`），由 `scripts/run-script-tests.cjs` 读取并串行/透传参数执行，消除多 PR 并行新增脚本测试时的单行合并冲突，并更新相关配置门禁单测。
