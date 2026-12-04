// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 排在别的安装后面、还没轮到的那张卡上写的那句（installation-queue.ts 的 InstallationQueueWaitNotice）。
 * 主进程发安装进度时用它，首页 Antigravity 那两张卡按阶段配字时也用它。字是 yoyo 2026-12-04 回「排队字改」批的。
 */
export const installationQueueWaitingMessage = '排队中，前一项安装完成后自动开始'
