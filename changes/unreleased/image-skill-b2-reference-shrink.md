## 开发

- 画图技能：改图的参考图上传前先缩小（「星芒画图 skill 优化需求」B2 的另一半，yoyo 12-02 回「这些都按照建议」，做法选的是
  决策卡上的「带现成的开源解码库」）。最长边超过 2048 的等比缩到 2048（输出 4K 时 4096），超过约 4MB 的不透明图转成 JPEG，
  透明底的保持 PNG，结果里说一句「参考图已缩小后上传。」；照 Exif 方向把像素摆正，色彩配置原样带过去；缩不了的照旧按上游的
  三道限制先查。读进来的原图上限从 20MB 放宽到 64MB（上传的上限仍是 20MB）。
  **随技能带了一份第三方代码**：`scripts/jpeg-js-decoder.cjs` 是 npm 包 jpeg-js 0.4.4 的解码器，原样没改，许可
  `scripts/jpeg-js-LICENSE.txt` 一起带；两份的 SHA-256 钉在 `scripts/xingmang-image-mcp.test.cjs` 里。PNG 用 Node 自带的
  zlib 加 `image-preview.mjs` 新加的流式 `readPngRows`，没有带第二个库。
  **缩小单开一个 Node 进程跑**（新文件 `scripts/reference-shrink.mjs`，`process.execPath` 加参数数组，图走标准输入输出）：
  库解大图要几百 MB 内存，放在画图工具自己的进程里用完收不回去；单开的进程 30 秒没交结果就停掉，环境变量里去掉
  `XINGMANG_IMAGE_*` 和 `NODE_OPTIONS`。库的内存预算是它的默认值 512MB：约 3700 万像素以上的照片不缩小，照旧原样上传或提示
  客户自己缩小。三个新文件已加进 `XINGMANG_AI_BUNDLED_FILES`；只缺它们时参考图不缩小，上传前的检查照旧。细节和待真机确认的点见
  `docs/NATIVE-IMAGE-MCP.md`「参考图上传前先缩小」「随技能带的第三方代码」。
