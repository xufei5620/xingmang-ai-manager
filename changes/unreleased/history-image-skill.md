## 开发

- 历史账号也能用画图技能 images（yoyo 2026-12-13「查历史出图」后选「先核历史出图」）：以前登录同步时 `account-keys.ts` 对历史账号只清技能密钥、不同步，可开机照样装技能、照样关掉 Codex 自带的 imagegen，客户在 AI 工具里叫它画图，读到的是「请先打开管理工具并登录当前账号」，他明明登着。现在 `syncXingmangAiSkill` 对历史账号走自己那一套：分组按 `selectHistoryImageSkillGroup` 认（先认名单上的 `GPT-image2`，即画布给历史账号默认的出图分组；名单外只认唯一一个接 OpenAI 上游、名字一看就是出图的），只签这一把、不签 Codex 那把（分组开没开出图客户端看不见，用专门出图、画布也用的那个最稳，扣费也只落在一处），地址只写历史站自己的线路，不是历史站线路就不签不写。服务端 2026-12-13 只读核过：线上 Sub2API 0.2.28，`GPT-image2` 开着出图，`gpt-image-2` 生成、改图都通，回的是 `b64_json`，一张约 20 秒。
- 没有出图分组、或出图分组里没有脚本认得的 OpenAI 图片模型时，各份 `config.json` 换成不带 Key 的 `unsupported: true`，上一个账号的明文一并清掉；首页不提示，只进日志。两个画图脚本见到它说「当前账号暂不支持在 AI 工具中生成图片，如需开通请联系客服。」，Sub2API 回的「Image generation is not enabled for this group」「Images API is not supported for this platform」也换成这一句，不换 Key、不换型号。
- 画图工具 `mcp-server.mjs` 的地址白名单补上历史站线路2 `https://api-direct.solov.cc`（以前历史账号走线路2 时画图工具会报「服务地址无效」）。
- 登录、换账号时清技能密钥的规矩不变：换到历史账号照旧先清，同步再写回它自己的。
