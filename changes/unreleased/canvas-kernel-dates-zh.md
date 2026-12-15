## 开发

- 画布内核同步到 kernel-v0.1.21（xingmang-canvas #66）：`ProjectCenter.tsx`、`MediaPreview.tsx`、`AssetTray.tsx`（两处）、`RunResultCollectionDialog.tsx` 的 `toLocaleString()` 带上 `'zh-CN', { hour12: false }`，跟运行历史 `RunInspector.runDateTime` 一个格式；中文系统上看不出变化，英文系统原来显示美式日期和上午下午。带上用例 `canvas-v2/src/components/ProjectCenter.date.test.ts`（英文环境的旧代码上红）。创作界面走查第 9 条。
- 给客户看的那句并进 `canvas-create-ui-review.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
