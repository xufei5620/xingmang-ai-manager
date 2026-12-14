## 用户

- 创作页与分镜视频的模型菜单不再显示分组，每个模型前显示厂商图标，谷歌的出图模型按官方名称显示为 Nano Banana 系列（如 Nano Banana 2、Nano Banana Pro）；创作页、画布和 AI 工具画图均可使用谷歌新推出的 Nano Banana 3 与 Nano Banana 2.1。

## 开发

- 模型菜单一行改成「厂商图标 + 模型名」，去掉「xx分组」小字（yoyo 2026-12-10 截图要求）：创作页输入框、分镜视频的「编写分镜」「生成视频」和镜头出图框四个菜单共用 `features/chat/model-menu.tsx` 的 `chatModelMenuSections`。`ChoiceOption` 加 `icon`、`title`，按字母跳转改按名字比（图标里的 `<title>` 不再挡在名字前面）。`BrandIcon` 加 `unknown="blank"`：认不出的厂商在菜单里留空白、不画问号；补了即梦的标（照 @lobehub/icons 5.18.0 抄 Mono 版，同一份 MIT 许可）。按钮悬停和「重新生成」确认框不再写分组。
- 谷歌出图型号显示 Nano Banana 系列名（`features/chat/model-names.ts`，对照照 Gemini API 文档 2026-12-10 的型号表）：gemini-nano-banana-3 / nano-banana-3 → Nano Banana 3，gemini-nano-banana-2.1 → Nano Banana 2.1，gemini-3.1-flash-lite-image → Nano Banana 2 Lite，gemini-3.1-flash-image / nano-banana-2 → Nano Banana 2，gemini-3-pro-image / nano-banana-pro → Nano Banana Pro，gemini-2.5-flash-image / nano-banana → Nano Banana；官方型号带 -preview 同样认，别的变体照原名。换了名字的那几行悬停看得到型号原名；Nano Banana 那几行按谷歌型号表的先后排（新的在前），不跟着站上分组的先后走。
- 同名的几个型号菜单只列一行，先留图片分组里有的、其次 nano-banana-* 名字、再次正式型号、最后 -preview（yoyo 2026-12-10：两个分组都有时选 Nano Banana Pro 要发 nano-banana-pro + 图片模型分组）。出图、出视频挑计费分组时图片分组排在对话正在用的分组前面，正在用别的分组的对话（含记着只在别的分组有的同名型号的）在模型表读完时换到图片分组那个：`pickChatGroup`、`settleChatModel`、出图设置那一份（`applySharedImageSettings`）、分镜视频的 `settleVideoStudioModels` 和 `videoStudioImageModelChoice` 都走这一条。聊天不变。
- `gemini-nano-banana-3`、`gemini-nano-banana-2.1` 认成 Gemini 出图型号（以前名字里没有 -image 被当成聊天模型）：`ai-chat-protocol.ts`、`xingmang-ai-skill.ts` 和技能的两个画图脚本那一条正则一起加了可选的 `gemini-` 前缀，测试钉住四处一致。画布内核里那份另开处理。
