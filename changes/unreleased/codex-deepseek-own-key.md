## 开发

- Codex 加第四个来源「DeepSeek 开放平台」：客户自带 DeepSeek 开放平台的密钥，费用由 DeepSeek 结算、不扣当前账号余额
  （界面字 yoyo 12-01 回「DS正式文案确认」）。配置框第四张卡（四张卡两行两列）和首页来源菜单「手动填写密钥」下一项；
  新通道 `config:check-deepseek-key` 只问 `https://api.deepseek.com/models`（10 秒超时、256 KB 上限、不跟重定向、
  回来的地址要对得上，密钥只在 `Authorization` 头里），入参是密钥明文，照 I3 登记、成功不记日志；`config:save`
  加 `source: 'deepseek'`，主进程写之前再验一次。照 DeepSeek「接入 Codex」文档接自定义连接（Responses），密钥写进
  `auth.json`，来源快照多一份 `xingmang-config-deepseek.toml`、型号名单多一份 `xingmang-deepseek-models.json`
  （开机、装完、打开前的本机检查同样会收回它）；离开 DeepSeek 时拿掉本软件写的 DeepSeek 表，换到 DeepSeek 时拿掉
  切官方账号留下的同名表，免得旧对话把密钥发错地方。来源记成「手动填写」，登录、换账号、线路跟随、开机补设置这些
  自动写入都跳过它。细节见 `docs/CODEX-ACCOUNT-CONFIG.md`。
