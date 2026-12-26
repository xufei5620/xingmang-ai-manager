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
        Call xingmangRetargetUserShortcut
      !endif
      !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
        SetShellVarContext current
        StrCpy $R0 "$DESKTOP\${SHORTCUT_NAME}.lnk"
        !insertmacro xingmangRestoreShellVarContext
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

# $R0 是完整路径，$R2 是预期类型（16 空目录，0 快捷方式，app 主程序）。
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
    # BY_HANDLE_FILE_INFORMATION：属性、长度高低位、硬链接数量。
    System::Alloc 52
    Pop $R8
    ${If} $R8 <> 0
      System::Call 'kernel32::GetFileInformationByHandle(p R1, p R8) i .R7'
      System::Call '*$R8(i .R6, i, i, i, i, i, i, i, i .R5, i .R4, i .R3)'
      System::Free $R8
      IntOp $R6 $R6 & 0x410
      ${If} $R7 <> 0
      ${AndIf} $R6 = $R2
        ${If} $R2 = 16
        ${OrIf} $R3 = 1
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
  StrCpy $R7 0
  ${If} $R0 != $xingmangPreviousExe
  ${OrIf} $R1 != ""
  ${OrIf} $R6 != "0"
    Return
  ${EndIf}
  ${If} $R4 != ""
  ${AndIf} $R4 != $xingmangPreviousDirectory
    Return
  ${EndIf}
  ${If} $R5 != ""
  ${AndIf} $R5 != $xingmangPreviousExe
    Return
  ${EndIf}
  ${If} $R2 == "${APP_ID}"
    StrCpy $R7 1
  !ifdef APP_DESCRIPTION
  ${ElseIf} $R2 == ""
  ${AndIf} $R3 == "${APP_DESCRIPTION}"
  ${AndIf} $R4 == $xingmangPreviousDirectory
  ${AndIf} $R5 == $xingmangPreviousExe
    StrCpy $R7 1
  !endif
  ${EndIf}
FunctionEnd

# $5 是已经从内存载入的 IShellLink。只问原始路径（SLGP_RAWPATH），不调用 Resolve，
# 不跟踪丢失的旧目标。保存同一个对象，保留通知注册等附加属性。
Function xingmangUpdateShellLink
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

# $6 是 IPersistStream，$7 是 IStream。先在内存生成完整的新图标，任何一步失败都不碰原件。
# COM.nsh 没有这两个接口的声明。IPersistStream 的 5/6 是 Load/Save，
# IStream 的 3/5 是 Read/Seek。$3 返回新数据地址（失败为 0），$4 是字节数。
Function xingmangEncodeUserShortcut
  System::Call 'shlwapi::SHCreateMemStream(p r2, i r0) p .r7'
  ${If} $7 = 0
    Return
  ${EndIf}
  System::Call '$6->5(p r7) i .R7'
  ${IUnknown::Release} $7 ""
  ${If} $R7 <> 0
    Return
  ${EndIf}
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
  ${If} $R1 <> -1
    ${If} $R5 = 0
    ${AndIf} $R4 > 0
    ${AndIf} $R4 <= 65536
      StrCpy $0 $R4
      System::Alloc $0
      Pop $2
      ${If} $2 <> 0
        System::Call 'kernel32::ReadFile(p R1, p r2, i r0, *i .R5, p 0) i .R4'
        ${If} $R4 <> 0
        ${AndIf} $R5 = $0
          Push $R1
          StrCpy $3 0
          System::Call 'ole32::CoCreateInstance(g "${CLSID_ShellLink}", p 0, i 1, g "${IID_IShellLinkW}", *p .r5) i .R7'
          ${If} $R7 = 0
            ${IUnknown::QueryInterface} $5 '("{00000109-0000-0000-C000-000000000046}",.r6).R7'
            ${If} $R7 = 0
              Call xingmangEncodeUserShortcut
              ${IUnknown::Release} $6 ""
            ${EndIf}
            ${IUnknown::Release} $5 ""
          ${EndIf}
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
        ${EndIf}
        System::Free $2
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p R1)'
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
FunctionEnd
!endif
