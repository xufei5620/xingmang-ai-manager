## 开发

- Windows CI 的 vitest 从七片切成八片（`test:vitest:1~8`，`--shard=i/8`），`scripts/vitest-shards.mjs` 按 2026-12-29 最近三轮重量用时表：第七片连着两轮 14.7、14.9 分钟，第三轮零失败时撞上 15 分钟上限，原因是 `canvas-service.test.ts` 从 93 秒长到 260 秒、表里没跟上。按新表每片约 9 分钟，三轮折算 7.8 到 10.9 分钟，单片上限不动，不少跑任何文件（#2758）。
