# 星芒工作台开发版

本目录把星芒服务接入独立的 Orca 工作副本。原客户端仍使用仓库根目录的构建命令。工作台需要另行构建，两者使用不同的开发数据目录。

## 审核顺序

| 范围 | 入口 | 重点 |
| --- | --- | --- |
| 原客户端也用到的代码 | [主进程](../../electron)、[密钥分发](../../electron/account-cli-provisioner.ts)、[配置合并](../../electron/config-files.ts) | 比较带和不带工作台选项的调用。检查限定工具、原有权限、写入前复核、备份和失败恢复。 |
| 登录和服务边界 | [服务装配](host/services.ts)、[页面权限](host/policy.ts)、[账号](host/realm)、[面板](panel) | 登录前可调用的能力，换账号后的请求失效，余额、用量和支付窗口的隔离。 |
| 本机工具 | [本机识别](host/tools/local-inventory.ts)、[登录标记](host/tools/local-login.ts)、[工具服务](host/tools/runtime.ts) | 分别检查独立 CLI、桌面内置程序、聊天组件与工作台配置。只读识别本机状态，点击配置后再写工作台目录。 |
| 工作台界面与启动 | [补丁顺序及构建](patches/integrated-settings.md)、[启动行为](patches/startup-services.md)、[Windows 开发启动器](start-real.cjs) | 核对本机与远程主机的设置差异、首次引导、工具管理、账户与用量、充值入口和画布。 |

星芒仓库保留 11 份有顺序的补丁，部分文件被多次修改。审核最终效果时，在干净副本完成全部应用和品牌资源生成，再用 `git diff` 和 `git status --short` 一起核对修改和新增文件。GitHub 的大文件预览可能折叠部分补丁。

- [Orca 1.4.316](https://github.com/stablyai/orca/tree/2c4d6387ff75d332e5c5189f6b1e575cd877dfef) 对应 `2c4d6387ff75d332e5c5189f6b1e575cd877dfef`。保留[上游许可](upstream/ORCA-LICENSE.txt)。
- [Infinite Canvas v1.1.0](https://github.com/basketikun/infinite-canvas/tree/8f53e3604398534558bf799d9eeb67c7b6e80e0e) 对应 `8f53e3604398534558bf799d9eeb67c7b6e80e0e`。构建适配脚本在最后一份补丁中，使用单独的源码目录生成本地资源。

## 在星芒仓库验证

请为两个项目分别选择 Node。星芒根目录的 `.nvmrc` 和 CI 指定 Node 22，Orca 的 `package.json` 指定 Node 24。建议分两个终端操作。在 Windows 实测中，Node 24.22.1 和 22.21.1 对测试地址 `http://XN--A.SOLOV.CC/` 的解析结果不同。把 Orca 的运行环境用于星芒根目录自查，会影响 `third-party-user-agent.test.ts` 的无效网址断言。

安装锁定依赖后，从仓库根目录依次执行。独立集成套件需单独运行，根目录的四道自查不能代替它。

```powershell
npm run selfcheck
node node_modules/typescript/bin/tsc -p integrations/orca/tsconfig.json --noEmit
node node_modules/vitest/vitest.mjs run --config integrations/orca/vitest.config.ts
node --test integrations/orca/start-real.test.cjs
node integrations/orca/build.mjs
node integrations/orca/build.mjs --services
```

不带参数只生成离线预览，`--services` 生成星芒账号版服务和面板。这两个命令均不会打开客户端。可选的 [Rust 探测器](native/README.md) 仅用于查询 Windows 桌面应用版本。

## 仍需验收

- 本机官方登录标记只能帮助判断登录方式。订阅是否有效、是否有剩余额度，需要由对应服务确认。工作台不导入本机凭据。
- 在独立测试环境核对首次安装、取消重试、已有官方登录与自定义设置、切换账号、真实对话以及支付回调。自动化测试使用模拟服务。
- 按[账单核对待办](TODO.md)比较各工具的本地统计与实际扣费。当前底栏数字不能替代账单。
- 检查首次启动后立即退出的问题能否复现。开发版曾出现一次退出码 `0xffff7001`，再次启动后正常，原因尚未确认。
- 当前开发版未配置独立更新源。无限画布仅支持本机编辑，同一开发资料目录下的不同账号共享本机画布，尚未接入云端生成。
