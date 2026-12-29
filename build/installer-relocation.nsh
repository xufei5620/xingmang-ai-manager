# 只编进按整台电脑安装的安装程序，入口是 customInstall。此时模板已经跑完旧卸载器、
# 写好新程序和公共快捷方式，还没启动新程序。所有原生操作失败都跳过，不妨碍安装。
Function xingmangFinishRelocation
  ${If} $installMode != "all"
  ${OrIf} $xingmangPreviousDirectory == ""
  ${OrIf} $xingmangPreviousDirectory == $INSTDIR
    Return
  ${EndIf}

  # 旧程序已在卸载前核对过句柄。盘根、系统目录、共享位置和被截断的路径不处理。
  StrCpy $R0 $xingmangPreviousDirectory 2 1
  StrCpy $R1 $INSTDIR 2 1
  StrLen $R2 $xingmangPreviousDirectory
  StrLen $R4 $appExe
  ${If} $R0 != ":\"
  ${OrIf} $R1 != ":\"
  ${OrIf} $R2 <= 3
  ${OrIf} $xingmangPreviousDirectory == $PROGRAMFILES64
  ${OrIf} $xingmangPreviousDirectory == $PROGRAMFILES32
  ${OrIf} $xingmangPreviousDirectory == $WINDIR
  ${OrIf} $R4 >= 260
    Return
  ${EndIf}
  ${IfNot} ${FileExists} "$appExe"
  ${OrIf} ${FileExists} "$xingmangPreviousExe"
    Return
  ${EndIf}

  !ifdef DO_NOT_CREATE_DESKTOP_SHORTCUT & DO_NOT_CREATE_START_MENU_SHORTCUT
    # 两种图标都不建，就没有要修的。
  !else
    Call xingmangInstallerIsDesktopUser
    ${If} $R0 == "1"
      # 公共图标存在时，当前用户的同名入口仍可能盖住它。别的账号的菜单和桌面不碰。
      # 公共桌面写不进去的电脑上，桌面唯一的图标就是补建在当前用户这里的：旧卸载程序带着
      # --updated 不删它，后面补图标那一步看到它还在也不重写，只能在这里改（A1-1）。
      # $SMPROGRAMS、$DESKTOP 随上下文变，每改一个之前都重新切到当前用户。
      !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
        SetShellVarContext current
        !ifdef MENU_FILENAME
          StrCpy $R0 "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
        !else
          StrCpy $R0 "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
        !endif
        !insertmacro xingmangRestoreShellVarContext
        StrCpy $9 "menu"
        Call xingmangRetargetUserShortcut
      !endif
      !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
        SetShellVarContext current
        StrCpy $R0 "$DESKTOP\${SHORTCUT_NAME}.lnk"
        !insertmacro xingmangRestoreShellVarContext
        StrCpy $9 "desktop"
        Call xingmangRetargetUserShortcut
      !endif
    ${EndIf}
  !endif

  # 旧程序可以装在 /D= 自选的位置，但不代表能删客户选的文件夹。
  StrLen $R2 "\${APP_FILENAME}"
  StrCpy $R2 $xingmangPreviousDirectory "" -$R2
  StrLen $R3 "$xingmangPreviousDirectory\resources\bundled-skills\xingmang-ai\scripts"
  ${If} $R2 != "\${APP_FILENAME}"
  ${OrIf} $R3 >= 260
    Return
  ${EndIf}

  # 旧版 un.atomicRMDir 只挪走文件。按旧包的固定布局从子到父尝试收空目录，
  # 不遍历磁盘，不从注册表拼子路径。以后增减资源，未知目录宁可留下。
  ${If} $xingmangPreviousLocales == "1"
    StrCpy $R0 "$xingmangPreviousDirectory\locales"
    Call xingmangRemoveEmptyDirectory
  ${EndIf}
  ${If} $xingmangPreviousAcceleration == "1"
    StrCpy $R0 "$xingmangPreviousDirectory\resources\acceleration"
    Call xingmangRemoveEmptyDirectory
  ${EndIf}
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-catalog\cli-hooks"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-catalog\cli-status-line"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-catalog\project-instructions"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-catalog"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-skills\xingmang-ai\scripts"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-skills\xingmang-ai"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\bundled-skills"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources\update-handoff"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 "$xingmangPreviousDirectory\resources"
  Call xingmangRemoveEmptyDirectory
  StrCpy $R0 $xingmangPreviousDirectory
  Call xingmangRemoveEmptyDirectory
FunctionEnd

# $R0 是完整路径，$R2 是预期类型（16 空目录，0 换目录的快捷方式，app 主程序，
# publicMenu 只读的公共入口，userMenu 待核对的用户入口）。
# $R1 返回句柄或 -1。路径最后一段不跟链接，前面的联接靠最终路径比对拦住。
# 只用同一个句柄读写或删空目录，检查过以后不再按名字打开。
Function xingmangOpenRelocationPath
  StrCpy $R1 -1
  StrCpy $R3 $R0 2 1
  StrLen $R4 $R0
  ${If} $R3 != ":\"
  ${OrIf} $R4 >= 260
    Return
  ${EndIf}
  StrCpy $R3 $R0 3
  System::Call 'kernel32::GetDriveTypeW(w R3) i .R3'
  ${If} $R3 != 3
    Return
  ${EndIf}
  ${If} $R2 == "16"
    System::Call 'kernel32::CreateFileW(w R0, i 0x10080, i 3, p 0, i 3, i 0x2200000, p 0) p .R1'
  ${ElseIf} $R2 == "app"
    System::Call 'kernel32::CreateFileW(w R0, i 0x80, i 3, p 0, i 3, i 0x200000, p 0) p .R1'
    StrCpy $R2 0
  ${ElseIf} $R2 == "publicMenu"
    # 直到收完用户入口才释放，不允许中途改写或移走公共入口。
    System::Call 'kernel32::CreateFileW(w R0, i 0x80000000, i 1, p 0, i 3, i 0x200000, p 0) p .R1'
    StrCpy $R2 0
  ${ElseIf} $R2 == "userMenu"
    # GENERIC_READ | DELETE。只在这个独占句柄上核对和删除，不按路径重新打开。
    System::Call 'kernel32::CreateFileW(w R0, i 0x80010000, i 0, p 0, i 3, i 0x200000, p 0) p .R1'
    StrCpy $R2 0
  ${Else}
    # OPEN_EXISTING + 独占：不存在就跳过，不能复活用户删过的图标。
    System::Call 'kernel32::CreateFileW(w R0, i 0xC0000000, i 0, p 0, i 3, i 0x200000, p 0) p .R1'
  ${EndIf}
  ${If} $R1 = -1
    Return
  ${EndIf}
  System::Call 'kernel32::GetFinalPathNameByHandleW(p R1, w .R3, i ${NSIS_MAX_STRLEN}, i 0) i .R4'
  ${If} $R4 > 0
  ${AndIf} $R4 < ${NSIS_MAX_STRLEN}
  ${AndIf} $R3 == "\\?\$R0"
    # 保留同一把句柄给出的真实路径 $R3 和完整属性 $R6，菜单入口还要逐字核对。
    # BY_HANDLE_FILE_INFORMATION：属性、长度高低位、硬链接数量。
    System::Alloc 52
    Pop $R8
    ${If} $R8 <> 0
      System::Call 'kernel32::GetFileInformationByHandle(p R1, p R8) i .R7'
      System::Call '*$R8(i .R6, i, i, i, i, i, i, i, i .R5, i .R4, i .R9)'
      System::Free $R8
      IntOp $R8 $R6 & 0x410
      ${If} $R7 <> 0
      ${AndIf} $R8 = $R2
        ${If} $R2 = 16
        ${OrIf} $R9 = 1
          Return
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p R1)'
  StrCpy $R1 -1
FunctionEnd

Function xingmangCheckPreviousExecutable
  StrCpy $R2 "app"
  Call xingmangOpenRelocationPath
  StrCpy $R0 0
  ${If} $R1 <> -1
    System::Call 'kernel32::CloseHandle(p R1)'
    StrCpy $R0 1
  ${EndIf}
FunctionEnd

Function xingmangRemoveEmptyDirectory
  StrCpy $R2 16
  Call xingmangOpenRelocationPath
  ${If} $R1 <> -1
    # FileDispositionInfo 作用到目录时由内核原子判断是否为空；哪怕只剩一个隐藏文件也不删。
    System::Call 'kernel32::SetFileInformationByHandle(p R1, i 4, *i 1, i 4) i'
    System::Call 'kernel32::CloseHandle(p R1)'
  ${EndIf}
FunctionEnd

!ifdef DO_NOT_CREATE_DESKTOP_SHORTCUT & DO_NOT_CREATE_START_MENU_SHORTCUT
  # 下面这些函数没人调用，makensis -WX 会报错。
!else
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

# $R1 是进程句柄。只要 TOKEN_QUERY，TokenUser 的 SID 指向这块缓冲区内部，
# 比完才能释放。96 字节足够容纳 SID_AND_ATTRIBUTES 和最大 68 字节的 SID。
Function xingmangReadProcessUser
  StrCpy $R2 0
  System::Call 'advapi32::OpenProcessToken(p R1, i 8, *p .R3) i .R4'
  ${If} $R4 <> 0
    System::Alloc 96
    Pop $R2
    ${If} $R2 <> 0
      System::Call 'advapi32::GetTokenInformation(p R3, i 1, p R2, i 96, *i .R5) i .R4'
      ${If} $R4 = 0
        System::Free $R2
        StrCpy $R2 0
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p R3)'
  ${EndIf}
FunctionEnd

# 普通用户借另一个管理员账号过 UAC 时，current 是那个管理员。只认本会话桌面外壳
# 和安装进程的用户 SID 相同；同账号提权前后 SID 不变。没有桌面、查不到都不修图标。
Function xingmangInstallerIsDesktopUser
  StrCpy $R0 0
  System::Call 'user32::GetShellWindow() p .R6'
  ${If} $R6 = 0
    Return
  ${EndIf}
  System::Call 'user32::GetWindowThreadProcessId(p R6, *i .R7) i .R5'
  ${If} $R5 = 0
    Return
  ${EndIf}
  System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R7) p .R1'
  ${If} $R1 = 0
    Return
  ${EndIf}
  Call xingmangReadProcessUser
  System::Call 'kernel32::CloseHandle(p R1)'
  ${If} $R2 <> 0
    StrCpy $R8 $R2
    StrCpy $R1 -1
    Call xingmangReadProcessUser
    ${If} $R2 <> 0
      System::Call '*$R8(p .R3)'
      System::Call '*$R2(p .R4)'
      System::Call 'advapi32::EqualSid(p R3, p R4) i .R0'
      System::Free $R2
    ${EndIf}
    System::Free $R8
  ${EndIf}
FunctionEnd

# $R0–$R6：目标、参数、AppUserModelID、说明、工作目录、图标路径和索引。
# 应用自己的入口带 AppUserModelID；旧安装程序补建的没有，必须同时符合当时的完整写法。
Function xingmangIsManagedUserShortcut
  StrCpy $8 $xingmangPreviousExe
  StrCpy $9 $xingmangPreviousDirectory
  Call xingmangMatchShortcut
FunctionEnd

# 换目录时核对旧位置，去重时核对本次安装的位置。$8 是目标，$9 是工作目录。
Function xingmangMatchShortcut
  StrCpy $R7 0
  ${If} $R0 != $8
  ${OrIf} $R1 != ""
  ${OrIf} $R6 != "0"
    Return
  ${EndIf}
  ${If} $R4 != ""
  ${AndIf} $R4 != $9
    Return
  ${EndIf}
  ${If} $R5 != ""
  ${AndIf} $R5 != $8
    Return
  ${EndIf}
  ${If} $R2 == "${APP_ID}"
    StrCpy $R7 1
  !ifdef APP_DESCRIPTION
  ${ElseIf} $R2 == ""
  ${AndIf} $R3 == "${APP_DESCRIPTION}"
  ${AndIf} $R4 == $9
  ${AndIf} $R5 == $8
    StrCpy $R7 1
  !endif
  ${EndIf}
FunctionEnd

# $5 是已经从内存载入的 IShellLink。只问原始路径（SLGP_RAWPATH），不调用 Resolve，
# 不跟踪丢失的旧目标。全部字段读完才把 $R9 置为 1。
Function xingmangReadShellLink
  StrCpy $R9 0
  ${IUnknown::QueryInterface} $5 '("${IID_IPropertyStore}",.r8).R7'
  ${If} $R7 <> 0
    Return
  ${EndIf}
  System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.R0'
  System::Call '*${SYSSTRUCT_PROPVARIANT}(0,0,0)p.R1'
  ${IPropertyStore::GetValue} $8 '(R0,R1).R7'
  ${IUnknown::Release} $8 ""
  ${If} $R7 = 0
    System::Call '*$R1(&i2 .R3)'
    ${If} $R3 = ${VT_EMPTY}
      StrCpy $R2 ""
    ${ElseIf} $R3 = ${VT_LPWSTR}
      System::Call 'propsys::PropVariantToString(p R1, w .R2, i ${NSIS_MAX_STRLEN}) i .R7'
    ${Else}
      StrCpy $R7 -1
    ${EndIf}
  ${EndIf}
  System::Call 'ole32::PropVariantClear(p R1)'
  System::Free $R1
  System::Free $R0
  ${If} $R7 <> 0
    Return
  ${EndIf}

  ${IShellLink::GetPath} $5 '(.R0,${NSIS_MAX_STRLEN},0,4).R7'
  ${IShellLink::GetArguments} $5 '(.R1,${NSIS_MAX_STRLEN}).R8'
  ${If} $R7 <> 0
  ${OrIf} $R8 <> 0
    Return
  ${EndIf}
  ${IShellLink::GetDescription} $5 '(.R3,${NSIS_MAX_STRLEN}).R7'
  ${IShellLink::GetWorkingDirectory} $5 '(.R4,${NSIS_MAX_STRLEN}).R8'
  ${If} $R7 <> 0
  ${OrIf} $R8 <> 0
    Return
  ${EndIf}
  ${IShellLink::GetIconLocation} $5 '(.R5,${NSIS_MAX_STRLEN},.R6).R7'
  ${If} $R7 <> 0
    Return
  ${EndIf}
  StrCpy $R9 1
FunctionEnd

# 保存同一个对象，保留通知注册等附加属性。
Function xingmangUpdateShellLink
  Call xingmangReadShellLink
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${If} $9 == "menu"
      Call xingmangCheckMenuDescription
    ${EndIf}
  !endif
  ${If} $R9 = 0
    Return
  ${EndIf}
  StrCpy $R9 0
  Call xingmangIsManagedUserShortcut
  ${If} $R7 != 1
    Return
  ${EndIf}
  StrCpy $R0 $appExe
  StrCpy $R1 $INSTDIR
  ${IShellLink::SetPath} $5 '(R0).R7'
  ${If} $R7 = 0
  ${AndIf} $R4 != ""
    ${IShellLink::SetWorkingDirectory} $5 '(R1).R7'
  ${EndIf}
  ${If} $R7 = 0
  ${AndIf} $R5 != ""
    ${IShellLink::SetIconLocation} $5 '(R0,0).R7'
  ${EndIf}
  ${If} $R7 = 0
    StrCpy $R9 1
  ${EndIf}
FunctionEnd

# 只从已核对的句柄读取。$2 为 0 表示失败；成功后由调用方释放原始字节 $2、
# IShellLink $5 和 IPersistStream $6。换目录写失败时还要用到原始字节。
Function xingmangLoadShortcut
  StrCpy $2 0
  ${If} $R5 <> 0
  ${OrIf} $R4 <= 0
  ${OrIf} $R4 > 65536
    Return
  ${EndIf}
  StrCpy $0 $R4
  System::Alloc $0
  Pop $2
  ${If} $2 = 0
    Return
  ${EndIf}
  System::Call 'kernel32::ReadFile(p R1, p r2, i r0, *i .R5, p 0) i .R4'
  ${If} $R4 <> 0
  ${AndIf} $R5 = $0
    System::Call 'ole32::CoCreateInstance(g "${CLSID_ShellLink}", p 0, i 1, g "${IID_IShellLinkW}", *p .r5) i .R7'
    ${If} $R7 = 0
      ${IUnknown::QueryInterface} $5 '("{00000109-0000-0000-C000-000000000046}",.r6).R7'
      ${If} $R7 = 0
        System::Call 'shlwapi::SHCreateMemStream(p r2, i r0) p .r7'
        ${If} $7 <> 0
          System::Call '$6->5(p r7) i .R7'
          ${IUnknown::Release} $7 ""
          ${If} $R7 = 0
            Return
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $6 ""
      ${EndIf}
      ${IUnknown::Release} $5 ""
    ${EndIf}
  ${EndIf}
  System::Free $2
  StrCpy $2 0
FunctionEnd

Function xingmangReleaseShortcut
  ${IUnknown::Release} $6 ""
  ${IUnknown::Release} $5 ""
  System::Free $2
FunctionEnd

# $6 是 IPersistStream，$7 是 IStream。先在内存生成完整的新图标，任何一步失败都不碰原件。
# COM.nsh 没有这两个接口的声明。IPersistStream 的 5/6 是 Load/Save，
# IStream 的 3/5 是 Read/Seek。$3 返回新数据地址（失败为 0），$4 是字节数。
Function xingmangEncodeUserShortcut
  Call xingmangUpdateShellLink
  ${If} $R9 = 0
    Return
  ${EndIf}
  System::Call 'shlwapi::SHCreateMemStream(p 0, i 0) p .r7'
  ${If} $7 = 0
    Return
  ${EndIf}
  System::Call '$6->6(p r7, i 0) i .R7'
  ${If} $R7 = 0
    System::Call '$7->5(l 0, i 2, *l .r4) i .R7'
    System::Call '$7->5(l 0, i 0, p 0) i .R8'
    ${If} $R7 = 0
    ${AndIf} $R8 = 0
    ${AndIf} $4 > 0
    ${AndIf} $4 <= 65536
      System::Alloc $4
      Pop $3
      ${If} $3 <> 0
        System::Call '$7->3(p r3, i r4, *i .R8) i .R7'
        ${If} $R7 <> 0
        ${OrIf} $R8 <> $4
          System::Free $3
          StrCpy $3 0
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${IUnknown::Release} $7 ""
FunctionEnd

Function xingmangWriteShortcutBytes
  System::Call 'kernel32::SetFilePointer(p R1, i 0, p 0, i 0) i .R4'
  ${If} $R4 = 0
    System::Call 'kernel32::WriteFile(p R1, p R2, i R3, *i .R5, p 0) i .R4'
    ${If} $R4 <> 0
    ${AndIf} $R5 = $R3
      System::Call 'kernel32::SetEndOfFile(p R1) i .R4'
      Return
    ${EndIf}
  ${EndIf}
  StrCpy $R4 0
FunctionEnd

# $9 标明菜单或桌面，直到 xingmangIsManagedUserShortcut 用它装入旧目录。
Function xingmangRetargetUserShortcut
  Push $R0
  StrCpy $R0 $appExe
  StrCpy $R2 "app"
  Call xingmangOpenRelocationPath
  Pop $R0
  ${If} $R1 = -1
    Return
  ${EndIf}
  StrCpy $1 $R1
  StrCpy $R2 0
  Call xingmangOpenRelocationPath
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${If} $9 == "menu"
      Call xingmangCheckMenuFile
    ${EndIf}
  !endif
  ${If} $R1 <> -1
    Call xingmangLoadShortcut
    ${If} $2 <> 0
      Push $R1
      StrCpy $3 0
      Call xingmangEncodeUserShortcut
      Pop $R1
      ${If} $3 <> 0
        StrCpy $R2 $3
        StrCpy $R3 $4
        Call xingmangWriteShortcutBytes
        ${If} $R4 = 0
          # 短写或截断失败时，仍经独占句柄把最初读到的原件写回。
          StrCpy $R2 $2
          StrCpy $R3 $0
          Call xingmangWriteShortcutBytes
        ${EndIf}
        System::Free $3
      ${EndIf}
      Call xingmangReleaseShortcut
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p R1)'
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
FunctionEnd

!ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
# Electron 45.7.0 的 EnsureShortcut 只查当前用户的 Programs，并从那份入口
# 取回通知用的 CLSID。公共入口带同一 AppUserModelID 也不能代替它。
# $4 只在成功读取 PKEY_AppUserModel_ToastActivatorCLSID 时返回属性类型。
# 仅 VT_EMPTY 视为普通快捷方式。不要把用户的通知登记复制到全机。
Function xingmangReadMenuActivation
  StrCpy $4 -1
  ${IUnknown::QueryInterface} $5 '("${IID_IPropertyStore}",.r8).R7'
  ${If} $R7 <> 0
    Return
  ${EndIf}
  System::Call '*${SYSSTRUCT_PROPERTYKEY}("{9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}",26)p.R0'
  System::Call '*${SYSSTRUCT_PROPVARIANT}(0,0,0)p.R1'
  ${If} $R0 <> 0
  ${AndIf} $R1 <> 0
    ${IPropertyStore::GetValue} $8 '(R0,R1).R7'
    ${If} $R7 = 0
      System::Call '*$R1(&i2 .r4)'
    ${EndIf}
    System::Call 'ole32::PropVariantClear(p R1)'
  ${EndIf}
  System::Free $R1
  System::Free $R0
  ${IUnknown::Release} $8 ""
FunctionEnd

# 去重比改目标更谨慎，用户设过快捷键、启动方式或兼容选项的也保留。
Function xingmangReadDefaultMenuLink
  ${IUnknown::QueryInterface} $5 '("${IID_IShellLinkDataList}",.r8).R7'
  ${If} $R7 <> 0
    Return
  ${EndIf}
  ${IShellLinkDataList::GetFlags} $8 '(.R2).R7'
  ${IUnknown::Release} $8 ""
  IntOp $R3 ${SLDF_RUNAS_USER} | ${SLDF_RUN_WITH_SHIMLAYER}
  IntOp $R2 $R2 & $R3
  ${If} $R7 <> 0
  ${OrIf} $R2 <> 0
    Return
  ${EndIf}
  ${IShellLink::GetHotkey} $5 '(.R0).R7'
  ${IShellLink::GetShowCmd} $5 '(.R1).R8'
  ${If} $R7 = 0
  ${AndIf} $R8 = 0
  ${AndIf} $R0 = 0
  ${AndIf} $R1 = 1
    Call xingmangReadMenuActivation
    Call xingmangReadShellLink
  ${EndIf}
FunctionEnd

Function xingmangReadMenuShortcut
  StrCpy $R9 0
  Call xingmangLoadShortcut
  ${If} $2 <> 0
    Call xingmangReadDefaultMenuLink
    Call xingmangReleaseShortcut
  ${EndIf}
FunctionEnd

# 换目录先改目标，再做去重。两步都要先排除客户改过的菜单入口。
Function xingmangCheckMenuFile
  ${If} $R1 = -1
    Return
  ${EndIf}
  # Windows 按原名也能打开只改过大小写的文件。只比最终路径的末段，
  # 目录名大小写差异不影响判断。隐藏或系统入口不能当作可见的默认入口。
  StrLen $R7 "\${SHORTCUT_NAME}.lnk"
  StrCpy $R3 $R3 "" -$R7
  System::Call 'kernel32::CompareStringOrdinal(w R3, i -1, w "\${SHORTCUT_NAME}.lnk", i -1, i 0) i .R7'
  IntOp $R6 $R6 & 0x6
  ${If} $R7 <> 2
  ${OrIf} $R6 <> 0
    System::Call 'kernel32::CloseHandle(p R1)'
    StrCpy $R1 -1
  ${EndIf}
FunctionEnd

# 只收紧 xingmangReadShellLink 的成功标记。普通入口有两种原始备注，
# 空字符串或安装包的原文；没有应用标识的旧补建件还要过 xingmangMatchShortcut。
Function xingmangCheckMenuDescription
  StrLen $R8 $R3
  ${If} $R8 = 0
  ${OrIf} $R9 = 0
    Return
  ${EndIf}
  !ifdef APP_DESCRIPTION
    System::Call 'kernel32::CompareStringOrdinal(w R3, i -1, w "${APP_DESCRIPTION}", i -1, i 0) i .R8'
    ${If} $R8 = 2
      Return
    ${EndIf}
  !endif
  StrCpy $R9 0
FunctionEnd

# $R0 是默认入口的完整路径。只有内容也与当前安装匹配才交回句柄。
Function xingmangOpenMenuShortcut
  Call xingmangOpenRelocationPath
  Call xingmangCheckMenuFile
  ${If} $R1 = -1
    Return
  ${EndIf}
  Push $R1
  Call xingmangReadMenuShortcut
  Call xingmangCheckMenuDescription
  StrCpy $R7 0
  ${If} $R9 == "1"
  ${AndIf} $4 = 0
    StrCpy $8 $appExe
    StrCpy $9 $INSTDIR
    Call xingmangMatchShortcut
  ${EndIf}
  Pop $R1
  ${If} $R7 != "1"
    System::Call 'kernel32::CloseHandle(p R1)'
    StrCpy $R1 -1
  ${EndIf}
FunctionEnd

# $9 是模板在 all 上下文算出的公共入口。先锁住程序和可用的公共入口，
# 再检查当前桌面用户的默认同名入口。任何一步拿不准都保留原件。
Function xingmangRemoveDuplicateStartMenu
  ${If} $installMode != "all"
    Return
  ${EndIf}
  Call xingmangInstallerIsDesktopUser
  ${If} $R0 != "1"
    Return
  ${EndIf}
  StrCpy $R0 $appExe
  StrCpy $R2 "app"
  Call xingmangOpenRelocationPath
  ${If} $R1 = -1
    Return
  ${EndIf}
  # 安装中断后遗留的空文件不能证明公共入口有可用的目标。
  ${If} $R5 = 0
  ${AndIf} $R4 = 0
    System::Call 'kernel32::CloseHandle(p R1)'
    Return
  ${EndIf}
  StrCpy $1 $R1
  StrCpy $R0 $9
  StrCpy $R2 "publicMenu"
  Call xingmangOpenMenuShortcut
  ${If} $R1 <> -1
    # 旧的公共补建件可能根本没有应用标识。未确认公共入口接得住就不收。
    ${If} $R2 != "${APP_ID}"
      System::Call 'kernel32::CloseHandle(p R1)'
      System::Call 'kernel32::CloseHandle(p r1)'
      Return
    ${EndIf}
    StrCpy $3 $R1
    # CSIDL_PROGRAMS | CSIDL_FLAG_DONT_VERIFY，SHGFP_TYPE_DEFAULT。
    # 不跟随重定向的用户菜单，更不枚举桌面、固定项或其他账号的目录。
    SetShellVarContext current
    System::Call 'shell32::SHGetFolderPathW(p 0, i 0x4002, p 0, i 1, w .R0) i .R1'
    ${If} $R1 = 0
    ${AndIf} $R0 != ""
    ${AndIf} $R0 == $SMPROGRAMS
      !ifdef MENU_FILENAME
        StrCpy $R0 "$R0\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
      !else
        StrCpy $R0 "$R0\${SHORTCUT_NAME}.lnk"
      !endif
      StrCpy $R2 "userMenu"
      Call xingmangOpenMenuShortcut
      ${If} $R1 <> -1
        System::Call 'kernel32::SetFileInformationByHandle(p R1, i 4, *i 1, i 4) i'
        System::Call 'kernel32::CloseHandle(p R1)'
      ${EndIf}
    ${EndIf}
    !insertmacro xingmangRestoreShellVarContext
    System::Call 'kernel32::CloseHandle(p r3)'
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
FunctionEnd
!endif
!endif
