## 用户

- 修复视频剪辑页快速连点「停止生成」时，已提交并扣费的视频片段可能被误判为生成失败、无法自动接回成品的问题。

## 开发

- `useVideoStudio.ts`：`stopGenerating` 复用 `canceled` Map 中已有的取消 Promise，避免取消在途或 `cancelAiVideo` 先于 `generateAiVideo` 报错返回期间重入调用 `bridge.cancelAiVideo` 将 `'billed'` 覆盖为 `'finished'`；增加 `stopping` 态并在组件卸载时通过 `owner.capture()` 保护状态回写。
- `VideoStudioPage.tsx`：取消在途期间为「停止生成」按钮绑定 `disabled={studio.stopping}`，取消完成后立即恢复可点，不影响对已扣费恢复中片段再次点击查看提示的行为。
- `page-fixture.tsx` / `browser-check.mjs`：补充取消在途连点与 `cancelAiVideo`/`generateAiVideo` 回复乱序窗口的真实浏览器回归用例。
