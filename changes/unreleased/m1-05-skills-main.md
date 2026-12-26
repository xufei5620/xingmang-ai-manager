## 用户

- 技能移除和导入收尾时不再顺着文件夹里的联接删到别处的文件。

## 开发

- 1.0 技能插件接上真数据（`skills` 领域）：三个工具里装了什么合成一张表，能开关、移除、从文件夹或 zip 导入、连接外部服务。推荐内容只有随包核实过的 10 条（`bundled-catalog/curated-extensions.json`，这次起进安装包），界面只传编号，装什么由主进程从清单取。连接地址、技能位置不交给界面。
- `skill-import-snapshot.ts`、`codex-extensions.ts` 里删文件夹改用 `fs.promises.rm`：Electron 45 带的 Node 用 `rmSync` 会顺着目录联接进去删空联接指向的文件夹。
