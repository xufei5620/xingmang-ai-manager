## 用户

- 画布项目中心「最近打开」、素材库、大图预览和运行结果汇总里的时间统一显示为「2026/12/9 20:08:20」这样的中文格式，不再随系统语言变成「12/9/2026, 8:08:20 PM」。

## 开发

- 画布内核同步到 kernel-v0.1.21（xingmang-canvas #66）：`ProjectCenter.tsx`、`MediaPreview.tsx`、`AssetTray.tsx`（两处）、`RunResultCollectionDialog.tsx` 的 `toLocaleString()` 带上 `'zh-CN', { hour12: false }`，跟运行历史 `RunInspector.runDateTime` 一个格式；中文系统上看不出变化，英文系统原来显示美式日期和上午下午。带上用例 `canvas-v2/src/components/ProjectCenter.date.test.ts`（英文环境的旧代码上红）。创作界面走查第 9 条。
