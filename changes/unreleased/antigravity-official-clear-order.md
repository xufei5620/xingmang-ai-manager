## 开发

- Antigravity「切回官方账号」先撤设置文件里星芒写的那份，再撤 0.2.25/0.2.26 留在 Windows 用户环境变量、Mac gateway.sh 里的旧值；
  旧值撤不掉照样报错，但设置文件已经不再指向中转（0.2.27 发版前复查 A1）。撤不干净时把客户原来选的账号来源记回去，
  卡片不再显示「官方账号」（#2375 O2）。`electron/antigravity-service.ts` 的 `clearManagedSettings`、`switchSource`。
