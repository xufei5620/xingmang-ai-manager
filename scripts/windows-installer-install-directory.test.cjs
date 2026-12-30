const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { BUILD_MODE_ENVIRONMENT_NAMES } = require('./run-macos-free-build.cjs')

const root = path.resolve(__dirname, '..')
const configPath = path.join(root, 'electron-builder.config.cjs')
const customIncludePath = path.join(root, 'build', 'installer.nsh')

// 同 windows-installer-shortcuts.test.cjs：子进程读配置，构建模式变量由用例说了算。
function loadNsisConfig() {
  const environment = { ...process.env }
  for (const name of BUILD_MODE_ENVIRONMENT_NAMES) delete environment[name]
  const result = spawnSync(process.execPath, ['-e', `
    const config = require(${JSON.stringify(configPath)})
    process.stdout.write(JSON.stringify({ nsis: config.nsis }))
  `], { cwd: root, encoding: 'utf8', env: environment })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function readCustomInclude() {
  return fs.readFileSync(customIncludePath, 'utf8')
}

// 取一个 !macro / Function 的函数体，用来把断言限定在它里面。
function bodyOf(contents, header, terminator) {
  const start = contents.indexOf(header)
  assert.notEqual(start, -1, `missing ${header}`)
  const end = contents.indexOf(terminator, start)
  assert.notEqual(end, -1, `missing ${terminator} after ${header}`)
  return contents.slice(start, end)
}

test('the directory page leave callback is wired up at the top level of the script', () => {
  const contents = readCustomInclude()
  // MUI 只认插入 MUI_PAGE_DIRECTORY 之前定义的这个回调。本文件被 electron-builder
  // 插在生成脚本最前面，所以这行必须留在顶层——挪进任何一个宏里都晚了。
  const define = /^\s*!define MUI_PAGE_CUSTOMFUNCTION_LEAVE xingmangVerifyInstallDirectory$/m
  assert.match(contents, define)
  const definePosition = contents.search(define)
  const firstMacro = contents.indexOf('!macro ')
  assert.ok(definePosition < firstMacro, 'the leave callback define must come before the first macro')
})

test('browsing to another drive or folder appends the default folder name', () => {
  const contents = readCustomInclude()
  // NSIS 只在编译期有 InstallDir 时，才会把它最后一段接到「浏览」选中的目录后面。
  // electron-builder 的模板不写这一句，选 D 盘就只剩「D:\」，NSIS 不许装在盘根，
  // 「安装」按钮变灰。结尾不能带反斜杠，否则 NSIS 会关掉自动追加。
  const installDir = /^\s*InstallDir "\$PROGRAMFILES64\\\$\{APP_FILENAME\}"$/m
  assert.match(contents, installDir)
  // 只该出现一次，且只进安装程序、只在目录可改时编译。
  assert.equal(contents.match(/^\s*InstallDir /gm).length, 1)
  const position = contents.search(installDir)
  const guard = contents.lastIndexOf('!ifdef allowToChangeInstallationDirectory', position)
  assert.ok(guard !== -1 && contents.lastIndexOf('!ifndef BUILD_UNINSTALLER', guard) !== -1)
  assert.ok(contents.indexOf('!endif', guard) > position, 'InstallDir must stay inside the guard')
  assert.ok(position < contents.indexOf('!macro '), 'InstallDir must be at the top level of the script')
})

test('the directory page refuses a non-empty directory that is not a previous install', () => {
  const body = bodyOf(readCustomInclude(), 'Function xingmangVerifyInstallDirectory', 'FunctionEnd')
  // 升级覆盖必须照常可行：目录里有本程序的主 exe 或卸载程序就直接放行。
  assert.match(body, /\$\{If\} \$\{FileExists\} "\$R0\\\$\{APP_EXECUTABLE_FILENAME\}"/)
  assert.match(body, /\$\{OrIf\} \$\{FileExists\} "\$R0\\\$\{UNINSTALL_FILENAME\}"/)
  // electron-builder 的 instFilesPre 在这个回调之后才补产品名子目录，所以这里
  // 得先按同一条规则算出真正会被写入的目录，否则选 D:\Downloads 会被误拒。
  assert.match(body, /\$\{StrContains\} \$R1 "\$\{APP_FILENAME\}" \$INSTDIR/)
  assert.match(body, /StrCpy \$R0 "\$INSTDIR\\\$\{APP_FILENAME\}"/)
  // 目录非空时用中文提示并停在当前页（Abort 在 leave 回调里就是"别往下走"）。
  const messageBox = body.match(/MessageBox [^\n]*\n/)
  assert.ok(messageBox, 'the guard shows no message box')
  assert.match(messageBox[0], /[\u4e00-\u9fff]/, 'the message to the user must be in Chinese')
  assert.match(body, /^\s*Abort$/m)
})

test('the guard survives as a build failure rather than silently going missing', () => {
  const { nsis } = loadNsisConfig()
  // 两个前提：目录可改（否则守卫整段不编译，也就没必要），以及 makensis 仍然
  // 带着 -WX 跑。有了 -WX，万一目录页之前多出一个 MUI 页面把 LEAVE 的 define
  // 吃掉，xingmangVerifyInstallDirectory 就成了未引用函数，打包当场红。
  assert.equal(nsis.allowToChangeInstallationDirectory, true)
  assert.notEqual(nsis.warningsAsErrors, false)
})

test('the uninstaller replaces the default whole-directory recursive delete', () => {
  const contents = readCustomInclude()
  // 不定义 customRemoveFiles，electron-builder 默认执行 `RMDir /r $INSTDIR`，
  // 把用户自己放在安装目录里的文件一起删掉。
  assert.match(contents, /^!macro customRemoveFiles$/m)
  const body = bodyOf(contents, '!macro customRemoveFiles', '!macroend')
  assert.match(body, /Call un\.xingmangRemoveInstalledFiles/)
})

test('the uninstaller only removes the entries recorded at install time', () => {
  const contents = readCustomInclude()
  const install = bodyOf(contents, 'Function xingmangRecordInstalledEntries', 'FunctionEnd')
  // 清单写进注册表，Count 最后写：写不全就当成没有清单。
  assert.match(install, /WriteRegStr SHELL_CONTEXT "\$\{XINGMANG_INSTALLED_ENTRIES_KEY\}" "\$R2" "\$R4"/)
  const countWrite = install.indexOf('WriteRegDWORD')
  const entryWrite = install.indexOf('WriteRegStr')
  assert.ok(entryWrite !== -1 && countWrite > entryWrite, 'Count must be written after the entries')

  const customInstall = bodyOf(contents, '!macro customInstall', '!macroend')
  assert.match(customInstall, /Call xingmangRecordInstalledEntries/)

  const remove = bodyOf(contents, 'Function un.xingmangRemoveInstalledFiles', 'FunctionEnd')
  // 只消费预检封存的条目，不在删除过程中再信任注册表。
  assert.doesNotMatch(remove, /ReadReg/)
  assert.match(remove, /\$\{DoWhile\} \$xingmangVerifiedEntries != ""\s+!insertmacro xingmangTakePackageName \$xingmangVerifiedEntries \$R6[\s\S]*?Push "\\\$R6"\s+Call un\.xingmangMoveAside/)
  assert.match(remove, /RMDir \/r "\$INSTDIR\\\$R6"/)
  assert.match(remove, /Delete "\$INSTDIR\\\$R6"/)
  // 文件被多占一会儿时等等再删，合起来最多 40 次、每次 250 毫秒；正在运行的卸载程序自己不等。
  const retry = bodyOf(remove, '${Do}', '${Loop}')
  assert.match(retry, /RMDir \/r[\s\S]*Delete "[\s\S]*\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\\\$R6"\s+\$\{OrIf\} "\$INSTDIR\\\$R6" == \$EXEPATH\s+\$\{OrIf\} \$R8 >= 40\s+\$\{ExitDo\}\s+\$\{EndIf\}\s+IntOp \$R8 \$R8 \+ 1\s+Sleep 250/)
  assert.match(remove, /StrCpy \$R8 0\s+\$\{DoWhile\}/)
  // 收尾只用不带 /r 的 RMDir：目录里还剩着不是我们装的东西就留着。
  assert.match(remove, /^\s*RMDir "\$INSTDIR"$/m)
})

test('missing, zero, incomplete and unrecognized manifests stop before cleanup without wiping the install directory', () => {
  const contents = readCustomInclude()
  const uninstall = bodyOf(contents, '!macro customUnInstall\n', '!macroend')
  assert.match(uninstall, /!insertmacro xingmangRequireInstalledEntries SHELL_CONTEXT\s+\$\{IfNot\} \$\{isUpdated\}/)
  const check = bodyOf(contents, '!macro xingmangRequireInstalledEntries ', '!macroend')
  assert.match(check, /ReadRegDWORD \$R0 \$\{ROOT\} "\$\{XINGMANG_INSTALLED_ENTRIES_KEY\}" "Format"\s+\$\{If\} \$\{Errors\}\s+\$\{OrIf\} \$R0 != \$\{XINGMANG_INSTALLED_ENTRIES_FORMAT\}\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(check, /ReadRegDWORD \$R4 \$\{ROOT\} "\$\{XINGMANG_INSTALLED_ENTRIES_KEY\}" "Count"\s+\$\{If\} \$\{Errors\}\s+\$\{OrIf\} \$R4 < 1\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(check, /\$\{DoWhile\} \$R5 < \$R4\s+ClearErrors\s+ReadRegStr \$R6 \$\{ROOT\} "\$\{XINGMANG_INSTALLED_ENTRIES_KEY\}" "\$R5"\s+\$\{If\} \$\{Errors\}\s+\$\{OrIf\} \$R6 == ""\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(check, /ReadRegStr \$R6 [^\n]*"\$R4"\s+\$\{IfNot\} \$\{Errors\}\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.doesNotMatch(check, /^\s*(?:Delete|RMDir|Rename|WriteReg|Exec)/m)
  const reject = bodyOf(contents, '!macro xingmangRejectUnsafeManifest', '!macroend')
  assert.match(reject, /MessageBox [^\n]*清单[^\n]*\/SD IDOK\s+SetErrorLevel 2\s+Quit/)
  assert.doesNotMatch(contents, /^\s*RMDir \/r "?\\?\$INSTDIR"?\s*$/im)
  assert.doesNotMatch(contents, /Push ""\s+Call un\.atomicRMDir/)
})

test('neither installer nor uninstaller allows the template to remove the whole user profile', () => {
  const contents = readCustomInclude()
  for (const header of ['!macro customInit', '!macro customUnInit']) {
    assert.match(bodyOf(contents, header, '!macroend'), /!insertmacro xingmangProtectAppData/)
  }
  const protect = bodyOf(contents, '!macro xingmangProtectAppData', '!macroend')
  // Both the uninstaller's GetOptions and the installer's StdUtils flag
  // must be covered, including arguments quoted by the invoking process.
  assert.match(protect, /\$\{IfNot\} \$\{Errors\}\s+\$\{OrIf\} \$\{isDeleteAppData\}[^]*?SetErrorLevel 2\s+Quit/)
  assert.match(protect, /!ifdef DELETE_APP_DATA_ON_UNINSTALL\s+!error /)
  assert.match(protect, /\$\{GetOptions\} \$R0 "--delete-app-data" \$R1\s+\$\{IfNot\} \$\{Errors\}[\s\S]*?SetErrorLevel 2\s+Quit/)
})

// 11-18 复核 D05：清单以前是安装目录里看到的全部，客户自己放进去的文件也被记成软件文件，
// 下一次升级就被挪走删掉。真装真升级的那一半在 scripts/windows-upgrade-user-files-smoke.ps1。
test('the manifest records only what the package itself carries', () => {
  const contents = readCustomInclude()
  const install = bodyOf(contents, 'Function xingmangRecordInstalledEntries', 'FunctionEnd')
  // 每一项先问 xingmangIsPackageEntry，认不出的跳过，不写进清单。
  const ask = install.search(/Push \$R4\n\s*Call xingmangIsPackageEntry\n\s*Pop \$R6\n\s*StrCmp \$R6 "1" 0 xingmangRecordNext\n/)
  assert.notEqual(ask, -1, 'entries are recorded without asking whether they belong to the package')
  assert.ok(ask < install.indexOf('WriteRegStr'), 'the check must come before the entry is written')
  assert.equal(install.match(/WriteRegStr/g).length, 1)

  const isOurs = bodyOf(contents, 'Function xingmangIsPackageEntry', 'FunctionEnd')
  // 安装包带的：整个名字两头带竖线去找，ffmpeg.dll.bak 这类只多几个字的对不上。
  assert.match(isOurs, /\$\{StrContains\} \$R1 "\|\$R0\|" "\$\{XINGMANG_PACKAGE_ENTRIES\}"/)
  // 模板解压完写进去的卸载程序也必须在清单中。
  assert.match(isOurs, /\$\{OrIf\} \$R0 == "\$\{UNINSTALL_FILENAME\}"/)
  assert.match(isOurs, /!ifdef UNINSTALLER_ICON\n\s*\$\{ElseIf\} \$R0 == "uninstallerIcon\.ico"/)
  // 除此之外一律不是：没有别的「是」。
  assert.equal(isOurs.match(/StrCpy \$R0 "1"/g).length, 2)
  assert.match(isOurs, /\$\{Else\}\n\s*StrCpy \$R0 "0"/)
  assert.match(isOurs, /^Function xingmangIsPackageEntry\n\s*Exch \$R0\n\s*Push \$R1\n/)
  assert.match(isOurs, /Pop \$R1\n\s*Exch \$R0\n\s*$/)
})

test('a manifest written from now on says it records only the package', () => {
  const contents = readCustomInclude()
  assert.match(contents, /^!define XINGMANG_INSTALLED_ENTRIES_FORMAT 2$/m)
  const install = bodyOf(contents, 'Function xingmangRecordInstalledEntries', 'FunctionEnd')
  const format = install.indexOf('WriteRegDWORD SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Format" ${XINGMANG_INSTALLED_ENTRIES_FORMAT}')
  const count = install.indexOf('WriteRegDWORD SHELL_CONTEXT "${XINGMANG_INSTALLED_ENTRIES_KEY}" "Count" $R2')
  // 跟 Count 一样只在条目全写成时写，而且在 Count 之前：Count 写成了才算有清单。
  assert.ok(format !== -1 && count > format && format > install.indexOf('WriteRegStr'))
  assert.match(install.slice(install.indexOf('${If} $R5 == "ok"'), count), /"Format"/)
})

test('upgrade preflights both old uninstallers but allows a fresh machine with no installation', () => {
  const contents = readCustomInclude()
  const init = bodyOf(contents, '!macro customInit', '!macroend')
  assert.match(init, /!insertmacro xingmangCheckPreviousInstall SHELL_CONTEXT\s+\$\{If\} \$installMode == "all"\s+!insertmacro xingmangCheckPreviousInstall HKCU/)
  const check = bodyOf(contents, '!macro xingmangCheckPreviousInstall ', '!macroend')
  assert.match(check, /ReadRegStr \$R0 \$\{ROOT\} "\$\{UNINSTALL_REGISTRY_KEY\}" UninstallString/)
  assert.match(check, /ReadRegStr \$R0 \$\{ROOT\} "\$\{UNINSTALL_REGISTRY_KEY_2\}" UninstallString/)
  assert.match(check, /ReadRegStr \$R1 \$\{ROOT\} "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/)
  assert.match(check, /\$\{If\} \$R0 != ""\s+\$\{OrIf\} \$R1 != ""[\s\S]*?!insertmacro xingmangRequireInstalledEntries \$\{ROOT\}/)
  assert.doesNotMatch(contents, /xingmangForget(?:Foreign|Missing)InstalledEntries/)
})

test('upgrade matches the old version and its manifest in the same registry view', () => {
  const contents = readCustomInclude()
  const previous = bodyOf(contents, '!macro xingmangCheckPreviousInstall ', '!macroend')
  for (const key of ['UNINSTALL_REGISTRY_KEY', 'UNINSTALL_REGISTRY_KEY_2']) {
    const section = ' $' + '{ROOT} "$' + '{' + key + '}" '
    const from = previous.indexOf('ReadRegStr $R0' + section + 'UninstallString')
    const version = previous.indexOf('ReadRegStr $R9' + section + 'DisplayVersion')
    assert.ok(from >= 0 && version > from && version < previous.indexOf('!insertmacro xingmangRequireInstalledEntries'))
  }
  const check = bodyOf(contents, '!macro xingmangRequireInstalledEntries ', '!macroend')
  assert.ok(check.indexOf('!ifndef BUILD_UNINSTALLER') < check.indexOf('!insertmacro xingmangPreviousPackage'))
  assert.ok(check.includes('!insertmacro xingmangPreviousPackage'))
  assert.match(check, /\$\{If\} \$R8 == "legacy"\s+ClearErrors\s+ReadRegStr [^\n]+"Format"\s+\$\{IfNot\} \$\{Errors\}\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(check, /\$\{If\} \$R8 == "legacy"\s+IntOp \$R5 \$R4 \+ 1\s+EnumRegValue [^\n]+\$R5\s+\$\{If\} \$R6 != ""\s+!insertmacro xingmangRejectUnsafeManifest/)
})

test('legacy manifests use the exact historical package list even after Electron drops a library', () => {
  const contents = readCustomInclude()
  const previous = bodyOf(contents, '!macro xingmangPreviousPackage', '!macroend')
  const branches = previous.split(/\$\{(?:If|ElseIf)\} /).slice(1)
  const names = new Set()
  for (const group of branches) {
    const versions = [...group.matchAll(/\$R9 == "([^"]+)"/g)].map(m => m[1])
    assert.ok(versions.length)
    for (const version of versions) {
      const patch = Number(version.split('.')[2])
      names.add(version)
      assert.equal(group.includes('StrCpy $R8 "legacy"'), patch <= 24)
      assert.ok(group.includes('XINGMANG_HISTORY_' + (patch < 23 ? '43' : '45')))
    }
  }
  assert.deepEqual([...names], Array.from({ length: 9 }, (_, n) => '0.2.' + (19 + n)))
  const list = major => contents.match(new RegExp('!define XINGMANG_HISTORY_' + major + ' "([^"]+)"'))[1].split('|').filter(Boolean)
  assert.deepEqual(list(43).filter(name => !list(45).includes(name)).sort(), ['dxil.dll', 'libEGL.dll', 'libGLESv2.dll'])
  assert.deepEqual(list(45).filter(name => !list(43).includes(name)), ['electron_wer.dll'])
  for (const major of [43, 45]) {
    const files = list(major)
    assert.ok(files.includes('resources') && files.includes('locales'))
    assert.ok(files.every(name => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name)))
    assert.equal(files.length, new Set(files.map(name => name.toLowerCase())).size)
  }
})

test('manifest entries must exactly match distinct package names before destructive operations', () => {
  const check = bodyOf(readCustomInclude(), '!macro xingmangRequireInstalledEntries ', '!macroend')
  assert.match(check, /StrCpy \$R3 "\$\{XINGMANG_PACKAGE_ENTRIES\}\$\{UNINSTALL_FILENAME\}\|"/)
  assert.match(check, /!ifdef UNINSTALLER_ICON\s+StrCpy \$R3 "\$R3uninstallerIcon\.ico\|"/)
  // 各检查一次：先解析独立名称，去掉匹配的候选项，然后保留包内原名供删除时使用。
  const take = bodyOf(readCustomInclude(), '!macro xingmangTakePackageName ', '!macroend')
  assert.match(take, /StrCpy \$R7 \$\{SOURCE\} 1\s+StrCpy \$\{SOURCE\} \$\{SOURCE\} "" 1/)
  assert.match(take, /\$\{If\} \$R7 == ""\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(take, /\$\{ElseIf\} \$R7 == "\|"\s+\$\{If\} \$\{RESULT\} == ""\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.match(check, /!insertmacro xingmangTakePackageName \$R3 \$R2\s+\$\{If\} \$R2 == \$R6\s+StrCpy \$R3 "\$R1\$R3"\s+\$\{ExitDo\}/)
  assert.match(check, /StrCpy \$R1 "\$R1\$R2\|"/)
  assert.match(check, /StrCpy \$xingmangVerifiedEntries "\$xingmangVerifiedEntries\$R2\|"/)
  assert.match(check, /\$\{If\} \$R8 != 7\s+!insertmacro xingmangRejectUnsafeManifest/)
  assert.doesNotMatch(check, /FindFirst|FindNext/)
})

test('the installed entries registry key hangs off the install registry key', () => {
  const contents = readCustomInclude()
  // 挂在 ${INSTALL_REGISTRY_KEY} 下面，卸载收尾的 DeleteRegKey 会连它一起删掉。
  assert.match(
    contents,
    /^!define XINGMANG_INSTALLED_ENTRIES_KEY "\$\{INSTALL_REGISTRY_KEY\}\\InstalledEntries"$/m,
  )
})

// 装到 Program Files 以外时把安装目录收紧（Codex 逆向报告第 3 条）：自选目录默认继承盘根的
// 「已验证的用户可修改」，以管理员身份跑的升级、卸载又会执行里面的文件。
test('a custom install directory gets the permissions of a Program Files program folder', () => {
  const contents = readCustomInclude()
  const define = contents.match(/^!define XINGMANG_INSTALL_DIRECTORY_SDDL "([^"]+)"$/m)
  assert.ok(define, 'missing XINGMANG_INSTALL_DIRECTORY_SDDL')
  // 属主 Administrators 组；不再继承上级目录；只有 SYSTEM 和 Administrators 能改，
  // Users 和两个应用包组只读和运行（0x1200a9），全都往子目录和文件继承。少一条、多一条
  // 能写的，都会让这一步要么白做、要么把程序弄坏，所以整串钉死。
  assert.equal(define[1], 'O:BAD:PAI'
    + '(A;OICI;FA;;;SY)'
    + '(A;OICI;FA;;;BA)'
    + '(A;OICI;0x1200a9;;;BU)'
    + '(A;OICI;0x1200a9;;;AC)'
    + '(A;OICI;0x1200a9;;;S-1-15-2-2)')
})

test('locking the install directory goes through one verified handle and never follows a link', () => {
  const body = bodyOf(readCustomInclude(), 'Function xingmangLockInstallDirectory', 'FunctionEnd')
  // 打开时：FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT，不跟链接；共享方式
  // 只给读、写（3），拿着句柄期间目录不能被删、改名、换成联接。
  const open = body.match(/System::Call 'kernel32::CreateFileW\(w R0, i (0x[0-9A-Fa-f]+), i (\d+), p 0, i 3, i (0x[0-9A-Fa-f]+), p 0\) p \.R1'/)
  assert.ok(open, 'the directory is not opened with CreateFileW into R1')
  // READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES，没有 DELETE。
  assert.equal(Number(open[1]), 0x20000 | 0x40000 | 0x80000 | 0x80)
  assert.equal(Number(open[2]) & 4, 0, 'others may delete or rename the directory while it is being locked')
  assert.equal(Number(open[3]), 0x02000000 | 0x00200000)
  // 打开的必须就是这个路径上的那一个：最终路径一字不差，自己是文件夹、不是重解析点。
  assert.match(body, /GetFinalPathNameByHandleW\(p R1, w \.R2, i \$\{NSIS_MAX_STRLEN\}, i 0\)/)
  assert.match(body, /\$\{AndIf\} \$R2 == "\\\\\?\\\$R0"/)
  assert.match(body, /GetFileInformationByHandleEx\(p R1, i 9, p R2, i 8\)/)
  assert.match(body, /IntOp \$R5 \$R4 & 0x10\n/)
  assert.match(body, /IntOp \$R4 \$R4 & 0x400\n/)
  assert.match(body, /\$\{AndIf\} \$R4 = 0\n/)
  // 改权限也经同一个句柄：属主、DACL，且不再继承（PROTECTED_DACL）。
  const set = body.match(/advapi32::SetSecurityInfo\(p R1, i 1, i (0x[0-9A-Fa-f]+), p R4, p 0, p R5, p 0\)/)
  assert.ok(set, 'the permissions are not set through the verified handle')
  // OWNER_SECURITY_INFORMATION + DACL_SECURITY_INFORMATION + PROTECTED_DACL_SECURITY_INFORMATION。
  assert.equal(Number(set[1]), 0x1 + 0x4 + 0x80000000)
  assert.match(body, /StrCpy \$R6 "\$\{XINGMANG_INSTALL_DIRECTORY_SDDL\}"\n\s*System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW\(w R6, i 1, \*p \.R2, p 0\)/)
  assert.match(body, /kernel32::LocalFree\(p R2\)/)
  assert.match(body, /kernel32::CloseHandle\(p R1\)/)
  // 不按名字改，也不起外部程序（icacls、cmd、PowerShell）：按名字就又要跟链接走一遍（I14）。
  for (const forbidden of [/SetNamedSecurityInfo/, /SetFileSecurity/, /icacls/i, /\bExec(Wait|Shell)?\b/, /nsExec/, /powershell/i]) {
    assert.doesNotMatch(body, forbidden)
  }
})

test('locking leaves Program Files and network locations alone', () => {
  const body = bodyOf(readCustomInclude(), 'Function xingmangLockInstallDirectory', 'FunctionEnd')
  // 只认「盘符:\」开头的路径：\\服务器\共享 上的 Administrators、Users 是服务器自己的组。
  assert.match(body, /StrCpy \$R1 \$R0 2 1\n\s*\$\{If\} \$R1 == ":\\"/)
  // Program Files 下面本来就只有管理员能改，默认位置的客户什么都不变。
  assert.match(body, /\$\{If\} \$R2 != "\$PROGRAMFILES64\\"\n\s*\$\{AndIf\} \$R3 != "\$PROGRAMFILES32\\"/)
  const open = body.indexOf('kernel32::CreateFileW')
  assert.ok(body.indexOf('$PROGRAMFILES64') < open && body.indexOf(':\\"') < open)
})

// 每一处调用都得包在 !ifdef INSTALL_MODE_PER_ALL_USERS 里：只给当前用户装的安装程序不提权，
// 收紧以后它自己就再也升级不了。
function assertPerMachineOnly(contents, index, what) {
  const guard = contents.lastIndexOf('!ifdef INSTALL_MODE_PER_ALL_USERS', index)
  assert.notEqual(guard, -1, `${what} is not behind !ifdef INSTALL_MODE_PER_ALL_USERS`)
  const between = contents.slice(guard, index)
  const opened = (between.match(/^\s*!if(n?def)?\b/gm) ?? []).length
  const closed = (between.match(/^\s*!endif\b/gm) ?? []).length
  assert.ok(opened > closed, `${what} is not behind !ifdef INSTALL_MODE_PER_ALL_USERS`)
}

test('the install directory is locked before the old uninstaller runs and before any file is extracted', () => {
  const contents = readCustomInclude()
  const call = /Push (\$INSTDIR|\$R0)\n\s*Call xingmangLockInstallDirectory\n/

  // 升级、静默安装：.onInit 里 $INSTDIR 已经定了，模板随后才执行旧卸载程序、解压。
  const init = bodyOf(contents, '!macro customInit', '!macroend')
  assert.match(init, /Push \$INSTDIR\n\s*Call xingmangLockInstallDirectory\n/)
  assert.ok(init.indexOf('xingmangLockInstallDirectory') > init.lastIndexOf('Quit'), 'lock only after the system checks pass')

  // 有界面的安装：目录页一定下来就建好、收紧，升级覆盖那条提前返回的分支也一样。
  const verify = bodyOf(contents, 'Function xingmangVerifyInstallDirectory', 'FunctionEnd')
  const upgrade = verify.slice(verify.indexOf('${FileExists} "$R0\\${APP_EXECUTABLE_FILENAME}"'), verify.indexOf('Return'))
  assert.match(upgrade, /Push \$R0\n\s*Call xingmangLockInstallDirectory\n/)
  const fresh = verify.slice(verify.lastIndexOf('Abort'))
  assert.match(fresh, /CreateDirectory "\$R0"\n\s*Push \$R0\n\s*Call xingmangLockInstallDirectory\n/)

  // 收尾再来一次，兜住 $INSTDIR 在那之后又被模板改过的情况。
  const install = bodyOf(contents, '!macro customInstall', '!macroend')
  assert.match(install, /Push \$INSTDIR\n\s*Call xingmangLockInstallDirectory\n/)

  let index = contents.search(call)
  let calls = 0
  while (index !== -1) {
    assertPerMachineOnly(contents, index, 'a call to xingmangLockInstallDirectory')
    calls += 1
    const next = contents.slice(index + 1).search(call)
    index = next === -1 ? -1 : index + 1 + next
  }
  assert.equal(calls, 4)
})

test('the lock is compiled into the per-machine installer only, never into the uninstaller', () => {
  const contents = readCustomInclude()
  const definition = contents.indexOf('Function xingmangLockInstallDirectory')
  assert.notEqual(definition, -1)
  assertPerMachineOnly(contents, definition, 'xingmangLockInstallDirectory')
  // 跟 xingmangRecordInstalledEntries 同在 customHeader 的安装程序那一半里。
  const header = bodyOf(contents, '!macro customHeader', '!macroend')
  const installerHalf = header.slice(header.indexOf('!ifndef BUILD_UNINSTALLER'), header.indexOf('!ifdef BUILD_UNINSTALLER'))
  assert.ok(installerHalf.includes('Function xingmangLockInstallDirectory'))
  // 前提是本来就只出按整台电脑装的安装程序。
  const { nsis } = loadNsisConfig()
  assert.equal(nsis.perMachine, true)
})

// 升级时模板先跑旧版本的卸载程序，它挪不开某一项就以 2 放弃，模板只弹一句英文就退出
// （客户截图：「Failed to uninstall old application files. Please try running the installer again.: 2」）。
test('a missing file never turns a complete manifest into one with a hole', () => {
  const contents = readCustomInclude()
  assert.doesNotMatch(contents, /DeleteRegValue [^\n]*XINGMANG_INSTALLED_ENTRIES_KEY/)
  const check = bodyOf(contents, '!macro xingmangRequireInstalledEntries ', '!macroend')
  const where = check.indexOf('!insertmacro xingmangCheckLegacyFile ${ROOT}')
  assert.ok(where > check.indexOf('${If} $R2 == $R6') && where < check.indexOf('IntOp $R5 $R5 + 1'))
  const legacy = bodyOf(contents, '!macro xingmangCheckLegacyFile ', '!macroend')
  assert.deepEqual([...legacy.matchAll(/\$R9 == "([^"]+)"/g)].map(match => match[1]),
    ['0.2.19', '0.2.20', '0.2.21', '0.2.22'])
  assert.ok(legacy.includes('${IfNot} ${FileExists} "$R0\\$R2"'))
  assert.match(legacy, /安装文件不完整[^\n]*\/SD IDOK\s+SetErrorLevel 2\s+Quit/)
})

test('the uninstaller counts an entry that is already gone as moved aside', () => {
  const move = bodyOf(readCustomInclude(), 'Function un.xingmangMoveAside', 'FunctionEnd')
  // 先看在不在，不在就是 0；否则 Rename 一个不存在的文件必然失败，被当成「挪不动」。
  assert.match(move, /\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\$R0"\n\s*StrCpy \$R1 0\n\s*\$\{ElseIf\} \$\{FileExists\} "\$INSTDIR\$R0\\\*\.\*"/)
  assert.ok(move.indexOf('${IfNot} ${FileExists}') < move.indexOf('Rename'))
})

test('all custom installer dialogs have a non-interactive exit, including both old uninstall roots', () => {
  const contents = readCustomInclude()
  const boxes = contents.match(/^\s*MessageBox\s+.*$/gmi)
  assert.ok(boxes.length > 0)
  for (const box of boxes) {
    const answer = /MB_(?:RETRYCANCEL|OKCANCEL)/.test(box) ? 'IDCANCEL' : 'IDOK'
    assert.ok(box.includes(` /SD ${answer}`), box)
  }
  const util = fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/include/installUtil.nsh'), 'utf8')
  for (const hook of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    assert.ok(util.includes(`!insertmacro ${hook}\n`))
    assert.match(bodyOf(contents, `!macro ${hook}\n`, '!macroend'), /Call xingmangHandleOldUninstallResult/)
  }
})

test('silent installs decline unsupported systems before the template can ask about them', () => {
  const script = fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/installer.nsi'), 'utf8')
  assert.match(script, /!insertmacro preInit[\s\S]*!insertmacro check64BitAndSetRegView[\s\S]*!insertmacro customInit/)
  const early = bodyOf(readCustomInclude(), '!macro preInit', '!macroend')
  assert.match(early, /\$\{If\} \$\{Silent\}\s+\$\{IfNot\} \$\{AtLeastWin10\}\s+\$\{OrIfNot\} \$\{RunningX64\}\s+SetErrorLevel 2\s+Quit/)
})

test('an old uninstaller that gives up gets a Chinese retry dialog instead of the template\'s English one', () => {
  const contents = readCustomInclude()
  // 定义了 customUnInstallCheck，模板 handleUninstallResult 里那句英文 MessageBox 就整段跳过。
  const check = bodyOf(contents, '!macro customUnInstallCheck', '!macroend')
  assert.match(check, /^\s*Call xingmangHandleOldUninstallResult$/m)
  const position = contents.indexOf('!macro customUnInstallCheck')
  const before = contents.slice(0, position)
  assert.equal((before.match(/^\s*!if(n?def)?\b/gm) ?? []).length, (before.match(/^\s*!endif\b/gm) ?? []).length,
    'customUnInstallCheck must be a top-level macro')

  const handle = bodyOf(contents, 'Function xingmangHandleOldUninstallResult', 'FunctionEnd')
  // 旧卸载程序根本没起来：跟模板一样照常装下去，先于看退出码。
  const launchFailed = handle.indexOf('${If} ${Errors}')
  assert.notEqual(launchFailed, -1)
  assert.ok(launchFailed < handle.indexOf('${If} $R0 == 0'))
  assert.match(handle.slice(launchFailed, handle.indexOf('${If} $R0 == 0')), /\n\s*Return\s+\$\{EndIf\}\s*$/)

  const box = handle.match(/MessageBox ([^ ]+) "([^"]+)" (.*)\n/)
  assert.ok(box, 'no message box')
  assert.match(box[1], /^MB_RETRYCANCEL\|/)
  assert.doesNotMatch(box[2], /[A-Za-z]{4,}/, 'the dialog speaks English')
  assert.match(box[2], /重试/)
  // 模板已经重试过。静默时再自动选重试会回到同一个框，永远退不出去。
  assert.equal(box[3], '/SD IDCANCEL IDRETRY xingmangOldUninstallRetry')
  // 取消：跟模板一样以 2 退出。
  const cancel = handle.slice(handle.indexOf(box[0]) + box[0].length, handle.indexOf('xingmangOldUninstallRetry:'))
  assert.match(cancel, /^\s*SetErrorLevel 2\n\s*Quit\n\s*$/)
})

test('retrying and both builder entry points use the same scoped close and check again before handing off', () => {
  const contents = readCustomInclude()
  const handle = bodyOf(contents, 'Function xingmangHandleOldUninstallResult', 'FunctionEnd')
  const retry = handle.slice(handle.indexOf('xingmangOldUninstallRetry:'))
  const builder = fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh'), 'utf8')
  assert.match(builder, /!ifmacrodef customCheckAppRunning\s+!insertmacro customCheckAppRunning\s+!else/)
  const check = bodyOf(contents, '!macro customCheckAppRunning', '!macroend')
  assert.match(check, /StrCpy \$xingmangAppDirectory \$INSTDIR[\s\S]*Call un\.xingmangConfirmAppExit[\s\S]*Call xingmangConfirmAppExit/)
  const confirm = bodyOf(contents, 'Function ${PREFIX}xingmangConfirmAppExit', 'FunctionEnd')
  for (const entry of [confirm, retry]) {
    assert.match(entry, /!insertmacro xingmangCloseDesktopApp[\s\S]*!insertmacro xingmangRequireAppStopped/)
  }
  const inspect = bodyOf(contents, 'Function ${PREFIX}xingmangInspectApp', 'FunctionEnd')
  const owner = bodyOf(contents, 'Function ${PREFIX}xingmangCheckDesktopOwner', 'FunctionEnd')
  // The 32-bit System plug-in needs an explicit DWORD dwSize, and the in/out
  // length following the input value must be a destination, without a dot.
  assert.match(contents, /\*\(i 556, i, i, p, i, i, i, i, i, &w260\) p \.R3/)
  assert.match(inspect, /QueryFullProcessImageNameW\(p R9, i 0, w \.r2, \*i \$\{NSIS_MAX_STRLEN\} r3\)/)
  // Check the full path, token session and desktop identity on the very same process handle.
  assert.match(inspect, /QueryFullProcessImageNameW\(p R9,[\s\S]*\$xingmangAppDirectory\\\$1[\s\S]*CompareStringOrdinal[\s\S]*Call \$\{PREFIX\}xingmangCheckDesktopOwner[\s\S]*TerminateProcess\(p R9,/)
  assert.match(owner, /OpenProcessToken\(p R9,[\s\S]*GetTokenInformation\(p r5, i 12,[\s\S]*GetTokenInformation\(p r5, i 1,[\s\S]*LookupAccountSidW/)
  assert.match(owner, /CompareStringOrdinal\(w r8, i -1, w R6,[\s\S]*CompareStringOrdinal\(w r9, i -1, w R7,/)
  assert.doesNotMatch(contents, /taskkill|nsProcess::|\/T\b/i)
  assert.equal((contents.match(/::TerminateProcess\(/g) ?? []).length, 1)
  assert.match(retry, /!insertmacro xingmangRequireAppStopped\s+Push \$xingmangUninstallRoot\s+Call uninstallOldVersion\s+Goto xingmangOldUninstallCheck/)
  // 走回开头再看一遍结果：没起来照常装、成功就往下装、又失败再问。
  assert.ok(handle.indexOf('xingmangOldUninstallCheck:') < handle.indexOf('${If} ${Errors}'))
})

test('the upgrade helpers live in the installer half only', () => {
  const contents = readCustomInclude()
  const header = bodyOf(contents, '!macro customHeader', '!macroend')
  const installerHalf = header.slice(header.indexOf('!ifndef BUILD_UNINSTALLER'), header.indexOf('!ifdef BUILD_UNINSTALLER'))
  // 模板只在安装程序里带 installUtil.nsh（uninstallOldVersion、handleUninstallResult 在那里）；
  // 放进卸载程序那一半就是没人调用的函数，-WX 下打包当场失败。
  assert.ok(installerHalf.includes('Function xingmangRecordInstalledEntries'))
  assert.ok(installerHalf.includes('Function xingmangHandleOldUninstallResult'))
})
