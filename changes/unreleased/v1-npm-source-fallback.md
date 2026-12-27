## 用户

- 安装 DeepSeek 时，下载组件的途中连不上、断开或长时间没有响应，会自动换另一个下载源接着下载，百分比也接着走。

## 开发

- `harness-install.ts` 换源只看 `error.message`，而命令失败时那里只有退出码，原因在 stderr，所以从来没换过。改用 `npm-command-failure.ts` 新加的 `isNpmSourceFailure()`：解析不了地址、连不上、断开、超时、404、429、5xx 才换；校验对不上、清单变了、客户取消、磁盘满、没有权限、被安全检查拦下都不换。
- 要清单和下载两步都用 `createNpmDownloadStallWatch()`，3 分钟一点没变就算这个源超时，不用等满 10 分钟、30 分钟。清单只向官方源要，连不上不换源，换了就没有东西核对镜像给的包。
- 共用的 `npm-failure-reasons.ts` 多认几种：npm 自己等到头写的 `FETCH_ERROR … network timeout at`、`EIDLETIMEOUT` 这类，`ENETUNREACH`、`EHOSTUNREACH`、`EPIPE`、`Premature close`，以及 429 和全部 5xx；`EINTEGRITY` 排到网络前面。装命令行工具的失败提示跟着变准，换不换源不变。
- 失败时说清哪个源、什么原因（`npmFailureSentence()`），npm 的原话挂在 `cause` 上进运行日志；在「AI 智能体」装的也记了（`agents.task.stopped`），以前只有工具名。
- 换源以后，前面下好的组件直接用缓存、npm 不再报，下载进度改为两次合着数，不再停在半路。
