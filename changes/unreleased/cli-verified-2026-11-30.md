## 开发

- 每周 CLI 巡检（2026-11-30）：推荐版本抬到 Claude Code 2.1.333、Codex 0.172.0（`electron/cli-verified-versions.ts`），
  两家都是当前 npm `latest`；Grok 的 npm `latest` 与 xAI stable 仍是 1.0.92，不动。Claude Code 原先钉 2.1.332，合并前上游出了 2.1.333，
  12-01 同一次改钉 2.1.333。区间内的变更记录逐条读过，没有网关回归；本地假接口上新旧两版对照重核，逐项相同。依据见 `docs/CLI-VERIFIED-VERSIONS.md`。
- 随包 Codex 型号名单的出处 tag 换成 `rust-v0.172.0`（`models.json` 与 `rust-v0.171.0` 逐字相同，sha256 不变）。
- `cli-relay-probe` 在 `solov` 上 Claude Code 2.1.332、Codex 0.172.0 都通过；改钉后 12-01 再跑一次，Claude Code 2.1.333、Codex 0.172.0 都通过，两条 `verifiedSites` 填回 `['solov']`。
- 这次不加「## 用户」：0.2.25 的客户说明已定满 60 句，客户在工具版本旁看到的说明照旧来自各条的 `userNote`。
- 巡检顺带查出：手机遥控「接对话」写进的规矩，在 GPT-6 系列型号上没有随下一句发给模型（Codex 0.171.0、0.172.0 一样，`gpt-5.5` 上带着）；
  原因是随包型号名单里 GPT-6 系列带的 `model_messages.collaboration_modes.default` 顶掉了它；客户端的核对只看 Codex 答回来的设置，所以照常放行。
  这次只记进文档，#2230 已改走 `additionalContext` 修好。
- `scripts/cli-config-smoke.cjs` 收尾删临时目录时遇到 ENOTEMPTY / EBUSY 退避重试：Codex 跑完一句就退、不等 `notify` 提醒钩子，
  钩子还在临时主目录里写事件文件时一次删不干净，六条全通过的冒烟作业因此变红过一次（#2229）。
