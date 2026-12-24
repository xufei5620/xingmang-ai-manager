## 开发

- Windows CI 的 vitest 从五片切成六片（`test:vitest:1~6` 改用 `--shard=i/6`，`quality.yml` 矩阵新增 `vitest-6`，单片上限仍维持 15 分钟，不少跑任何文件）。
  2026-12-24 全套 vitest 已到 1,406 个文件、中位约 44 个机器分钟（慢运行可达 51 分钟），平时已有分片跑到 11~12.5 分钟，#2637 的 `vitest-4`（运行 51586683457）在慢 runner 上跑完 124 个文件、零用例失败时撞 15 分钟超时（未重跑，记入 `docs/CI-RERUN-LEDGER.md`）。
- `scripts/vitest-shards.mjs` 按 2026-12-24 最近十二次全绿 `main` / 进 `main` PR 运行的逐文件中位数重量耗时表，收入 4.5 秒以上的 87 个文件（含 `canvas-v2/src/editor/output-image-app.test.ts` 等画布套件与新合并的 `electron/recovery-inbox.test.ts`）；
  按新表发六片，每片计划 7.3 分钟，同样十二次运行折算下来每片 5.3~9.5 分钟。
- Windows CI 的 `renderer-v2-browser` 从三片拆成四片（`test:v2:browser:fixture:1~4` 改用 `XINGMANG_TEST_SHARD=i/4` 并按 2026-12-24 运行 `51596547967` 实测耗时重分文件，`quality.yml` 矩阵新增 `renderer-v2-browser-4`，单片上限维持 18 分钟，不少跑任何用例）；同时将 #2648 的 `renderer-v2-browser-2` 18 分钟超时（运行 `51616510214`）作为两周内关联根因处置记入 `docs/CI-RERUN-LEDGER.md`。
- `package.json` 的 `typecheck` 为 `tsconfig.electron.test.json` 检查补充 `node --max-old-space-size=4096`，写法与 `v1-orca` 保持一致（保留 `main` 的 4 个 tsconfig 范围）。
