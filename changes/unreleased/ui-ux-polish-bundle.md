## 用户

- 优化整体界面视觉与高对比度主题同步：高对比度模式与系统颜色变化可同步到主界面及无限画布，弹窗关闭增加防误触保护，无障碍焦点高亮与加载图标细节更统一。
- 优化首页、引导与登录体验：统一推荐工具、拆分已安装与可安装工具列表、完善卸载中状态反馈与多账号提示；新手引导分步引导更明确；注册页提前提示人机验证并支持官网直达；统一配置弹窗与「检测并保存」交互。
- 优化对话创作、作品库与视频工作台：对话与创作左侧栏支持收起与展开，图片与视频生成模型列表展示单价提示；变清晰后支持一键直达作品库，作品库图片详情新增「复制图片」；视频工作台镜头首帧按钮精简、支持窗口内视频预览，并补全重新生成确认信息。
- 优化账号充值、用量、检查与设置支持页：充值档位规整为 8 档并标记常用推荐与满赠差额提示，自定义金额标注币种并支持差额一键跳转充值；价格表新增搜索与分组筛选；「检查」支持带着结果一键预填反馈；合并重复预览按钮、精简设置占位项、折叠较早备份，并补全窄屏自适应布局。

## 开发

- **UI-01 / UI-03（外壳与主题体系）**：`electron/platform/appearance-change-bridge.ts`、`electron/window-presentation.ts`、`electron/main.ts` 及画布预加载桥接实现系统/用户高对比度与主题变更实时广播；重构 `src/renderer-v2/styles/tokens.css` 与 `contrast.css` 使桌面端高对比度覆盖稳定生效；`ToastProvider` 改用 Top Layer `popover="manual"`；`Dialog` 增加按压源校验防止框内拖选误关，`Dialog` 支持顶部 `notice` 槽位。
- **UX-01 / UX-02（首页、引导、登录、配置弹窗）**：`Home.tsx`、`StartGuide.tsx`、`AuthFlow.tsx`、`ConfigDialog.tsx`、`ExternalClientDialog.tsx`、`OtherModelsDialog.tsx`、`SourceMenu.tsx`、`command-search.ts` 等；规范已安装与可安装列表区块、补充 `uninstalling` 状态与卸载中态、Antigravity 命令搜索与账号切换引导、登录注册 Turnstile 前置说明，并将「保存并检测」统一为「检测并保存」。
- **UI-04 / UX-03 / UX-04（对话创作、作品库、视频台）**：`ChatPage.tsx`、`CreatePage.tsx`、`CreateLibrary.tsx`、`image-upscale.tsx`、`ShotImageDialog.tsx`、`VideoStudioPage.tsx`、`prices.ts`、`chat.css`、`video-studio.css`；新增左侧栏折叠、`formatModelPriceHint` 价格透出、变清晰 Toast 直达作品库、作品库复制图片、视频台弹窗 `<video>` 预览及镜头首帧控件收拢（另注：`UI-02` / `UX-06` 属 `canvas-v2/src/` SHA-256 锁定内核，留待 `xingmang-canvas` 上游仓库同步处理）。
- **UI-05 / UI-06 / UX-05 / UX-07（账号、检查反馈、设置、遥控、窄屏）**：`AccountRecharge.tsx`、`recharge.ts`、`AccountUsage.tsx`、`SessionsPage.tsx`、`HealthPage.tsx`、`FeedbackPage.tsx`、`feedback-draft-intent.ts`、`SettingsPage.tsx`、`registry/business.ts`、`BackupCard.tsx`、`PluginsHub.tsx`、`CodexRemotePage.tsx`、`WeixinRemoteSection.tsx`、`business.css`、`extensions.css`、`tutorial.css`。
