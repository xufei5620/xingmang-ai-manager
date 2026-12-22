# xingmang/panels（星芒自研面板区）

本目录用于放置星芒 1.0 自研商业界面组件（如登录页、站内余额与账单核对页、历史只读预览面板、余额使用确认卡等）。

约束（见 `docs/1.0/02-directory-and-gates.md`）：
- 只能通过 `@xingmang/core/*` 引用纯协议类型，严禁引入 Node / Electron；
- 严禁直接跨树导入 `vendor/` 内部源码或绕过 IPC 接触密钥/凭据；
- M0-12a 为目录与边界占位，具体商业面板将在 M1/M2 按里程碑接入。
