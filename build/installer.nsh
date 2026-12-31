# electron-builder 的 NSIS 自定义脚本。本文件被插在生成脚本的最前面，
# 所以这里只能定义宏和 !define，真正的代码都在宏里，由模板在合适的位置插入。
#
# 这里的每一项都对应一个客户机上会真实发生的问题。
#
#   1. customInstall：安装收尾时补齐缺失的快捷方式（见下面那段长注释）。
#   2. customHeader 里的目录页守卫：不许把程序装进别人的非空目录。
#   3. customRemoveFiles：卸载时只删本程序自己装进去的东西。
#   4. customInit：系统太旧（Windows 10 以下）时一开始就说明并退出。
#   5. customUnInstall：删文件之前先还原加速改过的系统代理、删掉开机项，再删掉第 1 件事
#      补建在当前用户桌面和开始菜单里的图标。
#   6. customUnWelcomePage：卸载欢迎页上的「同时清除登录记录」勾选框（默认不勾）。
#   7. 装到 Program Files 以外时，把安装目录改成只有管理员能改（见 XINGMANG_INSTALL_DIRECTORY_SDDL）。
#   8. 升级前先核对旧清单（customInit），旧卸载程序挪不走文件时给「重试」（customUnInstallCheck）。
#   9. customInstall：把画布项目文件（.xingcanvas）的「打开」命令重写成程序路径带引号的（见
#      XINGMANG_CANVAS_PROGID 那段）。
#  10. 换目录重装：在旧注册表记录被替换前记下已核验的安装位置，收尾时修正当前用户的
#      开始菜单入口和补建的桌面图标、收掉旧安装包留下的空目录（installer-relocation.nsh）。
#  11. 公共开始菜单入口可用后，收掉旧版留在当前用户开始菜单的同一份默认入口。
#  12. customCheckAppRunning：安装、卸载、重试只关本次安装目录、当前桌面用户和会话里的星芒。
#
# 2 和 3 是一对。老版本允许用户把安装目录选成任意已有目录（比如 D:\下载），
# 而卸载时执行的是 electron-builder 默认的 `RMDir /r $INSTDIR`——整个目录连
# 同用户自己的文件一起删掉。现在两头都堵：装的时候不让选非空目录，卸的时候
# 按安装清单逐条删，删完只用不带 /r 的 RMDir 收尾，目录里还剩别的东西就留着。
# 清单只记安装包自己带的东西（XINGMANG_PACKAGE_ENTRIES），装好以后客户自己放进安装
# 目录的文件不进清单，升级、卸载都不动（11-18 复核 D05）。

# 安装清单写在注册表里，不写成安装目录下的文件——清单文件自己又会成为
# "目录里多出来的一样东西"，而且卸载时还得处理它自己的编码和残留。
!define XINGMANG_INSTALLED_ENTRIES_KEY "${INSTALL_REGISTRY_KEY}\InstalledEntries"

# 本版卸载器只接受格式 2。升级安装器另外校验旧版的包名和清单，见 xingmangPreviousPackage。
!define XINGMANG_INSTALLED_ENTRIES_FORMAT 2

# afterPack 按 win-unpacked 生成的「|名字|名字|」名单。两份程序都必须能核对文件归属。
!include "installer-package-entries.nsh"
!ifndef XINGMANG_PACKAGE_ENTRIES
  !error "installer-package-entries.nsh did not define XINGMANG_PACKAGE_ENTRIES"
!endif
!if "${XINGMANG_PACKAGE_ENTRIES}" == ""
  !error "XINGMANG_PACKAGE_ENTRIES is empty"
!endif

# 与 electron/uninstall-cleanup-entry.ts 的 uninstallCleanupArgument 是同一个值，
# scripts/windows-installer-uninstall-cleanup.test.cjs 钉住两边一致。
!define XINGMANG_UNINSTALL_CLEANUP_ARGUMENT "--xingmang-uninstall-cleanup"
# 与 uninstall-cleanup-entry.ts 的 uninstallClearLoginArgument 是同一个值，同样由那份
# 测试钉住。卸载页勾了「同时清除登录记录」时跟在上面那个参数后面传给程序；静默卸载
# 没有页面可勾，在卸载程序自己的命令行上带同一个参数，效果等于勾上。
!define XINGMANG_CLEAR_LOGIN_ARGUMENT "--xingmang-clear-login"
# 固定的回执格式名，只决定退出码的格式，不改变清理范围。
!define XINGMANG_RECORD_STATUS_ARGUMENT "xingmang-record-status-v1"

# 装到 Program Files 以外时给安装目录设的权限。
#
# 自选目录（比如 D:\星芒AI管理工具）默认继承盘根的权限，Windows 给 D 盘这类非系统盘的
# 默认权限是「已验证的用户」可修改，也就是本机任何账户、当前用户下跑的任何普通程序都能
# 换掉里面的文件。而以管理员身份运行的几个进程会去执行这个目录里的文件：升级时新安装程序
# 先跑旧的卸载程序，卸载时卸载程序跑主程序做清理，更新时 resources\elevate.exe 负责弹
# UAC。所以这不只是「程序能被改」，而是谁都能借客户下一次更新或卸载拿到管理员权限。
#
# 改成跟 Program Files 下的程序目录一样：属主是 Administrators 组（O:BA），不再继承上级
# 目录（P），SYSTEM 和 Administrators 完全控制，Users 和两个应用包组（AC 与
# S-1-15-2-2，Program Files 也给它们）只能读和运行，子目录和文件都继承（OICI）。程序运行
# 本来就不往安装目录里写东西，装在 Program Files 时也是这样跑的。
!define XINGMANG_INSTALL_DIRECTORY_SDDL "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICI;0x1200a9;;;AC)(A;OICI;0x1200a9;;;S-1-15-2-2)"

# 画布项目文件的 ProgID，跟 electron-builder.config.cjs 里 win.fileAssociations 的 name 是同一个值，
# scripts/windows-installer-file-association.test.cjs 钉住两边一致。
#
# 模板的 registerFileAssociations 刚在 customInstall 之前把关联写进注册表，但「打开」命令写成
# C:\Program Files\星芒AI管理工具\星芒AI管理工具.exe "%1"，程序路径没带引号。路径里有空格时，
# 资源管理器按空格一段一段试：先找 C:\Program.exe；装在 D:\My Apps\ 这类自选位置时先找 D:\My.exe，
# 而非系统盘的盘根普通用户也能放文件，双击项目文件就成了运行别人放的程序。所以这里照 Electron
# 登记 xingmang:// 链接的写法，把命令重写成 "程序路径" "%1"。同时删掉它写在「打开」上的那句英文
# 「Open with 星芒AI管理工具」，右键菜单显示系统自己的「打开」。卸载时模板整个删掉这个 ProgID，不用另管。
!define XINGMANG_CANVAS_PROGID "XingMangAI.CanvasProject"

!ifdef BUILD_UNINSTALLER
  # "1" 表示要清。没赋过值的变量是空串，所以不勾、静默卸载不带参数、升级时跑的
  # 旧卸载程序，都是保留登录，跟加这个勾选框以前一样。
  Var xingmangClearLogin
  Var xingmangClearLoginCheckbox
!endif

!ifndef BUILD_UNINSTALLER
  Var xingmangUninstallRoot
  Var xingmangShellAppDirectory
  Var xingmangUserAppDirectory
  !ifdef INSTALL_MODE_PER_ALL_USERS
    Var xingmangPreviousDirectory
    Var xingmangPreviousExe
    Var xingmangPreviousLocales
    Var xingmangPreviousAcceleration
  !endif
  !ifdef allowToChangeInstallationDirectory
    # MUI 只认在 !insertmacro MUI_PAGE_DIRECTORY 之前定义的这个回调，而本文件
    # 正好被插在整个脚本最前面，所以这是唯一能定义它的位置。
    #
    # 目录页之前一旦多出别的 MUI 页面（例如将来往 build/ 里放了许可证文件，
    # electron-builder 就会插一个许可证页），这个 define 会被那个页面吃掉，
    # xingmangVerifyInstallDirectory 就变成没人引用的函数——electron-builder
    # 调 makensis 时带着 -WX，未引用的函数是警告、警告即错误，Windows 打包会
    # 当场红。也就是说守卫失效不会是静默的。
    !define MUI_PAGE_CUSTOMFUNCTION_LEAVE xingmangVerifyInstallDirectory

    # 目录页点「浏览」选了别的盘或文件夹之后，NSIS 会把 InstallDir 最后一段
    # 自动接到选中的目录后面（Ui.c 的 install_directory_auto_append；选中的文件夹
    # 本身就叫这个名字时不再接）。electron-builder 的模板不写 InstallDir，只在
    # .onInit 里给 $INSTDIR 赋默认值，于是选 D 盘就只剩光秃秃的「D:\」——NSIS
    # 不许装在盘根，「安装」按钮直接变灰，用户不知道该怎么办。
    #
    # 这里补一句 InstallDir，只为让浏览后接上跟默认位置同一个文件夹名。默认安装
    # 位置仍由 multiUser.nsh 在 .onInit 里决定（它会覆盖这里的值），/D= 参数与
    # 升级时读注册表里的旧位置也照旧。
    InstallDir "$PROGRAMFILES64\${APP_FILENAME}"
  !endif
!endif

# electron-builder 的模板会把这个参数传给旧卸载程序，或在本次卸载结束时直接删整个
# 用户目录。只允许星芒自己的清登录选项，两条入口都要在动任何数据前拒绝。
!macro xingmangProtectAppData
  !ifdef DELETE_APP_DATA_ON_UNINSTALL
    !error "Deleting application data on uninstall would destroy the history vault"
  !endif
  Push $R0
  Push $R1
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
  ${OrIf} ${isDeleteAppData}
    MessageBox MB_OK|MB_ICONSTOP "为了保留你的历史作品和聊天记录，星芒不能清空用户数据。请去掉清空数据的参数后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ClearErrors
  Pop $R1
  Pop $R0
!macroend

!macro xingmangRejectUnsafeManifest
  MessageBox MB_OK|MB_ICONSTOP "无法核对星芒的安装清单。为保护你的文件，已停止操作。请保留原目录并联系客服。" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

!ifdef BUILD_UNINSTALLER
  Var xingmangVerifiedEntries
!endif

# 升级校验核对主程序与卸载程序必选项时使用的期望名。本版与卸载器用当前包的
# ${APP_EXECUTABLE_FILENAME} / ${UNINSTALL_FILENAME}；0.2.19–0.2.27 由
# xingmangPreviousPackage 改写成当时写死的文件名，不随 1.0 改名变化。
Var xingmangManifestExecutable
Var xingmangManifestUninstaller

# 从「名字|名字|」队首取一个完整名字。空项、缺结束符或名单耗尽都不能组成删除路径。
!macro xingmangTakePackageName SOURCE RESULT
  StrCpy ${RESULT} ""
  ${Do}
    StrCpy $R7 ${SOURCE} 1
    StrCpy ${SOURCE} ${SOURCE} "" 1
    ${If} $R7 == ""
      !insertmacro xingmangRejectUnsafeManifest
    ${ElseIf} $R7 == "|"
      ${If} ${RESULT} == ""
        !insertmacro xingmangRejectUnsafeManifest
      ${EndIf}
      ${ExitDo}
    ${EndIf}
    StrCpy ${RESULT} "${RESULT}$R7"
  ${Loop}
!macroend

# 旧卸载器按当时的安装包删文件，不能拿新包清单代替。按各发行标签锁定的 Electron
# Windows 发行包顶层目录及当时实际发布的可执行文件与卸载程序名，版本号与卸载命令读同一注册表项。
# 老版本的清单写死当时发布的文件名（星芒AI管理工具.exe / Uninstall 星芒AI管理工具.exe），
# 不要跟着现在的程序名（${APP_EXECUTABLE_FILENAME} / ${UNINSTALL_FILENAME}）变。
# 文件布局变化时在这里保留上一个发行包的名单，不能把不同版的文件名混起来放行。
# 0.2.28 发出后把它的清单也加进去，用真实安装包核对。
!define XINGMANG_HISTORY_43 "|LICENSE.electron.txt|LICENSES.chromium.html|chrome_100_percent.pak|chrome_200_percent.pak|d3dcompiler_47.dll|dxcompiler.dll|dxil.dll|ffmpeg.dll|icudtl.dat|libEGL.dll|libGLESv2.dll|locales|resources|resources.pak|snapshot_blob.bin|v8_context_snapshot.bin|vk_swiftshader.dll|vk_swiftshader_icd.json|vulkan-1.dll|"
!define XINGMANG_HISTORY_45 "|LICENSE.electron.txt|LICENSES.chromium.html|chrome_100_percent.pak|chrome_200_percent.pak|d3dcompiler_47.dll|dxcompiler.dll|electron_wer.dll|ffmpeg.dll|icudtl.dat|locales|resources|resources.pak|snapshot_blob.bin|v8_context_snapshot.bin|vk_swiftshader.dll|vk_swiftshader_icd.json|vulkan-1.dll|"

!macro xingmangPreviousPackage
  ${If} $R9 == "0.2.19"
  ${OrIf} $R9 == "0.2.20"
  ${OrIf} $R9 == "0.2.21"
  ${OrIf} $R9 == "0.2.22"
    StrCpy $R3 "${XINGMANG_HISTORY_43}星芒AI管理工具.exe|Uninstall 星芒AI管理工具.exe|"
    StrCpy $xingmangManifestExecutable "星芒AI管理工具.exe"
    StrCpy $xingmangManifestUninstaller "Uninstall 星芒AI管理工具.exe"
    StrCpy $R8 "legacy"
  ${ElseIf} $R9 == "0.2.23"
  ${OrIf} $R9 == "0.2.24"
    StrCpy $R3 "${XINGMANG_HISTORY_45}星芒AI管理工具.exe|Uninstall 星芒AI管理工具.exe|"
    StrCpy $xingmangManifestExecutable "星芒AI管理工具.exe"
    StrCpy $xingmangManifestUninstaller "Uninstall 星芒AI管理工具.exe"
    StrCpy $R8 "legacy"
  ${ElseIf} $R9 == "0.2.25"
  ${OrIf} $R9 == "0.2.26"
  ${OrIf} $R9 == "0.2.27"
    StrCpy $R3 "${XINGMANG_HISTORY_45}星芒AI管理工具.exe|Uninstall 星芒AI管理工具.exe|"
    StrCpy $xingmangManifestExecutable "星芒AI管理工具.exe"
    StrCpy $xingmangManifestUninstaller "Uninstall 星芒AI管理工具.exe"
  ${EndIf}
!macroend

# 0.2.23 以前的卸载器遇到磁盘上已经缺少的文件也会报占用。先说明真实原因并停下，
# 不给旧清单挖洞，也不创建缺失的文件。只允许用匹配后的包内原名检查。
!macro xingmangCheckLegacyFile ROOT
  ${If} $R9 == "0.2.19"
  ${OrIf} $R9 == "0.2.20"
  ${OrIf} $R9 == "0.2.21"
  ${OrIf} $R9 == "0.2.22"
    ReadRegStr $R0 ${ROOT} "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R0 == ""
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
    ${IfNot} ${FileExists} "$R0\$R2"
      MessageBox MB_OK|MB_ICONSTOP "旧版的安装文件不完整，无法直接升级。请保留原目录，联系客服修复后再升级。" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

# 升级会先调用旧卸载器，旧版缺清单时会整目录删除。因此新安装器和新卸载器都要先核对
# 完整清单，且不再改写旧记录。0.2.23 起由卸载器自行跳过磁盘上已缺失的文件。
!macro xingmangRequireInstalledEntries ROOT
  StrCpy $R3 "${XINGMANG_PACKAGE_ENTRIES}${UNINSTALL_FILENAME}|"
  !ifdef UNINSTALLER_ICON
    StrCpy $R3 "$R3uninstallerIcon.ico|"
  !endif
  StrCpy $xingmangManifestExecutable "${APP_EXECUTABLE_FILENAME}"
  StrCpy $xingmangManifestUninstaller "${UNINSTALL_FILENAME}"
  StrCpy $R8 "current"
  !ifndef BUILD_UNINSTALLER
    !insertmacro xingmangPreviousPackage
  !endif
  ${If} $R8 == "legacy"
    ClearErrors
    ReadRegStr $R0 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Format"
    ${IfNot} ${Errors}
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
  ${Else}
    ClearErrors
    ReadRegDWORD $R0 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Format"
    ${If} ${Errors}
    ${OrIf} $R0 != ${XINGMANG_INSTALLED_ENTRIES_FORMAT}
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
  ${EndIf}
  ClearErrors
  ReadRegDWORD $R4 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Count"
  ${If} ${Errors}
  ${OrIf} $R4 < 1
    !insertmacro xingmangRejectUnsafeManifest
  ${EndIf}

  # 只认安装包自己的完整顶层名字。逐个取出后从候选名单中移除，重复项和夹在两项
  # 中的竖线都不能命中。名单用尽即拒绝，损坏的 Count 不会导致无限循环。
  # 历史格式只有 Count 和编号项。额外的值（包括类型错误的 Format）也拒绝。
  ${If} $R8 == "legacy"
    IntOp $R5 $R4 + 1
    EnumRegValue $R6 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" $R5
    ${If} $R6 != ""
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
  ${Else}
    IntOp $R5 $R4 + 2
    EnumRegValue $R6 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" $R5
    ${If} $R6 != ""
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
  ${EndIf}
  StrCpy $R3 $R3 "" 1
  !ifdef BUILD_UNINSTALLER
    StrCpy $xingmangVerifiedEntries ""
  !endif
  StrCpy $R5 0
  StrCpy $R8 0
  ${DoWhile} $R5 < $R4
    ClearErrors
    ReadRegStr $R6 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" "$R5"
    ${If} ${Errors}
    ${OrIf} $R6 == ""
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
    StrCpy $R1 ""
    ${Do}
      !insertmacro xingmangTakePackageName $R3 $R2
      ${If} $R2 == $R6
        StrCpy $R3 "$R1$R3"
        ${ExitDo}
      ${EndIf}
      StrCpy $R1 "$R1$R2|"
    ${Loop}
    !ifndef BUILD_UNINSTALLER
      !insertmacro xingmangCheckLegacyFile ${ROOT}
      !ifdef INSTALL_MODE_PER_ALL_USERS
        # resources 是必选项，locales 只有经上面的清单核对才算旧包的。
        ${If} "${ROOT}" == "SHELL_CONTEXT"
        ${AndIf} $installMode == "all"
        ${AndIf} $R2 == "locales"
          StrCpy $xingmangPreviousLocales "1"
        ${EndIf}
      !endif
    !endif
    ${If} $R6 == $xingmangManifestExecutable
      IntOp $R8 $R8 | 1
    ${ElseIf} $R6 == "resources"
      IntOp $R8 $R8 | 2
    ${ElseIf} $R6 == $xingmangManifestUninstaller
      IntOp $R8 $R8 | 4
    ${EndIf}
    !ifdef BUILD_UNINSTALLER
      # 保存安装包里的原名。清理快捷方式会调用第三方插件，不能跨调用借用它们的栈。
      StrCpy $xingmangVerifiedEntries "$xingmangVerifiedEntries$R2|"
    !endif
    IntOp $R5 $R5 + 1
  ${Loop}
  # 主程序、资源和卸载程序是每个包都带的。Count 之外还有条目也说明清单不完整。
  ${If} $R8 != 7
    !insertmacro xingmangRejectUnsafeManifest
  ${EndIf}
  ClearErrors
  ReadRegStr $R6 ${ROOT} "${XINGMANG_INSTALLED_ENTRIES_KEY}" "$R4"
  ${IfNot} ${Errors}
    !insertmacro xingmangRejectUnsafeManifest
  ${EndIf}
  ClearErrors
!macroend

# 对应模板 uninstallOldVersion 的两个注册表位置。新装时两份记录都没有，不能要求清单。
!macro xingmangCheckPreviousInstall ROOT
  ReadRegStr $R0 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ReadRegStr $R9 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $R0 == ""
      ReadRegStr $R0 ${ROOT} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
      ReadRegStr $R9 ${ROOT} "${UNINSTALL_REGISTRY_KEY_2}" DisplayVersion
    ${EndIf}
  !endif
  ReadRegStr $R1 ${ROOT} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R0 != ""
  ${OrIf} $R1 != ""
    ${If} $R0 == ""
    ${OrIf} $R1 == ""
      !insertmacro xingmangRejectUnsafeManifest
    ${EndIf}
    Push $R1
    !insertmacro xingmangRequireInstalledEntries ${ROOT}
    Pop $R1
    # 只记通过清单核对的位置，按用户装的不能盖掉整机那份。
    ${If} "${ROOT}" == "SHELL_CONTEXT"
      StrCpy $xingmangShellAppDirectory $R1
    ${Else}
      StrCpy $xingmangUserAppDirectory $R1
    ${EndIf}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      # 卸载器和新安装器都会改注册表。只留这一次通过检查的 HKLM 记录；
      # 后面另外检查 HKCU 时，不能让用户可写的路径盖过它。
      ${If} "${ROOT}" == "SHELL_CONTEXT"
      ${AndIf} $installMode == "all"
        Push $R1
        StrCpy $R0 "$R1\$xingmangManifestExecutable"
        Call xingmangCheckPreviousExecutable
        Pop $R1
        ${If} $R0 == "1"
          StrCpy $xingmangPreviousDirectory $R1
          StrCpy $xingmangPreviousExe "$R1\$xingmangManifestExecutable"
          # 正式包带加速资源，普通测试包没有。看旧程序自己的文件，不按版本号猜。
          ${If} ${FileExists} "$R1\resources\acceleration\manifest.json"
          ${AndIf} ${FileExists} "$R1\resources\acceleration\mihomo.exe"
          ${AndIf} ${FileExists} "$R1\resources\acceleration\profile.yaml"
            StrCpy $xingmangPreviousAcceleration "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
  ClearErrors
!macroend

# WTSUserName / WTSDomainName 是登录桌面的人。借另一个管理员账号过 UAC 时，
# 安装进程自己的用户名和环境变量都不能拿来认人。缺一项就不关，不退回到只看名字。
!macro xingmangSessionName FIELD RESULT
  StrCpy ${RESULT} ""
  System::Call 'wtsapi32::WTSQuerySessionInformationW(p 0, i R1, i ${FIELD}, *p .R2, *i .R3) i .R0'
  ${If} $R0 == "1"
  ${AndIf} $R2 <> 0
    # Byte count includes the terminator. Reject truncated or ambiguous account names.
    ${If} $R3 > 2
    ${AndIf} $R3 <= 514
      System::Call 'kernel32::lstrcpynW(w .R4, p R2, i 257) p .R0'
      ${If} $R0 <> 0
        StrCpy $R5 '"\*?$\r$\n'
        System::Call 'shlwapi::StrPBrkW(w R4, w R5) p .R0'
        ${If} $R0 == "0"
          StrCpy ${RESULT} $R4
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Call 'wtsapi32::WTSFreeMemory(p R2)'
  ${EndIf}
!macroend

# 查询和关闭共用一份检查。快照里的名字只用来筛选候选项，不能据此决定关谁。
Var xingmangAppDirectory
Var xingmangAppState
Var xingmangAppAction

!macro xingmangScanApps ACTION
  StrCpy $xingmangAppAction "${ACTION}"
  !ifdef BUILD_UNINSTALLER
    Call un.xingmangScanApps
  !else
    Call xingmangScanApps
  !endif
!macroend

!macro xingmangCloseDesktopApp
  !insertmacro xingmangScanApps close
  Sleep 1000
!macroend

!macro xingmangRequireAppStopped
  !insertmacro xingmangScanApps find
  ${If} $xingmangAppState != "clear"
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认这份星芒已退出。请让正在使用它的人保存工作并退出星芒，再重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro xingmangRequireAppLocation ROOT
  ReadRegStr $R1 ${ROOT} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $xingmangAppDirectory == ""
  ${OrIf} $xingmangAppDirectory != $R1
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认旧版本的安装位置。请退出安装程序，重新打开后再试。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro xingmangAppFunctions PREFIX
  # $R9 是已核实路径的进程句柄。令牌里的会话和登录人都要和桌面相符。
  # 查不到或不相符都只报占用，不准关闭。$0 返回是否匹配。
  Function ${PREFIX}xingmangCheckDesktopOwner
    StrCpy $0 "no"
    ${If} $R1 <= 0
    ${OrIf} $R6 == ""
    ${OrIf} $R7 == ""
      Return
    ${EndIf}
    System::Call 'advapi32::OpenProcessToken(p R9, i 8, *p .r5) i .R0'
    ${If} $R0 = 0
      Return
    ${EndIf}
    System::Call 'advapi32::GetTokenInformation(p r5, i 12, *i .r2, i 4, *i .r3) i .R0'
    ${If} $R0 = 0
    ${OrIf} $2 <> $R1
      System::Call 'kernel32::CloseHandle(p r5)'
      Return
    ${EndIf}

    # TOKEN_USER contains a pointer into this buffer. Keep it alive through LookupAccountSid.
    System::Alloc 96
    Pop $6
    ${If} $6 = 0
      System::Call 'kernel32::CloseHandle(p r5)'
      Return
    ${EndIf}
    System::Call 'advapi32::GetTokenInformation(p r5, i 1, p r6, i 96, *i .r3) i .R0'
    System::Call 'kernel32::CloseHandle(p r5)'
    ${If} $R0 <> 0
      System::Call '*$6(p .r7)'
      System::Call 'advapi32::LookupAccountSidW(p 0, p r7, w .r8, *i ${NSIS_MAX_STRLEN}, w .r9, *i ${NSIS_MAX_STRLEN}, *i .r3) i .R0'
      ${If} $R0 <> 0
      ${AndIf} $3 = 1
        System::Call 'kernel32::CompareStringOrdinal(w r8, i -1, w R6, i -1, i 1) i .R0'
        System::Call 'kernel32::CompareStringOrdinal(w r9, i -1, w R7, i -1, i 1) i .r3'
        ${If} $R0 = 2
        ${AndIf} $3 = 2
          StrCpy $0 "yes"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Free $6
  FunctionEnd

  # $0 是进程号，$1 是快照中的程序名。只在客户确认后才申请关闭权限。
  # Query and terminate on the same handle. A second lookup by PID could refer to a different process.
  Function ${PREFIX}xingmangInspectApp
    ${If} $xingmangAppAction == "close"
      System::Call 'kernel32::OpenProcess(i 0x1001, i 0, i r0) p .R9'
    ${Else}
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r0) p .R9'
    ${EndIf}
    ${If} $R9 = 0
      StrCpy $xingmangAppState "unknown"
      Return
    ${EndIf}
    System::Call 'kernel32::QueryFullProcessImageNameW(p R9, i 0, w .r2, *i ${NSIS_MAX_STRLEN} r3) i .R0'
    ${If} $R0 = 0
    ${OrIf} $3 <= 0
    ${OrIf} $3 >= ${NSIS_MAX_STRLEN}
      StrCpy $xingmangAppState "unknown"
    ${Else}
      StrCpy $4 "$xingmangAppDirectory\$1"
      System::Call 'kernel32::CompareStringOrdinal(w r2, i -1, w r4, i -1, i 1) i .R0'
      ${If} $R0 = 0
        StrCpy $xingmangAppState "unknown"
      ${ElseIf} $R0 = 2
        Call ${PREFIX}xingmangCheckDesktopOwner
        ${If} $0 != "yes"
          StrCpy $xingmangAppState "busy"
        ${ElseIf} $xingmangAppAction == "close"
          System::Call 'kernel32::TerminateProcess(p R9, i 1) i .R0'
        ${ElseIf} $xingmangAppState == "clear"
          StrCpy $xingmangAppState "running"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p R9)'
  FunctionEnd

  Function ${PREFIX}xingmangScanApps
    System::Store "s"
    StrCpy $xingmangAppState "unknown"
    StrCpy $R0 $xingmangAppDirectory 2 1
    StrLen $R1 $xingmangAppDirectory
    # Reserve space for the separator and the complete image name, including the terminator.
    IntOp $R1 $R1 + 261
    ${If} $R0 == ":\"
    ${AndIf} $R1 <= ${NSIS_MAX_STRLEN}
      StrCpy $R6 ""
      StrCpy $R7 ""
      System::Call 'kernel32::GetCurrentProcessId() i .R8'
      System::Call 'kernel32::ProcessIdToSessionId(i R8, *i .R1) i .R0'
      ${If} $R0 == "1"
      ${AndIf} $R1 > 0
        !insertmacro xingmangSessionName 5 $R6
        !insertmacro xingmangSessionName 7 $R7
      ${EndIf}
      System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R2'
      ${If} $R2 <> -1
        # PROCESSENTRY32W in the 32-bit NSIS stub: 9 DWORDs including the pointer, plus 260 WCHARs.
        System::Call '*(i 556, i, i, p, i, i, i, i, i, &w260) p .R3'
        ${If} $R3 <> 0
          StrCpy $xingmangAppState "clear"
          System::Call 'kernel32::Process32FirstW(p R2, p R3) i .R4 ?e'
          Pop $R5
          ${DoWhile} $R4 <> 0
            System::Call '*$R3(i, i, i .r0, p, i, i, i, i, i, &w260 .r1)'
            ${If} $0 <> $R8
              ${If} $1 == "${APP_EXECUTABLE_FILENAME}"
              ${OrIf} $1 == "星芒AI管理工具.exe"
                Call ${PREFIX}xingmangInspectApp
              ${EndIf}
            ${EndIf}
            System::Call 'kernel32::Process32NextW(p R2, p R3) i .R4 ?e'
            Pop $R5
          ${Loop}
          # ERROR_NO_MORE_FILES is the only successful end of enumeration.
          ${If} $R5 <> 18
            StrCpy $xingmangAppState "unknown"
          ${EndIf}
          System::Free $R3
        ${EndIf}
        System::Call 'kernel32::CloseHandle(p R2)'
      ${EndIf}
    ${EndIf}
    System::Store "l"
  FunctionEnd

  Function ${PREFIX}xingmangConfirmAppExit
    !insertmacro xingmangScanApps find
    ${If} $xingmangAppState == "running"
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "这份星芒还在运行：$\r$\n$xingmangAppDirectory$\r$\n请先保存工作。点「确定」会强制关闭你在本次登录中打开的这份星芒，未保存的内容会丢失。" /SD IDCANCEL IDOK xingmangCloseConfirmed
      SetErrorLevel 2
      Quit
      xingmangCloseConfirmed:
      !ifndef BUILD_UNINSTALLER
        # 新位置是本次选定的。另一个位置必须仍是模板将要卸载的那一份。
        ${If} $xingmangAppDirectory != $INSTDIR
          ${If} $xingmangAppDirectory == $xingmangShellAppDirectory
            !insertmacro xingmangRequireAppLocation SHELL_CONTEXT
          ${Else}
            !insertmacro xingmangRequireAppLocation HKCU
          ${EndIf}
        ${EndIf}
      !endif
      !insertmacro xingmangCloseDesktopApp
    ${EndIf}
    !insertmacro xingmangRequireAppStopped
  FunctionEnd
!macroend

# 换目录安装时，新位置和模板即将卸载的旧位置分别核对、分别确认。
# 卸载程序只管自己的 $INSTDIR，静默卸载时此处早于 initMultiUser。
!macro customCheckAppRunning
  ${If} ${isUpdated}
    Sleep 1300
  ${EndIf}
  StrCpy $xingmangAppDirectory $INSTDIR
  !ifdef BUILD_UNINSTALLER
    Call un.xingmangConfirmAppExit
  !else
    Call xingmangConfirmAppExit
    ${If} $xingmangShellAppDirectory != ""
    ${AndIf} $xingmangShellAppDirectory != $INSTDIR
      StrCpy $xingmangAppDirectory $xingmangShellAppDirectory
      Call xingmangConfirmAppExit
    ${EndIf}
    ${If} $installMode == "all"
    ${AndIf} $xingmangUserAppDirectory != ""
    ${AndIf} $xingmangUserAppDirectory != $INSTDIR
    ${AndIf} $xingmangUserAppDirectory != $xingmangShellAppDirectory
      StrCpy $xingmangAppDirectory $xingmangUserAppDirectory
      Call xingmangConfirmAppExit
    ${EndIf}
  !endif
!macroend

# 与 uninstall-cleanup.ts 的 recordStatusBits 对齐。只列固定类别，不显示账号或文件名。
!macro xingmangListRemainingRecord BIT CATEGORY
  IntOp $R1 $R0 & ${BIT}
  ${If} $R1 != 0
    StrCpy $R2 "$R2$\r$\n· ${CATEGORY}"
  ${EndIf}
!macroend

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    !insertmacro xingmangAppFunctions ""
    !ifdef INSTALL_MODE_PER_ALL_USERS
      !include "installer-relocation.nsh"
    !endif
    !ifdef allowToChangeInstallationDirectory
      # 目录页点"下一步"时校验。返回即放行，Abort 则停在当前页让用户重选。
      Function xingmangVerifyInstallDirectory
        # electron-builder 自己的 instFilesPre 会给不含产品名的目录再补一层
        # 子目录，而它在这个回调之后才跑。所以这里必须按同一条规则先算出真正
        # 会被写入的目录，否则用户选 D:\Downloads 会被误判成"装进非空目录"。
        StrCpy $R0 $INSTDIR
        ${StrContains} $R1 "${APP_FILENAME}" $INSTDIR
        ${If} $R1 == ""
          StrCpy $R0 "$INSTDIR\${APP_FILENAME}"
        ${EndIf}

        # 本程序自己的旧版本：升级覆盖必须照常可行，所以先认安装标记。
        # 老版本（0.2.19–0.2.27）在磁盘上是当时发布的文件名，1.0 改名后覆盖老版本目录时也要放行。
        ${If} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
        ${OrIf} ${FileExists} "$R0\${UNINSTALL_FILENAME}"
        ${OrIf} ${FileExists} "$R0\星芒AI管理工具.exe"
        ${OrIf} ${FileExists} "$R0\Uninstall 星芒AI管理工具.exe"
          !ifdef INSTALL_MODE_PER_ALL_USERS
            Push $R0
            Call xingmangLockInstallDirectory
          !endif
          Return
        ${EndIf}

        # 目录不存在时 FindFirst 直接返回空，等同于空目录，不必先判存在。
        StrCpy $R2 "0"
        FindFirst $R3 $R4 "$R0\*.*"
        xingmangScanLoop:
          StrCmp $R4 "" xingmangScanDone
          StrCmp $R4 "." xingmangScanNext
          StrCmp $R4 ".." xingmangScanNext
          StrCpy $R2 "1"
          Goto xingmangScanDone
        xingmangScanNext:
          FindNext $R3 $R4
          Goto xingmangScanLoop
        xingmangScanDone:
        FindClose $R3

        ${If} $R2 == "1"
          MessageBox MB_OK|MB_ICONEXCLAMATION "这个目录里已经有别的文件：$\r$\n$R0$\r$\n$\r$\n卸载时可能连它们一起删掉，所以不能装在这里。请换一个空目录，或者选它的上一级目录，让安装程序自己新建一个。" /SD IDOK
          Abort
        ${EndIf}

        !ifdef INSTALL_MODE_PER_ALL_USERS
          # 目录页后面紧接着就是安装页，这里就是定下来的那一刻。现在就把目录建好、收紧，
          # 不留到模板解压时再建：那样从建好到 customInstall 之间，解压出来的文件谁都能换。
          CreateDirectory "$R0"
          Push $R0
          Call xingmangLockInstallDirectory
        !endif
      FunctionEnd
    !endif

    !ifdef INSTALL_MODE_PER_ALL_USERS
      # 把一个目录的权限改成 XINGMANG_INSTALL_DIRECTORY_SDDL（为什么见那里）。入栈目录的完整路径。
      # Program Files 下面本来就只有管理员能改，不动。
      #
      # 这一步在提权的安装程序里执行，目录却可能在别人写得进去的地方，所以照
      # un.xingmangDeleteFallbackShortcut 的办法：先不跟链接地打开它，确认打开的就是这个
      # 路径上的那个真目录（路径里没有哪一段被联接、符号链接转到别处，它自己也不是链接），
      # 再经同一个句柄改权限，核对完再换也没用。打开时不许别人同时删、改名，拿着句柄期间
      # 这个目录挪不走。哪一条不对都不改，照现在的样子装下去：没改成总比改错了地方好。
      #
      # 网络位置不改：那上面的 Administrators、Users 是服务器自己的组，改了以后这台电脑的
      # 管理员可能反倒升级不了。FAT32、exFAT 这类没有权限的盘改不了，SetSecurityInfo
      # 报错，同样照原样装下去。
      #
      # 改的时候里面已有的文件跟着换成继承来的新权限（SetSecurityInfo 自己会往下传），
      # 升级时旧版本的卸载程序、主程序在模板执行它们之前就已经换不掉了。
      Function xingmangLockInstallDirectory
        Exch $R0
        Push $R1
        Push $R2
        Push $R3
        Push $R4
        Push $R5
        Push $R6
        Push $R7
        # 只认「盘符:\」开头的本机路径。
        StrCpy $R1 $R0 2 1
        ${If} $R1 == ":\"
          StrLen $R1 "$PROGRAMFILES64\"
          StrCpy $R2 $R0 $R1
          StrLen $R1 "$PROGRAMFILES32\"
          StrCpy $R3 $R0 $R1
          ${If} $R2 != "$PROGRAMFILES64\"
          ${AndIf} $R3 != "$PROGRAMFILES32\"
            # READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES；别人可以同时读、写，
            # 不能同时删、改名；OPEN_EXISTING；FILE_FLAG_BACKUP_SEMANTICS（打开目录要它）|
            # FILE_FLAG_OPEN_REPARSE_POINT（路径最后一段是链接时打开的是链接本身）。
            System::Call 'kernel32::CreateFileW(w R0, i 0xE0080, i 3, p 0, i 3, i 0x2200000, p 0) p .R1'
            ${If} $R1 <> -1
              # 系统给的是 \\?\D:\...，要改的路径按同样的写法拼出来再比。
              System::Call 'kernel32::GetFinalPathNameByHandleW(p R1, w .R2, i ${NSIS_MAX_STRLEN}, i 0) i .R3'
              ${If} $R3 > 0
              ${AndIf} $R3 < ${NSIS_MAX_STRLEN}
              ${AndIf} $R2 == "\\?\$R0"
                # FILE_ATTRIBUTE_TAG_INFO：得是文件夹（0x10），不能是重解析点（0x400）。
                System::Call '*(i, i) p .R2'
                System::Call 'kernel32::GetFileInformationByHandleEx(p R1, i 9, p R2, i 8) i .R3'
                System::Call '*$R2(i .R4, i .R5)'
                System::Free $R2
                IntOp $R5 $R4 & 0x10
                IntOp $R4 $R4 & 0x400
                ${If} $R3 <> 0
                ${AndIf} $R5 <> 0
                ${AndIf} $R4 = 0
                  # SDDL_REVISION_1。拿到的是一整块，属主和 DACL 都指在里面，用完 LocalFree。
                  # 权限串先放进寄存器再传：里面的括号、分号不进 System::Call 的参数串。
                  StrCpy $R6 "${XINGMANG_INSTALL_DIRECTORY_SDDL}"
                  System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w R6, i 1, *p .R2, p 0) i .R3'
                  ${If} $R3 <> 0
                    System::Call 'advapi32::GetSecurityDescriptorOwner(p R2, *p .R4, *i .R7) i .R3'
                    System::Call 'advapi32::GetSecurityDescriptorDacl(p R2, *i .R7, *p .R5, *i .R7) i .R6'
                    ${If} $R3 <> 0
                    ${AndIf} $R6 <> 0
                      # SE_FILE_OBJECT；OWNER | DACL | PROTECTED_DACL（不再继承上级目录）。
                      System::Call 'advapi32::SetSecurityInfo(p R1, i 1, i 0x80000005, p R4, p 0, p R5, p 0) i'
                    ${EndIf}
                    System::Call 'kernel32::LocalFree(p R2) p'
                  ${EndIf}
                ${EndIf}
              ${EndIf}
              System::Call 'kernel32::CloseHandle(p R1)'
            ${EndIf}
          ${EndIf}
        ${EndIf}
        Pop $R7
        Pop $R6
        Pop $R5
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Pop $R0
      FunctionEnd
    !endif

    # 入栈一个顶层条目的名字，出栈 "1" 表示它是这个安装包自己的东西，否则 "0"：安装包带的
    # （XINGMANG_PACKAGE_ENTRIES），或者模板解压完写进去的卸载程序（和它的图标）。比较不分
    # 大小写（StrContains 里用的是 StrCmp），跟 Windows 认文件名一样。
    Function xingmangIsPackageEntry
      Exch $R0
      Push $R1
      ${StrContains} $R1 "|$R0|" "${XINGMANG_PACKAGE_ENTRIES}"
      ${If} $R1 != ""
      ${OrIf} $R0 == "${UNINSTALL_FILENAME}"
        StrCpy $R0 "1"
      !ifdef UNINSTALLER_ICON
      ${ElseIf} $R0 == "uninstallerIcon.ico"
        StrCpy $R0 "1"
      !endif
      ${Else}
        StrCpy $R0 "0"
      ${EndIf}
      Pop $R1
      Exch $R0
    FunctionEnd

    # 安装收尾时把安装目录里属于这个安装包的顶层条目记成清单，卸载、下一次升级只动这些。
    #
    # 只记 xingmangIsPackageEntry 认得的，不再把目录里看到的都记上：客户或管理员自己放进安装
    # 目录的文件，升级时旧卸载程序本来就不动，这里要是又把它记成软件文件，下一次升级、卸载就会
    # 当成我们的挪走删掉（11-18 复核 D05）。
    Function xingmangRecordInstalledEntries
      DeleteRegKey SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}"
      StrCpy $R2 0
      StrCpy $R5 "ok"
      FindFirst $R3 $R4 "$INSTDIR\*.*"
      xingmangRecordLoop:
        StrCmp $R4 "" xingmangRecordDone
        StrCmp $R4 "." xingmangRecordNext
        StrCmp $R4 ".." xingmangRecordNext
        Push $R4
        Call xingmangIsPackageEntry
        Pop $R6
        StrCmp $R6 "1" 0 xingmangRecordNext
        ClearErrors
        WriteRegStr SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}" "$R2" "$R4"
        ${If} ${Errors}
          StrCpy $R5 "failed"
          Goto xingmangRecordDone
        ${EndIf}
        IntOp $R2 $R2 + 1
      xingmangRecordNext:
        FindNext $R3 $R4
        Goto xingmangRecordLoop
      xingmangRecordDone:
      FindClose $R3
      # Count 最后写。缺少它时，升级和卸载都会在动文件前停止。
      ${If} $R5 == "ok"
        WriteRegDWORD SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Format" ${XINGMANG_INSTALLED_ENTRIES_FORMAT}
        WriteRegDWORD SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Count" $R2
      ${EndIf}
    FunctionEnd

    # 旧版本的卸载程序还是没把旧文件挪开时（退出码不是 0），模板只弹一句英文「Failed to uninstall
    # old application files. Please try running the installer again.: 2」就退出：客户看不懂，也没有
    # 下一步。这里换成中文说清楚，给「重试」。静默时模板已试过多次，再失败就取消，不能无限重试。
    # 走到这里旧卸载程序已经把挪开的放回去了，旧版本原样能用；点「取消」跟模板一样以 2 退出。
    #
    # 旧卸载程序根本没起来（文件没了、被策略拦了）时跟模板一样，当没有旧版本，照常装。
    Function xingmangHandleOldUninstallResult
      xingmangOldUninstallCheck:
        ${If} ${Errors}
          !ifdef INSTALL_MODE_PER_ALL_USERS
            ${If} $xingmangUninstallRoot != "HKEY_CURRENT_USER"
              StrCpy $xingmangPreviousDirectory ""
            ${EndIf}
          !endif
          DetailPrint "旧版本的卸载程序没能启动。"
          Return
        ${EndIf}
        ${If} $R0 == 0
          Return
        ${EndIf}
        DetailPrint "旧版本的卸载程序没能挪开旧文件。"
        DetailPrint "（排查用代码：$R0）"
        ${If} $xingmangUninstallRoot == "HKEY_CURRENT_USER"
          StrCpy $R1 $xingmangUserAppDirectory
        ${Else}
          StrCpy $R1 $xingmangShellAppDirectory
        ${EndIf}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "新版本这次没装上：旧版本的文件被别的程序占着，挪不走。旧版本没动，照样能用。$\r$\n$\r$\n请先保存工作。点「重试」会强制关闭你在本次登录中从以下位置打开的星芒，再装一次。$\r$\n$R1$\r$\n$\r$\n如果其他人也在用星芒，请等他们保存工作并退出后再试。" /SD IDCANCEL IDRETRY xingmangOldUninstallRetry
        SetErrorLevel 2
        Quit
      xingmangOldUninstallRetry:
        # 只读这次失败的那份记录。安装位置自清单核对后变了就停，不改用新位置。
        StrCpy $xingmangAppDirectory $R1
        ${If} $xingmangUninstallRoot == "HKEY_CURRENT_USER"
          !insertmacro xingmangRequireAppLocation HKCU
        ${Else}
          !insertmacro xingmangRequireAppLocation SHELL_CONTEXT
        ${EndIf}
        !insertmacro xingmangCloseDesktopApp
        !insertmacro xingmangRequireAppStopped
        Push $xingmangUninstallRoot
        Call uninstallOldVersion
        Goto xingmangOldUninstallCheck
    FunctionEnd
  !endif

  !ifdef BUILD_UNINSTALLER
    !insertmacro xingmangAppFunctions "un."
    # 把一个顶层条目挪进 $PLUGINSDIR\old-install（升级路径专用）。
    # 入栈 "\条目名"，出栈 0 表示成功，否则是挪不动的那个文件的完整路径。
    # 清单里有、目录里已经没了的算成功：没有东西要挪，当成挪不动的话以后每次升级都卡在这一项。
    Function un.xingmangMoveAside
      Exch $R0
      Push $R1
      ${IfNot} ${FileExists} "$INSTDIR$R0"
        StrCpy $R1 0
      ${ElseIf} ${FileExists} "$INSTDIR$R0\*.*"
        # 目录不能整个改名：里面只要有一个文件被占用就会失败，所以按上游
        # 的办法逐个文件改名（正在运行的 exe/dll 是允许改名的）。
        CreateDirectory "$PLUGINSDIR\old-install$R0"
        Push "$R0"
        Call un.atomicRMDir
        Pop $R1
      ${Else}
        ClearErrors
        Rename "$INSTDIR$R0" "$PLUGINSDIR\old-install$R0"
        ${If} ${Errors}
          StrCpy $R1 "$INSTDIR$R0"
        ${Else}
          StrCpy $R1 0
        ${EndIf}
        # 卸载程序挪不动自己不算失败，和上游一致。
        ${If} $R0 == "\${UNINSTALL_FILENAME}"
          StrCpy $R1 0
        ${EndIf}
      ${EndIf}
      StrCpy $R0 $R1
      Pop $R1
      Exch $R0
    FunctionEnd

    # 开着加速时卸载：本程序被强制结束时，
    # 辅助进程来不及把系统代理改回去，系统代理就一直指着本机一个没人监听的端口，
    # 整台电脑上不了网；开机项也会一直指着一个删掉了的 exe。
    #
    # 这两件事都交给程序自己做：它认得自己的恢复记录，只在系统代理仍是加速写进去
    # 的那一份时才还原，用户或别的软件后来改过的代理原样不动。这里只负责在删文件
    # 之前把它拉起来、等它结束。exe 在安装目录里，是这次卸载自己装的那一个，不查
    # PATH；参数是固定字面量，没有任何外部输入拼进命令行。
    #
    # 勾了清除登录记录就要让用户知道清理结果，不能只写折叠的详情。提示不拦卸载，静默卸载不等人点。
    #
    # 普通账号卸载时要输别的管理员的密码，这一支就以那个管理员的身份运行，看到的
    # 当前用户注册表和数据目录都是那个管理员的。程序自己会认出这种情况，什么都不清、
    # 以 32 退出（uninstall-cleanup.ts 的 otherAccount，#498）：别人的东西不该动。
    Function un.xingmangUninstallCleanup
      ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${If} $xingmangClearLogin == "1"
          DetailPrint "找不到星芒程序，登录记录未清除。"
          MessageBox MB_OK|MB_ICONEXCLAMATION "找不到星芒程序，登录记录未清除。请用原来的电脑账号重新安装星芒，再卸载并勾选清除。" /SD IDOK
        ${EndIf}
        Return
      ${EndIf}
      Push $R0
      DetailPrint "正在还原系统代理，移除开机启动项，并收回写进 AI 工具里的提醒设置。"
      ClearErrors
      ${If} $xingmangClearLogin == "1"
        DetailPrint "正在清除登录记录。"
        ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" ${XINGMANG_RECORD_STATUS_ARGUMENT} ${XINGMANG_UNINSTALL_CLEANUP_ARGUMENT} ${XINGMANG_CLEAR_LOGIN_ARGUMENT}' $R0
      ${Else}
        ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" ${XINGMANG_UNINSTALL_CLEANUP_ARGUMENT}' $R0
      ${EndIf}
      ${If} ${Errors}
        DetailPrint "清理程序没能启动，卸载将继续。"
        ${If} $xingmangClearLogin == "1"
          MessageBox MB_OK|MB_ICONEXCLAMATION "清理程序没能启动，登录记录未清除。请用原来的电脑账号重新安装星芒，再卸载并勾选清除。" /SD IDOK
        ${EndIf}
      ${ElseIf} $R0 == 32
        DetailPrint "这次是用另一个管理员账号卸载的，原来那个账号的开机启动项、登录记录和工具里的提醒设置都没有动。"
        ${If} $xingmangClearLogin == "1"
          MessageBox MB_OK|MB_ICONEXCLAMATION "这次使用了另一个管理员账号，原账号的登录记录没有清除。请先不要把电脑交给别人。请回到原账号重新安装星芒并清除记录，或联系客服。" /SD IDOK
        ${EndIf}
      ${ElseIf} $xingmangClearLogin == "1"
        Push $R1
        Push $R2
        StrCpy $R2 ""
        # 65536 是清理结束标记。只有它和代理 (1)、开机项 (2)、超时 (4)、工具提醒 (64)
        # 才能确定登录清理没有报错。普通的进程退出码可能恰好也是 0 或 1。
        IntOp $R1 $R0 & 71
        IntOp $R1 $R1 | 65536
        ${If} $R0 == $R1
          ${If} $R0 != 65536
            StrCpy $R2 "登录记录清理未报错。开机启动、工具提醒或系统代理有未清理的项目，请查看卸载详情或联系客服。"
          ${EndIf}
        ${Else}
          # 分类回执还必须带登录清理失败位 (16)，允许上面的 71 和分类位 (128 到 8192)。
          IntOp $R1 $R0 & 16327
          IntOp $R1 $R1 | 65552
          ${If} $R0 == $R1
            !insertmacro xingmangListRemainingRecord 128 "星芒账号和密码"
            !insertmacro xingmangListRemainingRecord 256 "手机遥控记录"
            !insertmacro xingmangListRemainingRecord 512 "开票登录记录"
            !insertmacro xingmangListRemainingRecord 1024 "邮件汇报"
            !insertmacro xingmangListRemainingRecord 2048 "内置画图技能的登录信息"
            !insertmacro xingmangListRemainingRecord 4096 "DeepSeek 账号记录"
            IntOp $R1 $R0 & 8192
            ${If} $R1 != 0
              StrCpy $R2 "$R2$\r$\n无法确认是否为原来的电脑账号，已保留开票登录记录、邮件汇报、内置画图技能的登录信息和 DeepSeek 账号记录。"
            ${EndIf}
            StrCpy $R2 "登录记录未全部清除。$R2"
          ${Else}
            StrCpy $R2 "清理程序可能提前退出，无法确认登录记录是否已清除。开机启动等项目也可能未清理。"
          ${EndIf}
          StrCpy $R2 "$R2$\r$\n请先不要把电脑交给别人。请关闭其他程序，用原来的电脑账号重新安装星芒，再卸载并勾选清除。如仍未清除，请联系客服。"
        ${EndIf}
        ${If} $R2 != ""
          DetailPrint "卸载提示　$R2"
          DetailPrint "（排查用代码：$R0）"
          MessageBox MB_OK|MB_ICONEXCLAMATION "$R2" /SD IDOK
        ${EndIf}
        Pop $R2
        Pop $R1
      ${ElseIf} $R0 != 0
        DetailPrint "有几项没清掉，不影响卸载。"
        DetailPrint "（排查用代码：$R0）"
      ${EndIf}
      Pop $R0
    FunctionEnd

    !ifdef DO_NOT_CREATE_DESKTOP_SHORTCUT & DO_NOT_CREATE_START_MENU_SHORTCUT
      # 两种图标都不建就没有要删的，下面这个函数没人调用，makensis -WX 会报错。
    !else
      # 删一个补建的图标，入栈它的完整路径。
      #
      # 卸载程序是提权跑的，这两个图标却在当前用户自己就能改的地方：用户这边的程序
      # 可以把桌面、开始菜单换成联接，或者在这个名字上放一个符号链接，让提权的删除
      # 落到别的文件上。所以不用 Delete，而是先不跟链接地打开它，确认打开的就是这个
      # 路径上的那个文件（路径里没有哪一段被联接、符号链接转到别处），它不是文件夹、
      # 也不是指向别处的链接，再经同一个句柄删掉：删的就是核对过的那一个，核对完再
      # 换也没用。哪一条不对都不删，留一个点不开的图标总比删错东西好。硬链接不用管，
      # 删掉的只是这一个名字，内容在别的名字上原样还在。
      Function un.xingmangDeleteFallbackShortcut
        Exch $R0
        Push $R1
        Push $R2
        Push $R3
        Push $R4
        Push $R5
        Push $R6
        StrCpy $R6 "0"
        # DELETE | FILE_READ_ATTRIBUTES，读、写、删都允许别人同时打开，OPEN_EXISTING，
        # FILE_FLAG_OPEN_REPARSE_POINT：路径最后一段是链接时打开的是链接本身。
        System::Call 'kernel32::CreateFileW(w R0, i 0x10080, i 7, p 0, i 3, i 0x200000, p 0) p .R1'
        ${If} $R1 <> -1
          # 系统给的是 \\?\C:\... 或 \\?\UNC\服务器\共享\...，要删的路径按同样的写法拼出来再比。
          System::Call 'kernel32::GetFinalPathNameByHandleW(p R1, w .R2, i ${NSIS_MAX_STRLEN}, i 0) i .R3'
          StrCpy $R4 $R0 2
          ${If} $R4 == "\\"
            StrCpy $R4 $R0 "" 2
            StrCpy $R4 "\\?\UNC\$R4"
          ${Else}
            StrCpy $R4 "\\?\$R0"
          ${EndIf}
          ${If} $R3 > 0
          ${AndIf} $R3 < ${NSIS_MAX_STRLEN}
          ${AndIf} $R2 == $R4
            # FILE_ATTRIBUTE_TAG_INFO：属性，和重解析点的标记。
            System::Call '*(i, i) p .R2'
            System::Call 'kernel32::GetFileInformationByHandleEx(p R1, i 9, p R2, i 8) i .R3'
            System::Call '*$R2(i .R4, i .R5)'
            System::Free $R2
            ${If} $R3 <> 0
              StrCpy $R6 "1"
              # 文件夹不删。
              IntOp $R3 $R4 & 0x10
              ${If} $R3 <> 0
                StrCpy $R6 "0"
              ${EndIf}
              # 符号链接、联接这类指向别处的重解析点不删；OneDrive 占位符那类不指向别处的照删。
              IntOp $R3 $R4 & 0x400
              IntOp $R5 $R5 & 0x20000000
              ${If} $R3 <> 0
              ${AndIf} $R5 <> 0
                StrCpy $R6 "0"
              ${EndIf}
            ${EndIf}
            ${If} $R6 == "1"
              # FileDispositionInfo：句柄关掉时删除。
              System::Call 'kernel32::SetFileInformationByHandle(p R1, i 4, *i 1, i 4) i'
            ${EndIf}
          ${EndIf}
          System::Call 'kernel32::CloseHandle(p R1)'
        ${EndIf}
        Pop $R6
        Pop $R5
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Pop $R0
      FunctionEnd
    !endif

    # 公共桌面、公共开始菜单写不进去的电脑上，customInstall 把图标补建在执行安装的
    # 这个用户自己的桌面和开始菜单里。模板卸载时只删 setLinkVars 在「所有用户」
    # 上下文里算出的那两个，补建的这两个没人删：卸完留着点不开的图标；以后重装到
    # 别的文件夹，customInstall 看见同名图标还在，也不再补。
    #
    # 所以这里删的就是补建时写的那几个固定路径：图标名是编译期常量，不用通配符，
    # 不带 /r，每一个都经 un.xingmangDeleteFallbackShortcut 核对过才删。只在真卸载时
    # 调（见 customUnInstall）：升级时新版不补图标，这时删了图标就真没了。普通账号输
    # 管理员密码安装、卸载时，补建和删除都落在那个管理员自己的桌面上。
    Function un.xingmangRemoveFallbackShortcuts
      # 按当前用户安装时，模板删的本来就是当前用户那两个；带 --keep-shortcuts 时
      # 跟模板一样一个都不删。
      ${If} $installMode != "all"
      ${OrIf} ${isKeepShortcuts}
        Return
      ${EndIf}
      SetShellVarContext current
      !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
        !insertmacro xingmangRemoveFallbackShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
      !endif
      !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
        !ifdef MENU_FILENAME
          !insertmacro xingmangRemoveFallbackShortcut "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
          # 不带 /r：文件夹里还有别的东西就留着。
          RMDir "$SMPROGRAMS\${MENU_FILENAME}"
        !else
          !insertmacro xingmangRemoveFallbackShortcut "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
        !endif
      !endif
      !insertmacro xingmangRestoreShellVarContext
    FunctionEnd

    # 卸载欢迎页上加一个勾选框。欢迎页正文标签占到 175u（MUI2 Welcome.nsh：从 45u
    # 起 130u 高），整页 193u 高，勾选框放在正文下面、页面底边之内。背景跟欢迎页
    # 一样是白的，不设就会是一块灰底。
    Function un.xingmangWelcomeShow
      ${NSD_CreateCheckbox} 120u 178u 195u 12u "同时清除登录记录"
      Pop $xingmangClearLoginCheckbox
      SetCtlColors $xingmangClearLoginCheckbox "" "${MUI_BGCOLOR}"
      # 从后一页点「上一步」回来，照上次的选择显示。
      ${If} $xingmangClearLogin == "1"
        ${NSD_Check} $xingmangClearLoginCheckbox
      ${EndIf}
    FunctionEnd

    Function un.xingmangWelcomeLeave
      Push $R0
      ${NSD_GetState} $xingmangClearLoginCheckbox $R0
      ${If} $R0 == ${BST_CHECKED}
        StrCpy $xingmangClearLogin "1"
      ${Else}
        StrCpy $xingmangClearLogin "0"
      ${EndIf}
      Pop $R0
    FunctionEnd

    Function un.xingmangRemoveInstalledFiles
      # 只用 customUnInstall 核验后的快照，不在删文件时重新读取注册表。
      ${If} ${isUpdated}
        CreateDirectory "$PLUGINSDIR\old-install"
      ${EndIf}

      # 先离开安装目录，否则它被当前进程占着删不掉。
      SetOutPath $TEMP

      StrCpy $R8 0
      ${DoWhile} $xingmangVerifiedEntries != ""
        !insertmacro xingmangTakePackageName $xingmangVerifiedEntries $R6
        ${If} ${isUpdated}
          Push "\$R6"
          Call un.xingmangMoveAside
          Pop $R7
          ${If} $R7 != 0
            DetailPrint "（排查用代码：$R7）"
            Push ""
            Call un.restoreFiles
            Pop $R7
            Abort "星芒AI管理工具还在运行，或文件被别的程序占用。请先退出软件（包括右下角托盘里的图标），再重新安装。"
          ${EndIf}
        ${Else}
          # 刚退出的星芒、正在扫描的杀毒软件会把文件多占一会儿。只删一次的话，卸载报成功，
          # 主程序却留在原处。删不掉就等等再删，所有文件合起来最多等 10 秒，
          # 一直占着的照旧留下。原地运行的卸载程序删不掉自己，不为它等。
          ${Do}
            ${If} ${FileExists} "$INSTDIR\$R6\*.*"
              # 子目录（resources、locales）整个是我们装的，可以递归删。
              RMDir /r "$INSTDIR\$R6"
            ${Else}
              Delete "$INSTDIR\$R6"
            ${EndIf}
            ${IfNot} ${FileExists} "$INSTDIR\$R6"
            ${OrIf} "$INSTDIR\$R6" == $EXEPATH
            ${OrIf} $R8 >= 40
              ${ExitDo}
            ${EndIf}
            IntOp $R8 $R8 + 1
            Sleep 250
          ${Loop}
        ${EndIf}
      ${Loop}

      # 不带 /r：目录里还剩着不是我们装的东西就原样留着。
      RMDir "$INSTDIR"
    FunctionEnd
  !endif
!macroend

# ---------------------------------------------------------------------------
# 系统版本守卫。
#
# electron-builder 模板自己的 check64BitAndSetRegView 只拦 Vista 及更早的系统
# 和 32 位 Windows（后者有模板自带的中文提示），而 Electron 从 23 起就不再支持
# Windows 7 / 8 / 8.1。不拦的话，这些机器能把程序完整装上，双击却打不开，也没有
# 任何提示——付费用户只会以为软件坏了。
#
# Windows 10 ARM64 同理：它只能仿真 32 位 x86，仿真不了 x64，而我们只出 x64 包。
# 32 位的 NSIS 安装程序在那上面照样跑得起来，模板的 RunningX64 也会放行
# （IsWow64Process 在 ARM64 上同样返回真）。x64 仿真从 Windows 11（build 22000）
# 才有。
#
# customInit 在模板的 .onInit 里排在 check64BitAndSetRegView、单实例检查和
# initMultiUser 之后；这三步只读注册表、建互斥量，什么都不写。这里 Quit 之后
# 安装界面不会出现，不会写任何文件或注册表。perMachine 安装的清单要求管理员
# 权限，所以 UAC 弹窗会在这句提示之前出现，这是清单层面的事，脚本管不到。
#
# AtLeastWin10 靠 GetVersionEx，未在清单里声明支持 Windows 10 时会被系统谎报成
# 8.x；makensis 默认的 ManifestSupportedOS 是 all，包含 Windows 10 的 GUID，
# electron-builder 也没有覆盖它，所以这里拿到的是真实版本。

# check64BitAndSetRegView 自带的两个旧系统提示没有 /SD。静默安装先于它退出，
# 手动安装照常看原来的提示。构建卸载器时的 .onInit 只生成文件，不在这里拦。
!macro preInit
  !ifndef BUILD_UNINSTALLER
    ${If} ${Silent}
      ${IfNot} ${AtLeastWin10}
      ${OrIfNot} ${RunningX64}
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  !endif
!macroend

# /SD IDOK：静默安装（/S）时不弹框、直接按"确定"走，免得挂住。
!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "星芒AI管理工具需要 Windows 10 或更新的系统。$\r$\n$\r$\n这台电脑的系统版本太旧，装上也打不开，所以这次没有安装任何东西。" /SD IDOK
    Quit
  ${EndIf}
  ${If} ${IsNativeARM64}
  ${AndIfNot} ${AtLeastBuild} 22000
    MessageBox MB_OK|MB_ICONSTOP "星芒AI管理工具在这台电脑上需要 Windows 11 才能运行（ARM 处理器的 Windows 10 不支持）。$\r$\n$\r$\n这次没有安装任何东西。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro xingmangProtectAppData
  !insertmacro xingmangCheckPreviousInstall SHELL_CONTEXT
  ${If} $installMode == "all"
    !insertmacro xingmangCheckPreviousInstall HKCU
  ${EndIf}
  !ifdef INSTALL_MODE_PER_ALL_USERS
    # 走到这里 $INSTDIR 已经是注册表里记的旧安装位置，或者命令行 /D= 给的位置（更新器
    # 拉起的升级、静默安装都是这两种；/D= 的目录 .onInit 一开头已经建好）。赶在模板执行
    # 旧的卸载程序、解压新文件之前把它收紧，见 xingmangLockInstallDirectory。目录不存在
    # 就什么也不做，有界面的安装在目录页定下来时再收紧。
    Push $INSTDIR
    Call xingmangLockInstallDirectory
  !endif
!macroend

# 模板跑完旧版本的卸载程序后在这里看结果（installUtil.nsh 的 handleUninstallResult）；定义了这个宏，
# 模板自己那句英文提示就不再出现，见 xingmangHandleOldUninstallResult。
!macro customUnInstallCheck
  StrCpy $xingmangUninstallRoot "SHELL_CONTEXT"
  Call xingmangHandleOldUninstallResult
!macroend

# 全机安装还会单独卸载以前按用户装的那一份，失败时不能退回到模板无默认回答的提示。
!macro customUnInstallCheckCurrentUser
  StrCpy $xingmangUninstallRoot "HKEY_CURRENT_USER"
  Call xingmangHandleOldUninstallResult
!macroend

# electron-builder 的卸载界面第一页是 MUI_UNPAGE_WELCOME；定义了这个宏就由这里
# 插入那一页，只多挂两个回调：显示时加勾选框，离开时记下勾没勾。
!macro customUnWelcomePage
  !define MUI_WELCOMEPAGE_TEXT "请先关闭星芒。点击“卸载”开始。$\r$\n$\r$\n下方选项默认不勾选。勾选后会清除本机保存的账号和密码、开票登录、内置画图技能的密钥、手机遥控记录、邮件汇报和 DeepSeek 账号记录。$\r$\n$\r$\n对话和作品会保留。其他工具的配置和密钥不会清除。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.xingmangWelcomeShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.xingmangWelcomeLeave
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

# 在模板的 un.onInit 最后执行。静默卸载（/S）不显示欢迎页，想清登录记录只能从
# 命令行说；客服远程协助和 CI 冒烟都走这条。
!macro customUnInit
  !insertmacro xingmangProtectAppData
  Push $R0
  Push $R1
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "${XINGMANG_CLEAR_LOGIN_ARGUMENT}" $R1
  ${IfNot} ${Errors}
    StrCpy $xingmangClearLogin "1"
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

# 卸载时删一个补建的图标。跟模板删公共图标一样先 WinShell::UninstShortcut；删本身
# 交给 un.xingmangDeleteFallbackShortcut，为什么不直接 Delete 见那里。
!macro xingmangRemoveFallbackShortcut LinkPath
  WinShell::UninstShortcut "${LinkPath}"
  Push "${LinkPath}"
  Call un.xingmangDeleteFallbackShortcut
!macroend

# 卸载区段里，这个宏在 CHECK_APP_RUNNING 已经结束掉程序之后、删文件之前执行。
# 升级安装也会以 --updated 跑一遍旧版的卸载程序：那时不能删开机项（用户的开关
# 会被悄悄关掉），也不必动代理（新版启动时会自己恢复），补建的图标也得留着
# （新版不会再补），所以只在真正卸载时做。
!macro customUnInstall
  ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R0 == ""
  ${OrIf} $R0 != $INSTDIR
    !insertmacro xingmangRejectUnsafeManifest
  ${EndIf}
  !insertmacro xingmangRequireInstalledEntries SHELL_CONTEXT
  ${IfNot} ${isUpdated}
    Call un.xingmangUninstallCleanup
    Call un.xingmangRemoveFallbackShortcuts
  ${EndIf}
!macroend

# electron-builder 默认的"删除已安装文件"这一步是 `RMDir /r $INSTDIR`。
# 定义了这个宏就整段替换掉它。
!macro customRemoveFiles
  Call un.xingmangRemoveInstalledFiles
!macroend

# ---------------------------------------------------------------------------
# 安装完成后的兜底：确保桌面和开始菜单里确实有一个能点的快捷方式。
#
# Why this exists. electron-builder 自己的 addDesktopLink /
# addStartMenuLink 有两条会一声不吭跳过的路径，客户机上都撞得到：
#
#   1. 由应用内更新器拉起的安装带着 --updated，keepShortcuts 会变成 "true"，
#      整个建快捷方式的分支直接不执行。这本意是"用户删掉的别给他复活"，代价
#      是第一次安装没建成的机器，之后升多少次版桌面都一直是空的。
#   2. perMachine 安装时 SHELL_CONTEXT 指向公共桌面 C:\Users\Public\Desktop。
#      这一次 CreateShortCut 失败（组策略禁止写公共桌面、或者国内客户机上常见
#      的安全软件拦截安装程序建图标），安装程序不检查返回值，界面照样显示
#      安装成功，用户桌面上什么都没有。
#
# 所以补建只做加法：缺了才补，补不上公共桌面就退回执行安装的这个用户自己的
# 桌面。换目录时单独核对旧的开始菜单入口和桌面图标，见 xingmangFinishRelocation。补建本身不会
# 把用户自己挪过位置或改过名字的那一个删掉。更新器拉起的静默安装不走这里，
# 用户主动删掉的图标不会被复活。补到当前用户那里的图标，模板卸载时不管，由
# un.xingmangRemoveFallbackShortcuts 按同样的路径删掉，两边要一起改。
#
# 补图标的宏只建不删。收掉重复入口在补建结束后单独核对，见 xingmangRemoveDuplicateStartMenu。

!macro xingmangCreateShortcutIfMissing LinkPath
  ${IfNot} ${FileExists} "${LinkPath}"
    ClearErrors
    !ifdef APP_DESCRIPTION
      CreateShortCut "${LinkPath}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    !else
      CreateShortCut "${LinkPath}" "$appExe" "" "$appExe" 0
    !endif
    # 跟模板的 addStartMenuLink 一致。只标记这次成功补建的公共入口，
    # 不给已有文件或个人目录里的快捷方式补写属性。
    !if "${LinkPath}" == "$newStartMenuLink"
      ${IfNot} ${Errors}
      ${AndIf} $installMode == "all"
        WinShell::SetLnkAUMI "${LinkPath}" "${APP_ID}"
      ${EndIf}
    !endif
    ClearErrors
  ${EndIf}
!macroend

# SetShellVarContext current 会同时改掉 $DESKTOP / $SMPROGRAMS / $APPDATA，
# 所以每次切过去都要在同一个分支里切回来，别让后面的宏看到错的上下文。
!macro xingmangRestoreShellVarContext
  ${If} $installMode == "all"
    SetShellVarContext all
  ${Else}
    SetShellVarContext current
  ${EndIf}
!macroend

!macro customInstall
  !ifdef INSTALL_MODE_PER_ALL_USERS
    # customInit 和目录页已经收紧过一次。这里再来一次，兜住 $INSTDIR 在那之后又变了的情况：
    # 更新器拉起的有界面安装跳过目录页，模板的 instFilesPre 却可能给旧位置再补一层产品名。
    Push $INSTDIR
    Call xingmangLockInstallDirectory
    System::Store "S"
    Call xingmangFinishRelocation
    System::Store "L"
    ClearErrors
  !endif

  # 更新器拉起的安装（--updated）不补快捷方式：那条路径上"没有图标"最可能是
  # 用户自己删的，替他决定不合适。
  ${IfNot} ${isUpdated}
    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      ${IfNot} ${isNoDesktopShortcut}
        !insertmacro xingmangCreateShortcutIfMissing "$newDesktopLink"
        ${IfNot} ${FileExists} "$newDesktopLink"
          SetShellVarContext current
          !insertmacro xingmangCreateShortcutIfMissing "$DESKTOP\${SHORTCUT_NAME}.lnk"
          !insertmacro xingmangRestoreShellVarContext
        ${EndIf}
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
      ${EndIf}
    !endif

    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      !insertmacro createMenuDirectory
      !insertmacro xingmangCreateShortcutIfMissing "$newStartMenuLink"
      ${IfNot} ${FileExists} "$newStartMenuLink"
        SetShellVarContext current
        !ifdef MENU_FILENAME
          CreateDirectory "$SMPROGRAMS\${MENU_FILENAME}"
          ClearErrors
          !insertmacro xingmangCreateShortcutIfMissing "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
        !else
          !insertmacro xingmangCreateShortcutIfMissing "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
        !endif
        !insertmacro xingmangRestoreShellVarContext
      ${EndIf}
    !endif
  ${EndIf}

  # 原地覆盖和静默更新也核对。只收普通重复件，保留 Electron 另行登记通知的入口。
  # 不为此重建已经删掉的入口，也不调用会影响用户固定项的卸载逻辑。
  !ifdef INSTALL_MODE_PER_ALL_USERS
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      System::Store "S"
      StrCpy $9 $newStartMenuLink
      Call xingmangRemoveDuplicateStartMenu
      System::Store "L"
      ClearErrors
    !endif
  !endif

  # 每次安装都写：升级时旧卸载程序先把关联整个删掉，模板随后又写回不带引号的那条。
  WriteRegStr SHELL_CONTEXT "Software\Classes\${XINGMANG_CANVAS_PROGID}\shell\open\command" "" '"$appExe" "%1"'
  DeleteRegValue SHELL_CONTEXT "Software\Classes\${XINGMANG_CANVAS_PROGID}\shell\open" ""
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'

  # 升级安装也要记：清单跟着这一次实际装进去的文件走，只记安装包自己的。
  Call xingmangRecordInstalledEntries
!macroend
