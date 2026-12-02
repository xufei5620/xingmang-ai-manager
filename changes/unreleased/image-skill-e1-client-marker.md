## 开发

- 画图技能：发给图片服务的请求带上是哪个脚本、管理工具是哪一版（「星芒画图 skill 优化需求」E1）。以前 `User-Agent` 只是
  `node`，服务端分不清请求是画图工具还是命令行脚本发的。现在画图工具带 `xingmang-image-mcp/<版本>`，脚本带
  `xingmang-image-skill/<版本>`；版本号是管理工具登录同步时写进技能 `config.json` 的 `clientVersion`，只认数字版本号的
  写法，没有或不对就是 `unknown`，不带任何账号信息，按图片链接取图的那一次不带。画图工具自报的 `serverInfo.version`
  也从写死的 `1.4.0` 改成跟管理工具的版本走。
