## 用户

- 全站视觉与交互动效升级：侧栏切换、弹窗与浮层退场、充值与余额数字滚动、顶部命令面板（Ctrl+K）及通知浮窗更流畅细腻，设置页支持切换「苹果克制 / 灵动弹簧 / 干脆利落」三档交互手感并即时保存。
- 首页、个人中心与创作体验优化：首页 7 日花费柱图在窄窗下完整显示并支持每日悬停查看详情；个人中心改用简洁下划线标签页并修复充值满赠提示差额计算；注册验证码升级为 6 格混排输入框；欢迎页轨道更新为 Codex 桌面端；创作页所有子视图补齐返回入口并精简插件页布局。

## 开发

- 引入零 WASM 的 `motion@15.0.2`（按需异步 `LazyMotion` 分包 `motion-features.ts`）与 `@number-flow/react@0.6.2`（SSR 安全 `<AnimatedMoney>`），0 新增 `.wasm`，100% 遵守 `script-src 'self'` CSP 与 `THIRD-PARTY-NOTICES` MIT 许可门禁（`scripts/third-party-notices.test.cjs` 补齐防回归用例）。
- 外壳与基础控件精修（`styles/{tokens,components,shell,contrast}.css`、`ui/*`、`features/shell/*`）：在守住 D82 3:1 输入框/次要按钮对比度下补齐浅/深立体微高光与浅色主按钮 `Ctrl 1` 键帽可见性；修复公告浮窗双圆点冲突并升级毛玻璃 + 左侧未读金条；补齐侧栏 `layoutId` 滑块与激活金条、账号卡水印防压字、底部状态栏发丝分隔线、顶部 `Ctrl+K` 命令面板关键词高亮与前缀筛选、Arc 风格左下后台任务胶囊、Shimmer 骨架屏与 140ms 路由微入场、原生回退历史栈（`Alt+←`/`⌘[`）及教程返回条、macOS `trafficLightPosition: { x: 16, y: 14 }`（`electron/window-presentation.ts`）。
- 业务与转化链路精修（`features/{tools,account,auth,create,chat,video-studio,settings,sessions,health,extensions,tutorial,feedback}/*`）：修复首页 7 日图窄屏 `周二` 标签裁切并增加全天交互 Tooltip、Hero 与余额卡等高空态平衡及工具卡视觉降噪；个人中心升级下划线滑行 Tab、修复用量柱图 Tooltip 压盖柱顶与 `nextTopupBonusIncentive` 本金差额算法、锁宽 `CopyActionButton`、6 格字母数字混排 `OtpCodeInput`、4 步装机进度条与欢迎页 4 轨道替换已下线 Gemini 为 Codex 桌面端（同步 `e2e/electron-ci-smoke.mjs`）；创作页补齐三层景深、柔和胶囊示例芯片、16px 聚焦悬浮输入舱、子视图统一返回与作品库 `data-hover-label` 悬停遮罩；记录页支持按日分组与修复 SVG 行点击拦截；设置页新增自动保存胶囊与 3 档动效手感持久化；另在本地开发入口新增零打包侵入的 `studio-lab.html`（无限画布 × 三态多轨原型）与 `motion-lab.html`（动效样板间）。
