## 开发

- 合并提问契约改动并按架构审核重做 DeepSeek 原生对话适配器（PR `#2681`）：移除旧版基于 ACP 的独立实现，改用 `vendor/codexhost` 的独立 `CodexHostWorker` 作为唯一驱动后端，使 DeepSeek 在独立工作区隔离模式下运行。
- 强化权限与隔离边界：主对话强制显式权限档位（未传返回 `PERMISSION_MODE_REQUIRED`），完整对齐 `ask`（对应 `read-only`，写/删/命令执行前单次审批并透传真实工具名与参数）、`accept-edits`（对应 `workspace-write`）与 `full-access`（对应 `danger-full-access`），同时覆盖预设以兼容官方 `dsh` 会话恢复并持续隔离项目规则/技能与遥测插件。
- 落实多模态与零重试传输：主进程与 worker 双重校验每会话专属受限附件目录（逐段非符号链接/硬链接与大小检查），支持图片与文件附件上传、`reasoning` 推理增量转发、真实正数用量透传（绝不用 `0` 填充）与交互提问桥接（`intent: approval` 转单次审批、普通提问跳过不代填默认值）；本地 `127.0.0.1` 回环网关升级为 60 秒连接 + 180 秒分片空闲双阶段超时控制并校验 `POST` 请求体模型匹配，在配置与插件两层关闭出错重试并更新边界文档 `docs/1.0/m1-02-permission-boundaries.md`。
