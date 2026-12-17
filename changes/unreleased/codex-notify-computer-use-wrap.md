## 开发

- Codex 两张卡不再反复报「「完成通知」设置指向旧位置」：Codex 桌面端的电脑控制（computer-use 插件，Windows 26.1120 起见到）
  每次启动都把 config.toml 的 notify 包成 `[codex-computer-use.exe, "turn-ended", "--previous-notify", "<原 notify 的 JSON>"]`，
  星芒把包过的整条当成自己的，拿 Codex 的程序和 `turn-ended` 当 node 和脚本，判成旧位置；开机自动修、「立即修复」又把 Codex 那层拆掉，
  Codex 下次启动再包回去，两边一直来回改，每次还多一份备份。`cli-hooks.ts` 现在认出这层：判断、改路径、收回都只动 JSON 里星芒那条，
  外面那层归 Codex（yoyo 12-17 无影真机，0.2.26 同样）。
