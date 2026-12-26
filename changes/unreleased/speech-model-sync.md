## 开发

- 加一条只能手动跑的 `sync-speech-models-cos`，把语音输入要用的两个模型文件（SenseVoiceSmall 约 253 MB、Silero VAD 约 1.2 MB）从写死的
  来源原样搬进腾讯云存储桶 `xingmang/offline/speech/1/`，连同许可和署名。修订号、大小、SHA-256 写死，对不上就停；桶里已有的同名文件
  一样就跳过，不一样就停，不覆盖。沿用 `cos-sync` 环境和现有密钥，没有新的 secret。
