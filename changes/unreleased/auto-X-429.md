## 开发

- X-429：删除 API Key 前按画图技能现在的配置文件核对，不再依赖本机记录（没存上、读坏了、没配过命令行工具都照样拦得住）；配置读不出时提示暂未删除。列表的「画图技能」标记在本机没有记录时也按配置认。真实读取的用例在 `electron/bootstrap/ui-domains/access-drawing-skill.test.ts`。
