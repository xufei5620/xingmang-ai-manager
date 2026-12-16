## 开发

- quality 工作流的 Windows `renderer-v2-e2e` 一片拆成 `renderer-v2-e2e-1` / `-2` 两片（步骤上限仍 10 分钟）：
  整片在 main 254300b 上已跑 8.4 分钟（208 条），#2449 在慢机器上跑完 200 条时被 10 分钟掐掉、没有一条红。
  `e2e/v2-business.test.mjs`（202 条、约 492 秒）改从 `e2e/shard-tests.mjs` 取 `test`，按声明顺序轮流发给两片，
  `v2-local-avatar` 整个放第 2 片；新加 `test:v2:browser:e2e:1` / `:2`，整份 `test:v2:browser:e2e` 照旧给 Linux 和发版门禁整跑。
  `scripts/ci-workflow-config.test.cjs` 的分片核对改成两套通用：各片编号连续、都被派发、轮发的文件每片都跑、其余文件正好一片。
