## 开发

- Grok（Windows）从 xAI 下不下来时客户看到的那句换成白话（0.2.27 发版前复查第 3 块 G1）：`grok-installer.ts` 抛
  `GrokDownloadFailedError`，上屏的是「无法下载 Grok 安装包，请检查网络后重试。」（错误框照现成的「无法连接下载源」配
  「重试」「检查网络」），以前上屏的「Grok 官方二进制下载或签名校验失败：x.ai：返回 HTTP 403；…」放进 `detail`，由
  `cli-install-service.ts` 记进运行日志（`grok-download.failed`）。装最新版时两个 xAI 版本地址都查不到的那种也换成这句。
  签名对不上（xAI 换签名证书才会有）同样说这句，原因只在日志里。
