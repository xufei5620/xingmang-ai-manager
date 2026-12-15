## 开发

- Antigravity 命令行从星芒打开前，跟别的命令行工具一样先看文件夹：用户主目录、磁盘根目录、桌面这一类先弹现有的「该文件夹范围过大」，
  选择器里刚答过「仍然打开」的那个不再问，客户最后没选文件夹就不打开（#2375 B05）。`ipc/handlers/launch.ts` 的 `registerLaunchHandlers`
  返回 `confirmNewLaunchWorkspace` 交给 `ipc/handlers/antigravity.ts`；以前 Antigravity 不用掉选择器那次确认，紧接着在同一文件夹开别的工具会少问一次。
