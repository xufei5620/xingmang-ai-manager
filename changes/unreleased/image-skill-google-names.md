## 用户

- 在 AI 工具中画图时，可点名使用 Nano Banana 3 和 Nano Banana 2.1；按谷歌官方名称点名 Nano Banana 3、Nano Banana 2.1 或 Nano Banana Pro 时也能正常出图。

## 开发

- 画图技能认谷歌的正式型号名（yoyo 2026-12-10 报「Google 除了最新的 nano-banana 模型无法调用」；同日站上在图片模型分组上架 `nano-banana-3`、`nano-banana-2.1`）：原来点名 `gemini-nano-banana-3` / `-2.1` 发请求前就报「不认识图片模型」，点名 `gemini-3-pro-image` 发出去这个名字图片模型分组里没有。现在两个脚本的 `IMAGE_GROUP_MODEL_NAMES` / `imageGroupModelName` 在认型号之前就把这三个名字换成 `nano-banana-3`、`nano-banana-2.1`、`nano-banana-pro`，照旧只用图片模型分组那把 Key（yoyo 定：技能不用 Gemini 分组的密钥）；型号提示、工具说明、`SKILL.md`、`references.md` 补上两款。认型号的正则没动（另一个 PR 改）。脚本等一张图最长 300 秒，4K 要 30 到 96 秒，够用。
