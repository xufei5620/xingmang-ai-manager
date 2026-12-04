## 用户

- Antigravity 的模型菜单改为与官方一致并新增编排器，不再出现重复的项，默认模型改为 Gemini 4 Neon；此前的对话如继续使用时报错，新建一个对话即可。

## 开发

- Antigravity 型号菜单照官方菜单写（yoyo 2026-12-04 截图：接当前账号后菜单 23 行，三行同名「Gemini 3.1 Pro」，
  还夹着 `gemini-3.1-pro-max`、`gemini-4-neon-max` 这类原样显示的名字）。原因是 `AGY_LLM_GATEWAY_MODELS` 写的是 Gemini 分组
  `/v1/models` 的全部型号，中转把各档思考强度拆成 `-high`、`-max` 等名字，Antigravity 认得的显示官方名、认不得的原样显示。
  现在 `buildAntigravityModelMenu` 只留 `antigravityOfficialModels`（4 Neon、4 Carbon、4 Hydrogen，照 yoyo Ultra 账号的官方菜单，
  yoyo 回「反重力四行」）里分组列出的那几个，照官方先后排；Neon 和 Hydrogen 都列出来时在后面补 `gemini-pro-orchestrator`
  （编排器）。一个官方型号都不在时照旧整份放进去，菜单不会是空的。菜单跟着分组走：后台拿掉哪个型号，菜单就少哪一行。
- 默认型号由 `gemini-3.8-flash` 改为 `gemini-4-neon`（yoyo 12-04 回「反重力默认Neon」，与官方默认一致）。
  客户下次在星芒里点「打开」时重写设置；线路跟随（`planAntigravityFollow` 挪线路）按旧菜单重建时同样收窄。
- 2026-12-04 GitHub 临时机器对本机假接口实测（桌面端 2.38.0、agy 1.5.24，没碰中转）：三个型号显示为「Gemini 4 Neon (High)」
  「Gemini 4 Carbon (Medium)」「Gemini 4 Hydrogen (Medium)」；写了 `gemini-pro-orchestrator` 才多出「Orchestrator · Gemini 4 Neon High」
  那一行，选它发话请求都发给 `gemini-4-neon`（执行器那一步没触发到）；写 `orchestrator` 只会原样发出去。
- 已知：同一个对话中途换模型，谷歌不认前一个模型的思考签名，回 400「Corrupted thought signature」（后台 12-04 查到，
  官方账号也一样），新开对话即可。更新后菜单没有 3.8 Flash，老对话接着用会碰到。根治要在中转那边换模型时处理旧签名。
