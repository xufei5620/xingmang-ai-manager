## 开发

- 为 `xingmang/panels/` 补充 1a/1b 登录与未登录公用底座：扩展 `Field` 可选能力（多态反馈 `error`/`warning`/`info`/`loading` 与内联操作按钮、可选折叠反馈行 `reserveFeedbackSpace`、禁用显隐切换 `allowReveal` 与固定 8 位掩码且编辑即清理的 `savedPassword`），抽取 `ShellOverlayRoot` 并新增无侧栏且收敛键盘焦点的 `SignedOutShell` 壳体及对应样式与单测（`Field.test.tsx`、`SignedOutShell.test.tsx`），当前尚未接入主程序。
- 搬入 `xingmang/panels/assets/login/` 6 份登录插画/主题图资源（`login_day.jpg`、`login_night.jpg`、`lp_blue.webp`、`lp_coral.webp`、`lp_gold.webp`、`lp_navy.webp`），与界面稿源图字节一致；已有已登录 `AppShell` 与全部既有界面比对零回归。
