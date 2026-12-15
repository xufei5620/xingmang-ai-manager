## 开发

- Antigravity 设置文件 `~/.gemini/config/config.json` 是空文件（或只有空白、只有 BOM）时 `parseAntigravityConfig` 当没有文件，
  照常写入；读得出但不是 JSON 对象的报「Antigravity 的设置文件格式有误…」；Windows 读旧版写在用户环境变量里的那份失败报
  「无法读取 Antigravity 以前的设置…」，跟设置文件分开（0.2.27 发版前复查 A2，yoyo「反重力设置提示」）。原来钉住「空文件报错」的用例一并改。
