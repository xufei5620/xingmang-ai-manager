## 开发

- 清掉写死的 GPT Image 1、1.5（站上 2026-12-10 连同「图片模型-官方API直连」分组一起下架，星芒账号、历史账号两边都下了，yoyo 定「全清」）：
  `ai-chat-protocol.ts` 删掉 `gpt-image-1` 的固定三种尺寸和两个型号的预设、1.5 及其快照「不可用且不列」那条规则；
  画布声明（`canvas-contract.ts` 和 `canvas-preload.ts` 那份副本）的清晰度表不再点名 `gpt-image-1`；蒙版名单只剩 GPT Image 2 和它的快照；
  画图技能两个脚本不再在本地拒 `gpt-image-1*`，`SKILL.md`、`references.md` 删掉「已经下线」那句。
  账号里要是又列出这两个名字，照别的 gpt-image 型号处理，站上调不通时技能照旧按默认那串换。
- 画布内核同步到 kernel-v0.1.23（xingmang-canvas #68）：内核那边同样删了 GPT Image 1 预设、固定尺寸、1.5 不列和蒙版名单里的两个旧名。
- Grok 分组新上的 Grok 图片型号按名字认（`grok-imagine-image*`），本来就会出现在出图菜单里，没改。
- 测试：原来专测这两个型号的用例改成测 GPT Image 2、即梦、Grok 或隐藏的快照名；只把 `gpt-image-1` 当随便一个型号名用的夹具没换。
