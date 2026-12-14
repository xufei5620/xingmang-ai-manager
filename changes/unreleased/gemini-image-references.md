## 用户

- 创作页「图片生成」和分镜出图选用 Gemini 系列模型时也可添加参考图；点击「基于此图继续编辑」时，如当前模型不支持改图，将自动换成同一分组中支持改图的模型并给出提示。

## 开发

- Gemini 系出图模型（gemini-3.1-flash-image、gemini-3-pro-image、nano-banana 系列等）能带参考图了（yoyo 2026-12-10 截图问「Gemini系列无法上传参考图吗？」）：原来型号表把它们标成不能改图（`supportsEdits: false`），因为带参考图一律走中转的 `/v1/images/edits`，而 new-api 的 Gemini 适配器没有这个模式（rc.52 核过）。Gemini 出图本来就走 `/v1/chat/completions`，现在带参考图时照旧发这条，参考图以 `image_url` 的 data URI 跟在文字后面（`ai-chat-protocol.ts` 的 `buildGeminiImageEditRequest`，new-api 换成 Gemini 的 `inlineData`，relaykit v0.1.0~v0.3.9 核过）；`ai-image-service.ts` 的 `edit` 对 Gemini 改走 `editThroughChat`，照旧按账号 `readOwned` 读图、64 MB 总上限，每张先经 `prepareImageReference`（`ai-chat-attachments.ts`，缩到对话附图那个标准：长边 2048、2 MB 以内，原图上限放到 64 MB，作品库里 4K 的成图也能当参考图），不收蒙版。渲染层不用改：创作页和视频分镜出图框的参考图按钮按 `canEditImages` 自动可点。画布内核另有一张型号表（`canvas-v2/src/models.ts`），这次不动，画布里 Gemini 的图片编辑仍不可选。线上渠道实际照不照着参考图出图还没实测。
