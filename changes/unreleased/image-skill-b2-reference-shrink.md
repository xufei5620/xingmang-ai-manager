## 开发

- 画图技能：改图的参考图上传前先缩小（「星芒画图 skill 优化需求」B2）。画图工具和技能脚本共用新加的
  `scripts/reference-images.mjs`：最长边超过 2048 的等比缩到 2048（输出 4K 时 4096），超过约 4MB 的不透明图转成
  JPEG，透明底的保持 PNG，结果里说一句「参考图已缩小后上传。」；缩不了的（WebP 等）上传前按上游的三道限制查
  （单张 20MB、单张 6000 万像素、合计 45MB），过不了不发请求、写明超了哪一道多少；请求头发出去 60 秒请求体还没发完就
  中断，回「参考图上传太慢，已中断」。不带任何依赖：新加自己写的 JPEG 解码 `scripts/jpeg-decode.mjs`（基线和渐进），
  PNG 用 `image-preview.mjs` 新加的流式 `readPngRows`；照 Exif 方向把像素摆正，色彩配置原样带过去。读进来的原图上限
  从 20MB 放宽到 64MB（上传的上限仍是 20MB）。两个新文件已加进 `XINGMANG_AI_BUNDLED_FILES`，读不到时照旧原样上传。
  细节和待真机确认的点见 `docs/NATIVE-IMAGE-MCP.md`。
