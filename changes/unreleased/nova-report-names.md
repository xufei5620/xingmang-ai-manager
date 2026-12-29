## 开发

- 诊断和日志导出：`electron/diagnostic-bundle/redactor.ts` 按安全要求收紧，藏完还过不了检查的那一段整段不写，不再连累整份报告做不出来。随机输入那条用例在 macOS 上偶尔变红，根因就在这里，已补上固定的一条。
