# M1-17c 交接：语音听写、电脑操控（给 Claude-win）

2026-12-26 21:35（北京时间），Nova 线程 15 写。从这里起由 Claude-win 接着写，Nova 不再改这两块。

## 做到哪
- 画面 13 张写完（`b6109da70`），界面线程已通过还原度，代码还没有人审过。文件在 `xingmang/panels/pages/desktop-control/`，预览在 `preview/pages/` 的 `composer-extras.ts`、`desktop-conversation.tsx`、`desktop-operation.tsx`。
- 主进程一行没写。入口没有开放。

## 下一步
1. 合上最新的 `v1-orca`。最下面的 `2f22dd2fe`（垫着的公用部件）和 `4a5cea553`（预览小改）去掉，`v1-orca` 里已经有了（#2694）；`812e5d011` 是对话页第一份，看 #2698 合了没有。
2. “请求允许”那张卡片照界面线程 19:24 定的改：放到输入框的位置，用对话页的 `PromptCard`，标题「操作“进销存”」，一行“AI 说明：录入 40 笔出库单”，另一行“操作时会占用鼠标和键盘”，按钮只有「拒绝」「允许一次」。去掉「始终允许」，以后都允许的在设置的“电脑操控”里添加。
3. 语音听写写进 `electron/speech/`，先用假的识别器测；接线照 `docs/1.0/17-add-a-domain.md`。
4. 电脑操控这一版不开放入口，设计先审再写。

下面是设计草稿，还没有人审过。

---

# 语音听写、电脑操控：主进程设计草稿

2026-12-26 19:05（北京时间），线程 15。还没送审，主进程代码一行没写。标“推断”的没验证过。

## 先说结论
- 两块都**不用**改 docs/1.0/03 里那两项 Electron 打包开关。语音是实测过的，电脑操控是推断。
- 语音听写可以先做。电脑操控的 Windows 助手要从头写，12-27 晚上赶不上，入口保持不开放。

## 一、语音听写
### 识别库
- `transcribe-cpp@0.6.0`（MIT），依赖 `koffi`（^3.0.2，现在是 3.5.1，MIT）。要加依赖，得主线程定。
- 各平台的包：Windows x64 压缩后 18.2 MB（其中 ggml-vulkan.dll 解开占 43 MB，删掉以后 xz 约 1.9 MB）；Mac arm64 2.9 MB、x64 1.9 MB；Linux 解开约 67 MB。
- Windows 那份要随包带 msvcp140.dll、vcruntime140.dll、vcruntime140_1.dll。
- 实测（Linux 容器，Electron 45.7.0）：关掉 RunAsNode、NodeOptions、CliInspect，打开 OnlyLoadAppFromAsar，识别库放 resources/node_modules，用 utilityProcess.fork 能加载并初始化，后端是 CPU；删掉 vulkan 库也行。没在 Windows、Mac 上试，也没用真模型转写过一句（容器连不上放模型的网站）。

### 模型
| 文件 | 字节数 | SHA-256 |
|---|---|---|
| SenseVoiceSmall-Q8_0.gguf（handy-computer/SenseVoiceSmall-gguf，修订 4a08b8e9…） | 252684608 | 6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29 |
| silero-vad-v6.2-F32.gguf | 1241056 | 0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6 |

- 许可是 FunASR Model License v1.1。转述的说法是可以商用、要署名，**原文还没核实**：https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE
- 从星芒现有的存储桶下载，照 `electron/desktop-package-bucket.ts` 的办法：地址写死、拒绝跳转、核大小和校验值、断点续传。不从放模型的外国网站下。**要有人把这两个文件传到桶里**，这一步等 Alex 或主线程定。
- 现在桶里的安装包要登录并有余额才给下，模型要不要照同一条，待定。

### 录音
- 单独一个看不见的录音窗口：sandbox、自己的分区、只放行麦克风、只在听写期间存在；主界面拿不到麦克风。声音直接送识别进程，不落盘、不出本机。
- Mac 要加麦克风用途说明 NSMicrophoneUsageDescription 和 com.apple.security.device.audio-input；koffi 可能还要 allow-unsigned-executable-memory（未验证，这一项算放宽，要先问）。
- 这个模型不是流式的，边说边出字靠停顿切段、反复识别。上游有写法：stt-live-decode.ts、stt-vad-pause-segmenter.ts。
- 接口已经有了：`xingmang/core/chat-contract.ts` 里的 ChatVoiceInputSnapshot 和五个方法。

## 二、电脑操控
- 上游的 Windows 助手只有一个被我们禁用的 PowerShell 脚本，要新写原生程序，带独立的签名清单、按需下载。星芒的 Windows 包没有代码签名，这种程序容易被杀毒软件误报。
- Mac 上游有约 9 千行 Swift（vendor/orca/native/computer-use-macos），要改标识、随包重签。Linux 不做。
- 能看：只有客户点了允许的那个软件的窗口。能点：同一个窗口里的控件。
- 永远不许碰：支付、网银、密码类软件，系统安全设置，星芒自己。这张名单优先于“始终允许”。
- “始终允许”按程序的路径加签名（Mac 是 Bundle ID 加签名）记，不按名字。
- 提交、付款、删除前由主进程看控件名字拦下来问；只给坐标、认不出控件时也先问。
- 停：Esc 由主进程注册全局快捷键，直接结束助手进程；客户自己动了鼠标就暂停，助手靠系统的“注入标记”分清是谁动的；助手跟主进程断开就自己退出。

## 接下来
1. 语音：先定依赖、模型放哪、许可原文；同时把服务写在新文件夹 `electron/speech/`，用假识别器测，不接线。
2. 接线照线程 10 的“怎么接一个新领域”。
3. 电脑操控：设计送主线程和线程 24、25 审过再写。

## 主线程看过（2026-12-26 19:10）
- 写法同意：单独的录音窗口、不落盘、不出本机、识别放独立进程。
- 许可原文我查了（FunASR Model License v1.1，2.1、2.2、4.2、5 条）：可以用、改、分发，**必须写明来源和作者、保留模型名字**，违反就自动失效。没有单独一条写商用，也没有禁止。放进软件的“开源许可”里，设置的语音那一行也写上模型名字。
- 依赖 transcribe-cpp 和 koffi 可以加，单独一个小 PR，只在识别进程里加载，主进程不加载。
- 模型放存储桶、Mac 要不要多一项授权，主线程去问 Alex。没定以前用假识别器写，入口不显示。
- 电脑操控这一版不做。
