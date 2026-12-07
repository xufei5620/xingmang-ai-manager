## 开发

- 每周 CLI 巡检：推荐版本抬到 Claude Code 2.1.337、Codex 0.174.0（`electron/cli-verified-versions.ts`），两家都是 2026-12-07 的 npm `latest`。
  11-30 那次（2.1.332、0.172.0）与 12-01 改钉的 2.1.333 核过、没合，一起并进这一次；Grok 另走 #2318。
  区间内的变更记录逐条读过，没有网关回归；本地假接口上新旧两版对照重核，逐项相同。依据见 `docs/CLI-VERIFIED-VERSIONS.md`。
- Codex 0.174.0 每个请求多带 `x-codex-exclude`、`x-codex-exclude-stream-fields` 两个请求头，请上游少回回显的工具清单、用量归属和几个流式字段；
  假接口照常回全部字段、按头省掉这几项两种回法，0.174.0 都收得下。`cli-relay-probe` 在 `solov` 上 Claude Code 2.1.337、Codex 0.174.0 都通过，两条 `verifiedSites` 填回 `['solov']`。
- `scripts/probe-cli-relay.cjs`：「中转收不收结构化输出」判定不了时写明原因。钩子 30 秒内没等到回答单独说；别的情形带上最后一行钩子日志，不再一律写「可能是 CLI 改了日志写法」（12-07 那次 2.1.337 报「没测出」，本地核过四种情形 2.1.333、2.1.337 的日志写法逐字相同）。
- 随包 Codex 型号名单的出处 tag 换成 `rust-v0.174.0`（`models.json`、`LICENSE`、`NOTICE` 与 `rust-v0.171.0` 起逐字相同，sha256 不变）。
- 两条 `userNote` 不改：从现在客户装的 2.1.330、0.171.0 算起，那两句说的改善照样在。这次不加「## 用户」。
- 巡检顺带查出：手机遥控「接对话」写进的规矩，在 GPT-6 系列型号上没有随下一句发给模型（Codex 0.171.0 起一样，`gpt-5.5` 上带着）；
  原因是随包型号名单里 GPT-6 系列带的 `model_messages.collaboration_modes.default` 顶掉了它；客户端的核对只看 Codex 答回来的设置，所以照常放行。
  这次只记进文档，#2230 已改走 `additionalContext` 修好。
- `scripts/cli-config-smoke.cjs` 收尾删临时目录时遇到 ENOTEMPTY / EBUSY 整次重删（`removeWorkRoot`，重新列一遍目录）：Codex 跑完一句就退、不等 `notify` 提醒钩子，
  钩子在临时主目录里补写的事件文件，`rmSync` 自带的 `maxRetries` 只重试最后那次删空目录、不会再列子项，所以照样失败；
  六条全通过的冒烟作业因此在 #2229、#2237 上各红过一次。
