## 开发

- 视频页收起的「想法」原来在 effect 里补 `inert`：还在生成的那条视频切到别的视频再切回来时，这一块是重新挂上的，
  `collapsed` 没变、effect 不再跑，新挂上的那块没有 `inert`，用键盘的人能 Tab 进看不见的输入框，读屏也会读到它。
  改成直接写 JSX 属性 `inert={collapsed}`（`VideoStudioPage.tsx`）。不改任何界面文字。发版前复查第 4 块 C4-06。
