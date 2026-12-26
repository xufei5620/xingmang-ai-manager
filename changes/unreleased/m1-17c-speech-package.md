## 开发

- 语音输入（M1-17c）的依赖和打包。依赖 `transcribe-cpp` 0.6.0、`koffi` 3.3.6 写死版本放 devDependencies，
  锁文件里五个平台的本机包都在。1.0 的包（`XINGMANG_UI=1.0`）在 `afterPack` 最前面由
  `scripts/stage-speech-engine.cjs` 把这台平台要的四个包放进 `resources/node_modules`，不进 `app.asar`、
  不带显卡那份 `ggml-vulkan`；经典界面的包一个都不带。一台机器打两种架构时，没装的那种按锁文件从 npm
  官方源取，SHA-512 对上才用。Windows 另带三个微软 VC++ 运行库，来自打包机的系统目录，签名、版本、64 位逐个核。
- Mac 的包能申请麦克风了：`NSMicrophoneUsageDescription` 换成我们写的中文说明，四个 entitlements 各加
  `com.apple.security.device.audio-input` 一项，别的权限没动。没有功能去用之前系统不会弹窗。
- 出包核对加严：识别库的四个包、版本、架构、多没多东西，Windows、Mac 都核；Mac 另核每个 `.dylib`、`.node`
  都用签应用的那张证书签了，麦克风说明必须是我们写的那句。
- 第三方许可清单登记识别库、koffi、语音模型 SenseVoiceSmall 和 Silero VAD、微软运行库；原文和来源记在
  `bundled-catalog/speech-engine/`，带了识别库的包缺了模型的出处、作者、原名或许可原文就不出包。
- 新检查 `e2e/packaged-speech-engine-smoke.mjs`：把打好的包拷一份，在里面真起一次识别进程、只初始化不加载
  模型。`test-build.yml` 的 Windows、Mac 和 `quality.yml` 的 Windows 1.0 包都跑。
