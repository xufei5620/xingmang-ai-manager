## 开发

- Codex 用当前账号走中转的 DeepSeek 时带上 DeepSeek 自己给的型号资料：以前在「换用别家模型」选
  `deepseek-flash` / `deepseek-v4-pro`，Codex 名单里没有这个型号，报 `Model metadata ... not found`、
  退回通用资料、不发 `apply_patch` 改文件工具，默认型号不在名单里我们也就不写 `xingmang-models.json`。
  现在随包带 `bundled-catalog/deepseek-codex-models/models.json`（原样拷自 DeepSeek「接入 Codex」文档，
  sha256 钉住，`bundledDeepSeekCodexModelCatalogSource`），由 `appendCodexModelCatalog` 接在官方名单后面
  一起按账号挑；旧名字 `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 借 `deepseek-flash` 那份。
  读不成只是这次运行不带 DeepSeek。Codex 0.171.0、0.172.0 连本机假接口实测：两个型号都进名单、不再报找不到资料、
  请求里带 `apply_patch`。要 xm 站在 Codex 密钥的分组里上架这两个型号才看得见（服务端，不归本仓）。
