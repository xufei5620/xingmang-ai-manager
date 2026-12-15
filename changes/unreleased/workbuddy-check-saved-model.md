## 开发

- WorkBuddy 里已经有星芒的一条模型、再新增一条时，保存后的自检测的是刚加的那条，不再拿以前存的第一条顶替（#2375 O3）。
  `resolveExternalToolProbeCredential` 多一个可选的 `savedModel`，只看 WorkBuddy；那条读不到时不交密钥，自检照「配置中未读取到可用的密钥或模型」说。
  首页那一行照旧取第一条。
