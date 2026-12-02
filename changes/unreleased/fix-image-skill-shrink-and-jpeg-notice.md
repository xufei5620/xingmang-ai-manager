## 用户

- 修复改图参考图自动缩小在遇到 Adobe RGB JPEG 时颜色偏移的问题，以及 Windows 盘符大小写或用户目录搬家场景下画图脚本可能直接空退的问题。

## 开发

- `bundled-skills/xingmang-ai/scripts/reference-shrink.mjs`：
  - 扫描 Adobe APP14 `transformCode === 0` 标记，对 3 分量 RGB JPEG 显式传入 `colorTransform: false` 绕开 `jpeg-js 0.4.4` 将其误按 YCbCr 解码的缺陷（不修改原版 `jpeg-js-decoder.cjs`）。
  - 子进程输出改为异步等待 `stdout` 背压 `drain` 排空，避免多 MB 缩图结果在管道满时截断。
  - 入口路径校验改为 `realpathSync.native` 并在 Windows 上忽略大小写。
- `bundled-skills/xingmang-ai/scripts/generate.mjs`：入口路径校验改用 `realpathSync.native` 并在 Windows 上忽略大小写，兼容目录联接与小写盘符。
- `scripts/third-party-notices.cjs`：补登随包分发的 `jpeg-js 0.4.4`（BSD-3-Clause）第三方许可声明。
