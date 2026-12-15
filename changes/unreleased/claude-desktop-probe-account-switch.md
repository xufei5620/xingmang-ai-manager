## 开发

- Claude Desktop 保存第三方推理配置时逐个型号发一个字试通（`external-client-route-service.ts` 的 `configureExternalTool`，`probeClaudeDesktopModels` 一次最多同时试 3 个）：原来只在全部试完后看一眼账号变没变，客户中途换了账号，排在后面还没发的型号照样拿上一个账号的密钥一个个发出去，白白记在上一个账号名下（#2375 C2，GPT 列为待核，读代码核实属实）。现在每个型号发之前先看一眼账号，换了就不再发（抛错算没通，试完那次照旧把整次保存停下、什么都不写），开机补型号 `claude-desktop-model-topup.ts` 早就是这个做法。用例 `stops trying more Claude Desktop models with the old key once the account has changed`：7 个候选型号、第一个探测时就换账号，旧代码 7 个全发出去，现在最多发出已经同时在路上的 3 个。
