## 开发

- `harness-install.ts` 换源只看 `error.message`，而命令失败时那里只有退出码，原因在 stderr，所以从来没换过。改用 `npm-command-failure.ts` 新加的 `isNpmSourceFailure()`：解析不了地址、连不上、断开、超时、404、429、5xx 才换；校验对不上、清单变了、客户取消、磁盘满、没有权限、被安全检查拦下都不换。
- 下载那一步也用 `createNpmDownloadStallWatch()`，3 分钟一点没变就算这个源超时，不用等满 30 分钟。
- 共用的 `npm-failure-reasons.ts` 多认几种：npm 自己等到头写的 `FETCH_ERROR … network timeout at`、`EIDLETIMEOUT` 这类，以及 429 和全部 5xx；`EINTEGRITY` 排到网络前面。装命令行工具的失败提示跟着变准，换不换源不变。
- 失败时说清哪个源、什么原因（`npmFailureSentence()`），npm 的原话挂在 `cause` 上进运行日志。
- 换源以后，前面下好的组件直接用缓存、npm 不再报，下载进度改为两次合着数，不再停在半路。
- 1.0 才能装 DeepSeek，正式版没有这个毛病，不写进给客户的说明：下载源连不上、中途断开或长时间没有响应时没有真的换另一个。
