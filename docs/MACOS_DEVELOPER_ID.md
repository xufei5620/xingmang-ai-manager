# 在 Mac 上准备 Developer ID 签名和公证

这条通道只生成候选包，尚未接入发布工作流。0.2.x 继续走[原来的免费自签流程](MACOS_FREE_DISTRIBUTION.md)。**不要替换旧证书，也不要直接把新包放进旧版的更新目录。** 老客户需要先收到原证书签过的引导版，再手动覆盖安装一次已公证的 DMG，见[升级预案第 2.3 节](1.0/08-upgrade-and-rollback-sop.md#23-macos-的两道系统门槛)。

下面几步由账号持有人本人操作。使用自己的 Mac，先关掉剪贴板同步与历史记录。证书、私钥、密码和团队编号都只在自己手上和 GitHub 的受保护环境里流转。不要放进仓库、聊天、工单、截图或构建日志。

## 1. 准备给应用签名的证书

1. 打开 [Apple Developer 账号](https://developer.apple.com/account/)，选对团队，点 **Membership details**。记下 [Team ID](https://developer.apple.com/help/glossary/team-id/)，稍后要用。
2. 在这台 Mac 用聚焦搜索打开“钥匙串访问”。从菜单选“钥匙串访问 → 证书助理 → 从证书颁发机构请求证书”。填自己的邮箱和便于识别的名称，颁发机构邮箱留空，选“存储到磁盘”，点“继续”，保留生成的请求文件。[Apple 的操作图解](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request/)
3. 到 [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/list)，在 **Certificates** 旁点 **+**，选 **Developer ID Application**。做 DMG 和 ZIP 用这一项。“Installer”供独立的安装程序包使用。若有中间证书选项，选 **G2 Sub-CA**。点 **Continue** → **Choose File**，选第 2 步的请求文件，继续，下载证书。[Apple 签发步骤](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)和[中间证书说明](https://developer.apple.com/help/account/certificates/replace-developer-id-certificates)
4. 在生成请求的同一台 Mac 双击下载的证书。在“钥匙串访问 → 登录 → 我的证书”中找到刚才的 **Developer ID Application**，确认括号里的编号与第 1 步一致，展开后能看到私钥。如果没有私钥，回到生成请求的那台 Mac 核对，先别打包。
5. 只选这一个带私钥的身份，点“文件 → 导出项目”，选“个人信息交换（.p12）”，设一个独立的强密码并妥善保存。GitHub 要填的是这次设的导出密码。单独的 .cer 文件没有签名所需的私钥。[导出说明](https://support.apple.com/guide/keychain-access/import-and-export-keychain-items-kyca35961/mac)

## 2. 准备提交给 Apple 公证的钥匙

1. 打开 [App Store Connect](https://appstoreconnect.apple.com/access/api)，选同一团队，点 **用户和访问 → 集成 → App Store Connect API**。若只看到 **Request Access**，由账号持有人先申请，获准后再继续。
2. 选 **Team Keys**，点 **Generate API Key** 或 **+**，名称填“星芒 Mac 公证”。从 **Developer** 权限开始。团队钥匙能用于该团队的多个应用，只给公证单独使用。不要选个人钥匙，这条流程需要团队的 Issuer ID。
3. 点 **Generate**。在团队钥匙页复制 **Issuer ID**，再复制新钥匙那一行的 **Key ID**。它们与第 1 节的 Team ID 各有用途。
4. 点新钥匙旁的 **Download**，保存 .p8 文件。只能下载一次，妥善保管。丢失或泄露时，在同一页撤销该钥匙后重建。[Apple 的团队钥匙说明](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api)

## 3. 在 GitHub 填六个保密项

进入[本仓库的环境设置](https://github.com/xufei5620/xingmang-ai-manager/settings/environments)，点 **release**，确认仍有指定审批人。在 **Environment secrets** 下逐个点 **Add secret**，名字按下表原样填，值不要加引号，再点 **Add secret** 保存。保留已有的免费自签项。[GitHub 环境保密项说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)

| 名字 | 值从哪里取 |
|---|---|
| `XINGMANG_MAC_DEVELOPER_ID_P12_BASE64` | 第 1 节导出的 .p12 文件转成的单行文字 |
| `XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD` | 导出 .p12 时设的密码 |
| `XINGMANG_MAC_DEVELOPER_ID_TEAM_ID` | Apple Developer 的 Team ID |
| `XINGMANG_MAC_NOTARY_KEY_BASE64` | 第 2 节下载的 .p8 文件转成的单行文字 |
| `XINGMANG_MAC_NOTARY_KEY_ID` | 新建的团队钥匙那一行的 Key ID |
| `XINGMANG_MAC_NOTARY_ISSUER_ID` | 团队钥匙页的 Issuer ID |

两个文件各转换一次。在 Mac 的“终端”输入 `/usr/bin/base64 -i `，末尾留一个空格。把文件从访达拖进终端，再输入 ` | /usr/bin/tr -d '\r\n' | /usr/bin/pbcopy`，按回车。终端不显示文件内容，直接在对应的 GitHub 保密项里粘贴。每次填完就运行 `/usr/bin/pbcopy </dev/null` 清空剪贴板。转成文字后仍是保密材料。

## 4. 接入时核对

以下交给维护发布工作流的人。现在不用点发布。

- 仍走手动触发、需审批的 `release` 环境，在一次性 GitHub 托管的 Mac 上运行。先按目标站和界面完成原有的检查、编译与打包资源准备，这些步骤都不传新保密项。
- 只在新打包步骤把表中六个环境变量逐一绑定到同名的 `secrets`。设置 `XINGMANG_MAC_DEVELOPER_ID_RELEASE=1`，`RUNNER_ENVIRONMENT` 取自 `runner.environment`。按编译时的选择传 `XINGMANG_PACKAGE_SITE`（`xm` 或 `api`）和 `XINGMANG_UI`（新界面为 `1.0`）。执行 `node scripts/macos-notarize-build.cjs`。不要再调用免费签名步骤，或另传 CSC 身份、证书、调试和测试包开关。
- 程序用临时钥匙串验证团队、证书和公证凭据。应用签名后先用临时 ZIP [提交公证](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)，给应用贴票再打包。更新 ZIP 重新解开核验。手动安装的 DMG 压缩完成后单独签名、公证、贴票和核验，之后不能重新压缩。
- 只收取命令成功后生成的 `$RUNNER_TEMP/developer-id-<站点>-<版本>`。应有 Apple 芯片和 Intel 各一份 DMG、ZIP 和 ZIP 的 blockmap，另有只引用两份 ZIP 的 `latest-mac.yml`。失败时丢弃本次构建机，按提示检查对应步骤，不上传临时目录或工具原始日志。
- 这些文件仍需原发布流程的站点、包内容、摘要和清单双签检查。首次启用前，用两种芯片的 Mac 分别核实下载后安装、断网开机、旧自签版手动覆盖、登录记录与钥匙串授权、同一团队下一版自动更新。发布仍须单独批准。
