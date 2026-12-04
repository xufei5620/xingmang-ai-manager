## 用户

- Antigravity 的模型菜单改为与官方一致，不再出现重复的项，默认模型改为 Gemini 4 Neon。

## 开发

- Antigravity 型号菜单只留官方菜单里的型号（yoyo 2026-12-04 截图：接当前账号后菜单 23 行，三行同名「Gemini 3.1 Pro」，
  还夹着 `gemini-3.1-pro-max`、`gemini-4-neon-max` 这类原样显示的名字）。原因是 `AGY_LLM_GATEWAY_MODELS` 写的是 Gemini 分组
  `/v1/models` 的全部型号，中转把各档思考强度拆成 `-high`、`-max` 等名字，Antigravity 认得的显示官方名、认不得的原样显示。
  现在 `buildAntigravityModelMenu` 只留 `antigravityOfficialModels`（照 antigravity.google/docs/models 企业版菜单：4 Neon、
  4 Carbon、4 Hydrogen、4 Argon、3.8 Flash、3.7 Flash、3.6 Flash、3.1 Pro）里分组列出的那几个，照官方先后排；一个都不在时
  照旧整份放进去，菜单不会是空的。思考强度由 Antigravity 自己的小箭头选。
- 默认型号由 `gemini-3.8-flash` 改为 `gemini-4-neon`（yoyo 12-04 回「反重力默认Neon」，与官方默认一致）。
  客户下次在星芒里点「打开」时重写设置；线路跟随（`planAntigravityFollow` 挪线路）按旧菜单重建时同样收窄。
