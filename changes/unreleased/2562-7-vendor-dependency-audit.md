## 开发

- 新增 `npm run audit:vendor`（`scripts/audit-vendor-dependencies.cjs`）与对应单测，校验 `vendor/infinite-canvas` 和 `vendor/orca` 两个独立 `pnpm-lock.yaml` 仅包含 npm 官方源与 SHA-512 完整性校验，并将两者接入 CI `audit` 门禁。
- 将 `vendor/infinite-canvas` 工具链锁定从 `pnpm@12.6.0` 升级至 `pnpm@12.18.0`，更新直接与传递依赖并完成 Zod v4 类型兼容适配；同步为 `vendor/orca` 补齐传递依赖版本锁定且保持全部 32 项补丁完整。
