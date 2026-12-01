## 开发

- 插件页不再把 Claude Code 自带的插件列成客户装的。Claude Code 2.1.332 起 `plugin list --json` 把打包在 CLI 里的插件
  （ID 都是「名字@builtin」）跟客户装的列在一起：2026-12-01 沙箱实测 2.1.332、2.1.333 各 3 个（agents-md、plugin-authoring、
  privacy，随账号和功能开关还会多几个），2.1.331 及更早不列。#2227 改读 `plugin list --json` 以后它们就会出现在「已安装」里，
  点「移除」CLI 只回英文的「not found in installed plugins」。`provider-extensions.ts` 的 `pluginItemsFromList` 现在跳过
  Claude Code 的 `@builtin` 条目（`isClaudeBuiltinPluginId`），`mutationArgv` 兜底不替它们发装、卸、启停、更新命令。
  「builtin」是 Claude Code 留给自带插件的市场名，加市场时叫这个名字会被拒，不会误伤客户自己的市场；别家 CLI 不受影响。
  0.2.24 的插件页 Claude Code 那块因输出过多整块读不出来，客户没见过这几行，所以不写客户说明。
