## 用户

- 全站界面与动画更新：侧栏切换、弹窗与浮层收起、充值与余额数字变化更流畅；顶部搜索（Ctrl+K）可按「操作」「页面」筛选；公告在浮窗内直接展开阅读，关闭活动提醒后铃铛红点随之熄灭。
- 首页、个人中心、创作与检查页细节优化：首页近 7 天花费可悬停查看每日金额；充值满赠提示的差额计算已修正，价格未变动时点击「充值」直接打开支付窗口；注册验证码改为 6 格输入；创作页各子页面均可返回创作起始页；Windows 按 Alt+←、Mac 按 ⌘[ 可返回上一页。

## 开发

- 接手 Antigravity 的 #2342（原 18 个提交照带），删掉两个本地样板页 `studio-lab`、`motion-lab`（约 1.3 万行假数据，不进 dist、无引用）；客户看得见的字照 yoyo 2026-12-11「新界面全按推荐」逐条改成书面口吻，清单在项目文件「全站新界面-改字清单」。按确认词撤回的：充值档位「推荐 / 最划算」角标（`recommendedTopupTier`）、设置「交互动效手感」三档（连同 `data-motion-feel`、本机存储和两套备选弹簧参数，固定用默认那一档）、欢迎页星轨换 Codex 桌面端（照 2026-10-16 摆 Gemini）、教程「返回教程」横条（`navigateFromTutorial` 一并去掉，Alt+← 返回和教程页「返回目录」照留）、记住密码时自动勾协议（注册漏勾协议的红字改为「请阅读并勾选同意《用户协议》和《隐私政策》」）、状态栏「快速体检」、通用兜底报错改句。
- 引入零 WASM 的 `motion@15.0.2`（按需异步 `LazyMotion` 分包 `motion-features.ts`）与 `@number-flow/react@0.6.2`（SSR 安全 `<AnimatedMoney>`），0 新增 `.wasm`，遵守 `script-src 'self'` CSP 与 `THIRD-PARTY-NOTICES` MIT 许可门禁（`scripts/third-party-notices.test.cjs` 补齐防回归用例）。
- 外壳与基础控件精修（`styles/{tokens,components,shell,contrast}.css`、`ui/*`、`features/shell/*`）：在守住 D82 3:1 输入框/次要按钮对比度下补齐浅/深立体微高光与浅色主按钮键帽可见性；修复公告浮窗双圆点冲突并升级毛玻璃 + 左侧未读金条；补齐侧栏 `layoutId` 滑块与激活金条、账号卡水印防压字、底部状态栏发丝分隔线、顶部 `Ctrl+K` 命令面板关键词高亮与前缀筛选、左下后台任务胶囊、骨架屏与路由微入场、回退历史栈（`Alt+←`/`⌘[`）、macOS `trafficLightPosition: { x: 16, y: 14 }`（`electron/window-presentation.ts`，要 Mac 真机看）。
- 业务页精修（`features/{tools,account,auth,create,chat,video-studio,settings,sessions,health,extensions,tutorial,feedback}/*`）：首页 7 日图窄屏标签裁切与每日 Tooltip、Hero 与余额卡等高；个人中心下划线滑行 Tab、用量柱图 Tooltip 压盖柱顶、`nextTopupBonusIncentive` 按实付差额计算、`evaluateTopupCheckout` 报价未变直开支付窗、锁宽 `CopyActionButton`；6 格字母数字混排 `OtpCodeInput`、新手引导 4 步装机进度；创作页三层景深、子视图统一返回与作品库悬停遮罩，视频工作台有分镜后想法卡收起、空白时制作流程与示例想法；记录页按日分组与行点击拦截修复；设置页自动保存胶囊。
