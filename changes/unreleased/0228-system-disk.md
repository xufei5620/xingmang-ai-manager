## 用户

- 从 1.0 退回这一版后，存在云电脑、虚拟机和部分笔记本自带硬盘上的作品也能读到。

## 开发

- `recovery-media-root.ts` 认 Windows 硬盘的规则与 1.0（`0aecf4f42`）一致，多收两种：`MSFT_Disk.IsBoot` 的那块；软件自己数据所在、卷是 `DriveType 3`、接法是本机的那块。报成 USB、1394、SD、iSCSI、光纤、磁盘映像或未知接法的照旧不看（Windows 本身从它启动的除外），网络盘照旧不打开。
