## 开发

- 接手 #2266（Antigravity 12-03 开），只留三件：
  - `bundled-skills/xingmang-ai/scripts/generate.mjs`：入口核对改成 `isSameGenerateEntry`，两边都用 `realpathSync.native` 换成实际位置再比，Windows 上不分大小写。以前拿 `import.meta.url` 直接比 `pathToFileURL(argv[1])`：用户目录被「C 盘搬家」换成联接后，Node 给的模块地址是实际位置、argv[1] 是 AI 照说明敲的旧路径，对不上就什么都不做、退出码 0，AI 以为出完了却没有图。新用例经联接真起一次脚本，旧代码上红。
  - `reference-shrink.mjs`：带 Adobe APP14 段、色彩变换码为 0（三个分量存的是 RGB 不是 YCbCr）的 JPEG，显式传 `colorTransform: false`。`jpeg-js 0.4.4` 判断时把 0 当成「没写」，照 YCbCr 换算，缩出来的参考图整张偏色；随包的 `jpeg-js-decoder.cjs` 原样不动。
  - `scripts/third-party-notices.cjs`：补登随技能分发的 `jpeg-js 0.4.4`（BSD-3-Clause），许可全文读仓库里的 `jpeg-js-LICENSE.txt`。
- 原 PR 里缩图进程等 stdout 排空、缩图进程入口也改大小写比较两处没收：缩图进程不调 `process.exit`，Node 会等写完再退；它的 argv[1] 是父进程按自己的实际位置拼的，本来就对得上。
- 给客户看的那句并进 `clear-image-skill-secrets-on-account-change.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
