## 开发

- Windows 上装、更新 Grok CLI，从换文件到核对装好的那份一直不许取消，核对不过退回原来的三个文件（B03，接手 #2375）：
  以前换完 grok.exe、agent.exe、version.json 就放开取消，核对时点取消，界面说仍是旧版，安装这边却接着记成新版装好；
  核对不过时新文件也留在原地。下载时已回了「已取消」、下载器却在同一轮交回文件的，现在也不再往下装。
  `grok-installer.ts` 的 `installDownloadedGrokBinary` 新加可选 `verifyInstalled`，在同一个替换事务里跑，抛错就走原有的回滚；
  `cli-install-service.ts` 封住后不再 `unseal`，封之前先 `throwIfCancelled`。点取消时仍是原来那句「正在替换 Grok CLI 可执行文件…请等待完成。」，没加新字。
