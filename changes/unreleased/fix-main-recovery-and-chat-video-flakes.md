## 开发

- 消除 Windows 路径可信校验在 `sameWindowsPathIdentity`、`resolveRelocatedPath` 与 `assertNoReparseComponents` 中的 `O(D²)` 重复祖先扫描开销（完整保留 I8 每级重解析点/挂载点/8.3 短名校验，单次找回全流程系统调用降至线性量级），并隔离 `withRecoveryHome` 全局策略作用域防止单条测试超时后覆盖后续用例，解决 `electron/recovery-account.test.ts` `2571-9` 用例在慢 runner 上逼近 25 秒超时及连带失败问题（实测 `probeVolumes` 为 0 次）。
- 修复 `src/renderer-v2/features/chat/browser-check.mjs` 在 `completeVideo`、`holdVideoUnsent`、`finishVideoResume` 与 `failVideo` 后未等 `settleVideo` 异步存盘落定即读取 `lastSavedMessage` 的竞态，并在 `docs/CI-RERUN-LEDGER.md` 登记 `#2676`（`51797734260`）与 `#2675`（`51797341323`）两条偶发红记录。
