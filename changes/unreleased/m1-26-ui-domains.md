## 开发

- 1.0 界面和主进程之间改成一个领域一份：`electron/ui-bridge/domains/`（方法、日志策略、入参核对）、`electron/bootstrap/ui-domains/`（建服务、换账号、断网恢复、退出前收尾）、`xingmang/panels/host/pages/`（接页面），总表各加一行就接上，`main.ts` 只接这一次。没接通的领域不建服务，界面上也没有入口。
- 每次请求带着界面当时显示的是哪一次登录，跟当前不一样就不做，换账号途中发出的操作不会落到新账号上。步骤见 `docs/1.0/17-add-a-domain.md`。
