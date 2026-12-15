## 开发

- Antigravity 设置文件路上有链接（多半是同步配置的工具把 `~/.gemini` 换成了链接）时照 I8 照旧不读不写，
  报错换成「Antigravity 的设置文件夹指向了其他位置…」，safe-local-data 的原话挂在 cause 上进日志；C 盘搬家认可的联接先换成实际位置再看
  （`antigravity-config-file.ts` 的 `refusingLinks`，0.2.27 发版前复查 A6，yoyo「反重力链接提示」）。
