## 开发

- Windows CI 的 vitest 从五片切成六片（`test:vitest:1~6` 改用 `--shard=i/6`，`quality.yml` 矩阵新增 `vitest-6`，单片上限仍维持 15 分钟，不少跑任何文件）。
  2026-12-24 全套 vitest 已到 1,406 个文件、中位约 44 个机器分钟（慢运行可达 51 分钟），平时已有分片跑到 11~12.5 分钟，#2637 的 `vitest-4`（运行 51586683457）在慢 runner 上跑完 124 个文件、零用例失败时撞 15 分钟超时（未重跑，记入 `docs/CI-RERUN-LEDGER.md`）。
- `scripts/vitest-shards.mjs` 按 2026-12-24 最近十二次全绿 `main` / 进 `main` PR 运行的逐文件中位数重量耗时表，收入 4.5 秒以上的 87 个文件（含 `canvas-v2/src/editor/output-image-app.test.ts` 等画布套件与新合并的 `electron/recovery-inbox.test.ts`）；
  按新表发六片，每片计划 7.3 分钟，同样十二次运行折算下来每片 5.3~9.5 分钟。
