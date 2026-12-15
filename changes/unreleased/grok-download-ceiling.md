## 开发

- Grok（Windows）从 xAI 下载每个地址加整份下载时限（0.2.27 发版前复查第 3 块 G2）：`grok-installer.ts` 的
  `downloadArtifact` 接上 `createDownloadDeadline`，跟 Node.js、Git、Python 同一套，3 分钟没进展才停、30 分钟兜底，
  到点算这个地址失败、照旧换下一个。以前只有单次请求的「20 秒没响应、45 秒没数据」和续传次数，网很慢但一直有数据时会一直下。
  客户点的取消照旧原样抛出、不试下一个地址。存储桶那一路有自己的「太慢」判断，不在这次范围里。
