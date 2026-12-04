## 开发

- Linux 自动更新交出去那一步（首发拦路项 S1，0.2.24 深查 S1 / 全面检查 K3 / 自身更新 Z-5）：原来把 `~/.cache/…/pending/`
  里的 deb 直接交给 `xdg-open`，Ubuntu 22.04 默认的「Ubuntu 软件」是 snap、读不了家目录下的隐藏文件夹，24.04 原装按系统默认
  设置落到归档管理器，两种 `xdg-open` 都正常退出，星芒当成交出去了。新模块 `linux-update-handoff.ts`：
  先复制到 XDG「下载」目录下的「星芒更新」（0700，别的账号能改的位置不用，退到家目录；只清自己起名的旧包和半截文件），
  复制完按签过名的 SHA-512 再核一遍，对不上回到重新下载；再问 `xdg-mime query default`（C 区域设置），是 snap-store、
  GNOME 软件、Discover、gdebi、deepin / 麒麟安装器这类才交给 `xdg-open`，归档管理器、别的程序或问不出来就开命令窗口跑
  `sudo -p 开机密码： apt install -y --allow-downgrades <安装包>`（`linux-terminal.ts` 加了可选的 `messages`，sudo、apt、
  xdg-mime 都只认固定路径、归 root 的那份）；命令窗口也起不来就打开文件夹，提示不再叫他双击（24.04 上双击是解压窗口）。
- 交出去记在数据目录的 `linux-update-handoff.json`：下次打开版本没变，更新卡上说清楚（跟「上次自动装没装上」同一个码，不重复记失败次数），
  上次走安装窗口的这次直接改走命令窗口；版本变了就删掉「星芒更新」里那份、清掉记录。
- 退出确认里选「关闭并安装」的那次（`main.ts` 的 `installDownloadedUpdate`），Linux 也跟 Windows 一样等交接落定（最多 20 秒）再退，
  原来交出去马上退出，复制、复核还没做完就被一起关掉了。
- `updater.ts`：`openSystemInstaller` 改收 `{ path, sha512, version }`；宿主报 `UPDATE_PACKAGE_CHANGED` 时回到重新下载；
  交出去以后星芒没关掉的那句不再写「点击『安装』」（`systemInstallerNotQuitMessage`）。确认框、退出询问、必须更新那一层、
  Linux 教程里「请点击『安装』并输入开机密码」改成「请按窗口中的提示操作并输入开机密码」，命令窗口那条路也说得通。
- 哪些默认程序算安装程序是照 Ubuntu 系统默认设置推出来的，真机清单第三节的结果出来后再校正 `classifyDebDefaultHandler`。
