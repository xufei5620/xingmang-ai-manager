## 开发

- 账号密钥那一轮判断「是不是被网络拦住」时不再算没装的工具（S2，接手 #2375）：以前没装的 Grok 因分组等原因签不下 Key，
  会让已装 Codex 的断网失败等不来联网补写；没装的那家断网失败、已装的都写好了，也会白白再补一轮。
  `account-bootstrap.ts` 的 failureSignals 跟 warnings 一样按 not-installed 过滤；原「非网络原因同行」那条用例的 Codex 改成已装（它要钉的是已装工具的非网络失败）。
