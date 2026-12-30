## 开发

- `canvas-service.test.ts` 在 Windows CI 上要 11 分钟，拆成四份（原来那份加 `.history-backup`、`.damaged-record`、`.boards`），155 条一条不少、名字不变；`scripts/vitest-shards.mjs` 按最近三轮重量用时表，八片折算 8.2 到 11.7 分钟，单片 15 分钟上限不动。
