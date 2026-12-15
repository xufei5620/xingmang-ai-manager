## 用户

- 本机存不下聊天记录或分镜时（磁盘已满、被安全软件拦截等），不再照样提交付费的视频请求：对话页和分镜页说明本次请求未提交，并提供「仅重试保存」，保存成功后再由您确认生成。

## 开发

- B16（接手 #2375（GPT），yoyo 12-15 回「视频存不上不交」）：对话页 `submitVideo` 以前 `saveNow` 吞掉保存失败照交，现在
  `saveNow` 回 `boolean`，没存下就照「已停止」收起这一条、不交，横条换成 `chatVideoUnsavedMessage` 配「仅重试保存」
  （`retrySave` 只存一遍，成功报 `chatSavedOnlyNotice`）；之后自动保存再失败也保持这一句。历史记录整份读不出来（本来就不存盘）时照旧。
- 分镜页：`VideoStudioSource` 加 `save()`（`useVideoStudioLibrary` 记每条最新存下的版本号），`submitShot` 等这一笔存下了才
  `generateAiVideo`；没存下就把这一镜和排着队的放回去、报 `videoStudioUnsavedMessage`；存的这一小会儿点了「停止生成」也不交。
  「无法保存此分镜」那条提示加「仅重试保存」（`retrySave`，成功报 `videoStudioSavedOnlyNotice`）。
- GPT 同处的「撤回到发送前、把字放回输入框」（`restoreBeforeDispatch`）、编辑框里的保存提示、创作页列表的重试按钮不收。
