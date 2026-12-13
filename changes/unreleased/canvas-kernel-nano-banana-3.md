## 用户

- 画布认得 Nano Banana 3 和 Nano Banana 2.1：出图模型里能选到，不再混进文字模型的下拉。

## 开发

- 画布内核同步到 kernel-v0.1.22（xingmang-canvas #67）：`runtime/image-model-family.ts` 的 Gemini 出图规则在 `nano-banana` 前面放开可选的 `gemini-` 前缀，`gemini-nano-banana-3`、`gemini-nano-banana-2.1` 和不带前缀的 `nano-banana-3`、`nano-banana-2.1` 都按 Gemini 出图型号列；跟 `electron/ai-chat-protocol.ts`、画图技能的 `GEMINI_IMAGE_MODEL_PATTERN` 同一条。只出 1K 的规则不动。带上 `canvas-v2/src/models.image-families.test.ts` 的新名字表和 Gemini 分组下拉用例。
