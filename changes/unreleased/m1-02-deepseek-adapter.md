## 开发

- 合并提问契约改动并按架构审核重做 DeepSeek 原生对话适配器（PR `#2681`）：移除旧版基于 ACP 的独立实现，改用 `vendor/codexhost` 的独立 `CodexHostWorker` 作为唯一驱动后端，使 DeepSeek 在独立工作区隔离模式下运行。
- 强化权限与隔离边界：主对话强制显式权限档位（未传返回 `PERMISSION_MODE_REQUIRED`），完整对齐 `ask`（对应 `read-only`，写/删/命令执行前单次审批并透传真实工具名与参数）、`accept-edits`（对应 `workspace-write`）与 `full-access`（对应 `danger-full-access`），同时覆盖预设以兼容官方 `dsh` 会话恢复并持续隔离项目规则/技能与遥测插件。
- 落实多模态、轮次门禁与零重试传输：主进程与 worker 双重校验每会话专属受限附件目录（`readBoundedFile` 有界单链接读取与大小检查，单附件上限 10 MB 对齐 16 MB 回环网关上限，非 Windows 预解析真实临时根目录避免 `/var` 符号链接误杀），支持图片与文件附件上传、`reasoning` 推理增量转发、真实正数用量透传（绝不用 `0` 填充）、提问选项按位置还原原始值、`max` 档思考强度与重置回默认，以及禁用自主目标/定时唤醒、将后台命令投递设为静默并启用单轮次回环门禁（`403 TURN_NOT_ACTIVE`）；支持进程异常退出自动驱逐清理与无感续接、非阻塞交互泵、`stop`/`close`/`forceTerminate` 真实终止校验；本地 `127.0.0.1` 回环网关采用 180 秒连接 + 180 秒分片空闲双阶段超时控制并校验 `POST` 请求体模型匹配，在配置与插件两层关闭出错重试并更新边界文档 `docs/1.0/m1-02-permission-boundaries.md`。
