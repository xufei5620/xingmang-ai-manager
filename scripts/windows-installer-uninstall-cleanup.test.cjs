const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const root = path.resolve(__dirname, '..')
const include = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8')
  .replace('!include "installer-relocation.nsh"', () => fs.readFileSync(path.join(root, 'build', 'installer-relocation.nsh'), 'utf8'))
const entrySource = fs.readFileSync(path.join(root, 'electron', 'uninstall-cleanup-entry.ts'), 'utf8')
const loginLaunchSource = fs.readFileSync(path.join(root, 'electron', 'login-launch.ts'), 'utf8')
const builderConfigSource = fs.readFileSync(path.join(root, 'electron-builder.config.cjs'), 'utf8')

function macroBody(name) {
  const match = include.match(new RegExp(`^!macro ${name}$([\\s\\S]*?)^!macroend$`, 'm'))
  assert.ok(match, `build/installer.nsh must define ${name}`)
  return match[1]
}

function functionBody(name) {
  const match = include.match(new RegExp(`^\\s*Function ${name.replace('.', '\\.')}$([\\s\\S]*?)^\\s*FunctionEnd$`, 'm'))
  assert.ok(match, `build/installer.nsh must define ${name}`)
  return match[1]
}

test('the uninstaller launches the app with the same cleanup switch the entry router recognizes', () => {
  const nsis = include.match(/^!define XINGMANG_UNINSTALL_CLEANUP_ARGUMENT "([^"]+)"$/m)?.[1]
  const electron = entrySource.match(/export const uninstallCleanupArgument = '([^']+)'/)?.[1]
  assert.ok(nsis && electron)
  // 两边任何一边改了名字，卸载程序拉起的就是一次普通启动：打开窗口、抢单实例锁，
  // 代理照旧没人还原，而且什么都不会报错。
  assert.equal(nsis, electron)
})

test('the cleanup runs only on a real uninstall, before any file is removed', () => {
  const body = macroBody('customUnInstall')
  // An upgrade runs the previous uninstaller with --updated. Clearing the login
  // item there would silently switch off the user's autostart on every update.
  // The guard may hold other real-uninstall-only calls after this one (the
  // fallback shortcut removal, pinned in windows-installer-shortcuts.test.cjs).
  assert.match(body, /\$\{IfNot\} \$\{isUpdated\}\s+Call un\.xingmangUninstallCleanup\s+(?:Call un\.\w+\s+)*\$\{EndIf\}/)
  // electron-builder runs customUnInstall after CHECK_APP_RUNNING has stopped the
  // app and before customRemoveFiles; the cleanup needs the exe still on disk.
  assert.ok(include.indexOf('!macro customUnInstall') < include.indexOf('!macro customRemoveFiles'))
  assert.doesNotMatch(macroBody('customRemoveFiles'), /xingmangUninstallCleanup/)
})

test('the cleanup starts the installed exe by absolute path, waits for it and never aborts the uninstall', () => {
  const body = functionBody('un.xingmangUninstallCleanup')
  assert.match(body, /ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" \$\{XINGMANG_UNINSTALL_CLEANUP_ARGUMENT\}' \$R0/)
  // No shell and no PATH lookup (I1, I14): the only program started is the one
  // this uninstaller installed, with a fixed argument.
  assert.doesNotMatch(body, /cmd\.exe|powershell|ExecShell|nsExec/i)
  assert.doesNotMatch(body, /\bAbort\b|\bQuit\b/)
  // $R0 is shared with the template's own uninstall section.
  assert.match(body, /Push \$R0[\s\S]*Pop \$R0/)
  // The function lives only in the uninstaller build; an unreferenced function
  // in the installer build is a makensis warning, and warnings are errors (-WX).
  const uninstallerOnly = include.slice(include.indexOf('!ifdef BUILD_UNINSTALLER'))
  assert.ok(uninstallerOnly.includes('Function un.xingmangUninstallCleanup'))
})

test('the cleanup names the login item with the same AppUserModelId electron-builder registers', () => {
  const appId = builderConfigSource.match(/^\s*appId: '([^']+)',$/m)?.[1]
  const aumid = loginLaunchSource.match(/export const windowsAppUserModelId = '([^']+)'/)?.[1]
  assert.ok(appId && aumid)
  assert.equal(aumid, appId)
})

test('the uninstaller passes the clear-login switch the cleanup recognizes, and only when asked', () => {
  const nsis = include.match(/^!define XINGMANG_CLEAR_LOGIN_ARGUMENT "([^"]+)"$/m)?.[1]
  const electron = entrySource.match(/export const uninstallClearLoginArgument = '([^']+)'/)?.[1]
  assert.ok(nsis && electron)
  assert.equal(nsis, electron)
  const body = functionBody('un.xingmangUninstallCleanup')
  // The switch rides only on the branch the ticked box (or the silent flag) selects.
  assert.match(body, /\$\{If\} \$xingmangClearLogin == "1"[\s\S]*?\$\{XINGMANG_UNINSTALL_CLEANUP_ARGUMENT\} \$\{XINGMANG_CLEAR_LOGIN_ARGUMENT\}'[\s\S]*?\$\{Else\}/)
  assert.equal(body.match(/XINGMANG_CLEAR_LOGIN_ARGUMENT/g).length, 1)
})

test('the uninstall welcome page carries an unticked clear-login box', () => {
  const page = macroBody('customUnWelcomePage')
  // electron-builder inserts this macro in place of its own MUI_UNPAGE_WELCOME.
  assert.match(page, /!define MUI_PAGE_CUSTOMFUNCTION_SHOW un\.xingmangWelcomeShow\s+!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un\.xingmangWelcomeLeave\s+!insertmacro MUI_UNPAGE_WELCOME/)
  const show = functionBody('un.xingmangWelcomeShow')
  assert.match(show, /\$\{NSD_CreateCheckbox\} [^\n]*"同时清除登录记录"/)
  // Default is keep: the box is ticked only when coming back to a page already ticked.
  assert.match(show, /\$\{If\} \$xingmangClearLogin == "1"\s+\$\{NSD_Check\} \$xingmangClearLoginCheckbox\s+\$\{EndIf\}/)
  assert.match(functionBody('un.xingmangWelcomeLeave'), /\$\{NSD_GetState\} \$xingmangClearLoginCheckbox/)
  // A silent uninstall has no page; the same switch on its own command line stands in.
  assert.match(macroBody('customUnInit'), /\$\{GetOptions\} \$R0 "\$\{XINGMANG_CLEAR_LOGIN_ARGUMENT\}" \$R1\s+\$\{IfNot\} \$\{Errors\}\s+StrCpy \$xingmangClearLogin "1"/)
  // The variables exist only in the uninstaller build; an unused one elsewhere is
  // a makensis warning, and warnings are errors (-WX).
  assert.match(include, /!ifdef BUILD_UNINSTALLER\s+(?:#[^\n]*\n\s*)*Var xingmangClearLogin\s+Var xingmangClearLoginCheckbox\s+!endif/)
})

test('the uninstall details the user reads are Chinese and the other-account code matches the cleanup', () => {
  // DetailPrint / Abort text shows in the install and uninstall windows. Any
  // message without a CJK character is an English line a customer would read.
  const messages = [...include.matchAll(/^\s*(?:DetailPrint|Abort)\s+(["`])(.*)\1\s*$/gm)].map((match) => match[2])
  assert.ok(messages.length > 0)
  for (const message of messages) assert.match(message, /[一-鿿]/, message)

  const otherAccount = fs.readFileSync(path.join(root, 'electron', 'uninstall-cleanup.ts'), 'utf8')
    .match(/^\s*otherAccount: (\d+),$/m)?.[1]
  assert.ok(otherAccount)
  assert.match(functionBody('un.xingmangUninstallCleanup'), new RegExp(`\\$\\{ElseIf\\} \\$R0 == ${otherAccount}\\n`))
})

const HISTORY_43_FILES = [
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'dxil.dll',
  'ffmpeg.dll',
  'icudtl.dat',
  'libEGL.dll',
  'libGLESv2.dll',
  'locales',
  'resources',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
]

const HISTORY_45_FILES = [
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'electron_wer.dll',
  'ffmpeg.dll',
  'icudtl.dat',
  'locales',
  'resources',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
]

const HISTORICAL_EXECUTABLE = '星芒AI管理工具.exe'
const HISTORICAL_UNINSTALLER = 'Uninstall 星芒AI管理工具.exe'

function parseNsisArguments(text) {
  const args = []
  let index = 0
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1
    if (index >= text.length) break
    const quote = text[index]
    if (quote === '"' || quote === "'" || quote === '`') {
      index += 1
      let token = ''
      while (index < text.length && text[index] !== quote) {
        token += text[index]
        index += 1
      }
      assert.equal(text[index], quote, `unclosed ${quote} in NSIS line: ${text}`)
      index += 1
      args.push(token)
    } else {
      let token = ''
      while (index < text.length && !/\s/.test(text[index])) {
        token += text[index]
        index += 1
      }
      args.push(token)
    }
  }
  return args
}

function unquoteNsis(token) {
  if (token.length >= 2) {
    const first = token[0]
    const last = token[token.length - 1]
    if ((first === '"' || first === "'" || first === '`') && first === last) {
      return token.slice(1, -1)
    }
  }
  return token
}

function expandCompileDefines(text, defines) {
  return text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (whole, name) => (
    defines.has(name) ? defines.get(name) : whole
  ))
}

function compileNsisScript(source, initialDefines) {
  const defines = new Map(Object.entries(initialDefines))
  const macros = new Map()
  const declaredVars = new Set()
  const topLines = []
  const lines = source.split(/\r?\n/)
  const ifStack = []
  let currentMacro = null

  const isActive = () => ifStack.every((frame) => frame.active)

  for (const rawLine of lines) {
    const stripped = rawLine.replace(/^\s*#.*$/, '').trim()
    if (!stripped || stripped.startsWith(';')) continue

    const directive = stripped.match(/^!(ifdef|ifndef|if|else|endif|define|macro|macroend|error)\b(.*)$/)
    if (directive) {
      const [, kind, restRaw] = directive
      const rest = restRaw.trim()
      if (kind === 'ifdef' || kind === 'ifndef') {
        const names = rest.split('&').map((part) => part.trim())
        const cond = kind === 'ifdef'
          ? names.every((name) => defines.has(name))
          : names.every((name) => !defines.has(name))
        ifStack.push({ active: isActive() && cond, matched: cond, parentActive: isActive() })
        continue
      }
      if (kind === 'if') {
        const expanded = expandCompileDefines(rest, defines)
        const cmp = expanded.match(/^"([^"]*)"\s*(==|!=)\s*"([^"]*)"$/)
        assert.ok(cmp, `unsupported !if expression: ${stripped}`)
        const cond = cmp[2] === '=='
          ? cmp[1].toLowerCase() === cmp[3].toLowerCase()
          : cmp[1].toLowerCase() !== cmp[3].toLowerCase()
        ifStack.push({ active: isActive() && cond, matched: cond, parentActive: isActive() })
        continue
      }
      if (kind === 'else') {
        const frame = ifStack[ifStack.length - 1]
        assert.ok(frame, 'unmatched !else')
        frame.active = frame.parentActive && !frame.matched
        frame.matched = true
        continue
      }
      if (kind === 'endif') {
        assert.ok(ifStack.pop(), 'unmatched !endif')
        continue
      }
      if (!isActive()) continue
      if (kind === 'define') {
        const args = parseNsisArguments(rest)
        const name = args[0]
        const value = args.length > 1 ? expandCompileDefines(args[1], defines) : ''
        defines.set(name, value)
        continue
      }
      if (kind === 'error') {
        throw new Error(`NSIS !error: ${expandCompileDefines(rest, defines)}`)
      }
      if (kind === 'macro') {
        const parts = rest.split(/\s+/).filter(Boolean)
        assert.equal(currentMacro, null, `nested macro ${parts[0]}`)
        currentMacro = { name: parts[0], params: parts.slice(1), body: [] }
        continue
      }
      if (kind === 'macroend') {
        assert.ok(currentMacro, 'unmatched !macroend')
        macros.set(currentMacro.name, currentMacro)
        currentMacro = null
        continue
      }
    }

    if (!isActive()) continue
    if (currentMacro) {
      currentMacro.body.push(rawLine)
    } else {
      topLines.push(rawLine)
    }
  }
  assert.equal(ifStack.length, 0, 'unclosed !if block in build/installer.nsh')

  function expandMacroLines(macroName, argValues, depth = 0) {
    assert.ok(depth < 20, `macro recursion overflow at ${macroName}`)
    const macro = macros.get(macroName)
    assert.ok(macro, `missing macro ${macroName}`)
    assert.equal(argValues.length, macro.params.length, `wrong arg count for ${macroName}`)
    const localDefines = new Map(defines)
    for (let i = 0; i < macro.params.length; i += 1) {
      localDefines.set(macro.params[i], argValues[i])
    }
    const output = []
    const macroIfStack = []
    const active = () => macroIfStack.every((frame) => frame.active)

    for (const rawLine of macro.body) {
      const stripped = rawLine.replace(/^\s*#.*$/, '').trim()
      if (!stripped || stripped.startsWith(';')) continue
      const dir = stripped.match(/^!(ifdef|ifndef|if|else|endif|insertmacro|error)\b(.*)$/)
      if (dir) {
        const [, kind, restRaw] = dir
        const rest = restRaw.trim()
        if (kind === 'ifdef' || kind === 'ifndef') {
          const names = rest.split('&').map((part) => part.trim())
          const cond = kind === 'ifdef'
            ? names.every((name) => localDefines.has(name))
            : names.every((name) => !localDefines.has(name))
          macroIfStack.push({ active: active() && cond, matched: cond, parentActive: active() })
          continue
        }
        if (kind === 'if') {
          const expanded = expandCompileDefines(rest, localDefines)
          const cmp = expanded.match(/^"([^"]*)"\s*(==|!=)\s*"([^"]*)"$/)
          assert.ok(cmp, `unsupported !if inside macro ${macroName}: ${stripped}`)
          const cond = cmp[2] === '=='
            ? cmp[1].toLowerCase() === cmp[3].toLowerCase()
            : cmp[1].toLowerCase() !== cmp[3].toLowerCase()
          macroIfStack.push({ active: active() && cond, matched: cond, parentActive: active() })
          continue
        }
        if (kind === 'else') {
          const frame = macroIfStack[macroIfStack.length - 1]
          frame.active = frame.parentActive && !frame.matched
          frame.matched = true
          continue
        }
        if (kind === 'endif') {
          macroIfStack.pop()
          continue
        }
        if (!active()) continue
        if (kind === 'insertmacro') {
          const args = parseNsisArguments(expandCompileDefines(rest, localDefines))
          output.push(...expandMacroLines(args[0], args.slice(1), depth + 1))
          continue
        }
        if (kind === 'error') {
          throw new Error(`NSIS !error: ${expandCompileDefines(rest, localDefines)}`)
        }
      }
      if (!active()) continue
      const expanded = expandCompileDefines(stripped, localDefines)
      const varMatch = expanded.match(/^Var\s+([A-Za-z0-9_]+)$/)
      if (varMatch) {
        declaredVars.add(varMatch[1])
        continue
      }
      output.push(expanded)
    }
    return output
  }

  for (const line of topLines) {
    const varMatch = line.trim().match(/^Var\s+([A-Za-z0-9_]+)$/)
    if (varMatch) declaredVars.add(varMatch[1])
  }

  const functions = new Map()
  const headerLines = expandMacroLines('customHeader', [])
  let currentFn = null
  for (const line of headerLines) {
    const fnStart = line.match(/^Function\s+([A-Za-z0-9_.]+)$/)
    if (fnStart) {
      currentFn = { name: fnStart[1], lines: [] }
      continue
    }
    if (line === 'FunctionEnd') {
      assert.ok(currentFn)
      functions.set(currentFn.name, currentFn.lines)
      currentFn = null
      continue
    }
    if (currentFn) currentFn.lines.push(line)
  }

  return { defines, macros, declaredVars, functions, expandMacroLines }
}

function createNsisRuntime({
  appExecutableFilename = HISTORICAL_EXECUTABLE,
  uninstallFilename = HISTORICAL_UNINSTALLER,
  appFilename = 'xingmang-ai-manager',
  packageEntries = [...HISTORY_45_FILES, appExecutableFilename],
  buildUninstaller = false,
  uninstallerIcon = false,
  installDir = 'C:\\Program Files\\xingmang-ai-manager',
  installMode = 'all',
  registry = {},
  disk = new Map(),
  uninstallOldVersionImpl = () => ({ exitCode: 0, errors: false }),
  cleanupExitCode = 0,
  nativeFunctions = {},
  systemCall,
  silent = false,
  updated = false,
  messageBoxReply = null,
} = {}) {
  const initialDefines = {
    APP_EXECUTABLE_FILENAME: appExecutableFilename,
    UNINSTALL_FILENAME: uninstallFilename,
    APP_FILENAME: appFilename,
    SHORTCUT_NAME: '星芒AI管理工具',
    APP_ID: 'com.xingmang.ai.manager',
    APP_DESCRIPTION: '星芒AI管理工具',
    XINGMANG_PACKAGE_ENTRIES: `|${packageEntries.join('|')}|`,
    INSTALL_REGISTRY_KEY: 'Software\\com.xingmang.ai.manager',
    UNINSTALL_REGISTRY_KEY: 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.xingmang.ai.manager',
    INSTALL_MODE_PER_ALL_USERS: '1',
    allowToChangeInstallationDirectory: '1',
    SYSDIR: 'C:\\Windows\\System32',
    NSIS_MAX_STRLEN: '1024',
  }
  if (buildUninstaller) initialDefines.BUILD_UNINSTALLER = '1'
  if (uninstallerIcon) initialDefines.UNINSTALLER_ICON = '1'

  const compiled = compileNsisScript(include, initialDefines)
  const vars = new Map([
    ['INSTDIR', installDir],
    ['appExe', path.win32.join(installDir, appExecutableFilename)],
    ['PROGRAMFILES64', 'C:\\Program Files'],
    ['PROGRAMFILES32', 'C:\\Program Files (x86)'],
    ['WINDIR', 'C:\\Windows'],
    ['installMode', installMode],
    ['SYSDIR', 'C:\\Windows\\System32'],
    ['xingmangClearLogin', '0'],
  ])
  for (const name of compiled.declaredVars) vars.set(name, '')
  for (let i = 0; i <= 9; i += 1) {
    vars.set(String(i), '')
    vars.set(`R${i}`, '')
  }

  const stack = []
  const execCalls = []
  const messageBoxes = []
  const detailPrints = []
  const findHandles = new Map()
  let nextFindId = 1
  let errorFlag = false
  let errorLevel = 0

  const expandVars = (text) => text.replaceAll('$\\r', '\r').replaceAll('$\\n', '\n').replace(/\$(R[0-9]|[0-9]|[A-Za-z_][A-Za-z0-9_.]*)/g, (whole, name) => (
    vars.has(name) ? vars.get(name) : whole
  ))

  const evalAtom = (token) => expandVars(unquoteNsis(token.trim()))

  const resolveRootKey = (root) => (root === 'SHELL_CONTEXT' ? (vars.get('installMode') === 'all' ? 'HKLM' : 'HKCU') : root)

  const readRegEntry = (root, subkey, valueName) => {
    const rootMap = registry[resolveRootKey(root)]
    const keyEntries = rootMap?.[subkey]
    if (!keyEntries || !Object.hasOwn(keyEntries, valueName)) return null
    return keyEntries[valueName]
  }

  const writeRegEntry = (root, subkey, valueName, type, value) => {
    const rk = resolveRootKey(root)
    if (!registry[rk]) registry[rk] = {}
    if (!registry[rk][subkey]) registry[rk][subkey] = {}
    registry[rk][subkey][valueName] = { type, value }
  }

  const normalizeWinPath = (p) => p.replace(/\\+$/, '')

  const fileExists = (rawPattern) => {
    const pattern = expandVars(rawPattern)
    if (pattern.endsWith('\\*.*')) {
      const dir = normalizeWinPath(pattern.slice(0, -4))
      return Array.isArray(disk.get(dir))
    }
    const idx = pattern.lastIndexOf('\\')
    if (idx === -1) return false
    const dir = normalizeWinPath(pattern.slice(0, idx))
    const name = pattern.slice(idx + 1).toLowerCase()
    const entries = disk.get(dir)
    return Array.isArray(entries) && entries.some((entry) => entry.toLowerCase() === name)
  }

  const evalCondition = (condRaw) => {
    const cond = condRaw.trim()
    if (cond === '${Errors}') return errorFlag
    if (cond === '${Silent}') return silent
    if (cond === '${isUpdated}') return updated
    const fe = cond.match(/^\$\{FileExists\}\s+(.+)$/)
    if (fe) return fileExists(unquoteNsis(fe[1]))
    const m = cond.match(/^(.+?)\s+(==|!=|<>|<|>|<=|>=|=)\s+(.+)$/)
    assert.ok(m, `unsupported NSIS condition: ${cond}`)
    const left = evalAtom(m[1])
    const right = evalAtom(m[3])
    switch (m[2]) {
      case '==':
        return String(left).toLowerCase() === String(right).toLowerCase()
      case '!=':
        return String(left).toLowerCase() !== String(right).toLowerCase()
      case '=':
        return Number(left) === Number(right)
      case '<>':
        return Number(left) !== Number(right)
      case '<':
        return Number(left) < Number(right)
      case '>':
        return Number(left) > Number(right)
      case '<=':
        return Number(left) <= Number(right)
      case '>=':
        return Number(left) >= Number(right)
      default:
        throw new Error(`unexpected operator ${m[2]}`)
    }
  }

  const buildAst = (flatLines) => {
    const labels = new Map()
    const statements = []
    for (const line of flatLines) {
      const label = line.match(/^([A-Za-z0-9_.]+):$/)
      if (label) {
        labels.set(label[1], statements.length)
      } else {
        statements.push(line)
      }
    }
    return { statements, labels }
  }

  const findMatchingEndIf = (statements, startIndex) => {
    let depth = 0
    for (let i = startIndex; i < statements.length; i += 1) {
      if (/^\$\{If(?:Not)?\}(?:\s|$)/.test(statements[i])) depth += 1
      else if (/^\$\{EndIf\}$/.test(statements[i])) {
        depth -= 1
        if (depth === 0) return i
      }
    }
    throw new Error(`unclosed \${If} at ${startIndex}`)
  }

  const findMatchingLoop = (statements, startIndex) => {
    let depth = 0
    for (let i = startIndex; i < statements.length; i += 1) {
      if (/^\$\{Do(?:While)?\}(?:\s|$)/.test(statements[i])) depth += 1
      else if (/^\$\{Loop\}$/.test(statements[i])) {
        depth -= 1
        if (depth === 0) return i
      }
    }
    throw new Error(`unclosed \${Do} at ${startIndex}`)
  }

  const executeStatements = (flatLines) => {
    const { statements, labels } = buildAst(flatLines)
    const loopStack = []
    let ip = 0
    let steps = 0

    const evalCompoundCondition = (headerLine, nextStart) => {
      const ifNotMatch = headerLine.match(/^\$\{IfNot\}\s+(.+)$/)
      const ifMatch = headerLine.match(/^\$\{(?:If|ElseIf)\}\s+(.+)$/)
      let result = ifNotMatch ? !evalCondition(ifNotMatch[1]) : evalCondition(ifMatch[1])
      let cursor = nextStart
      while (cursor < statements.length) {
        const sub = statements[cursor]
        const orMatch = sub.match(/^\$\{OrIf\}\s+(.+)$/)
        const andMatch = sub.match(/^\$\{AndIf\}\s+(.+)$/)
        const andNotMatch = sub.match(/^\$\{AndIfNot\}\s+(.+)$/)
        if (orMatch) {
          result = result || evalCondition(orMatch[1])
          cursor += 1
        } else if (andMatch) {
          result = result && evalCondition(andMatch[1])
          cursor += 1
        } else if (andNotMatch) {
          result = result && !evalCondition(andNotMatch[1])
          cursor += 1
        } else {
          break
        }
      }
      return { result, bodyStart: cursor }
    }

    while (ip < statements.length) {
      steps += 1
      assert.ok(steps < 50000, 'NSIS execution exceeded step limit')
      const line = statements[ip]

      if (/^\$\{If(?:Not)?\}(?:\s|$)/.test(line)) {
        const endIf = findMatchingEndIf(statements, ip)
        let cursor = ip
        let taken = false
        while (cursor < endIf) {
          const curLine = statements[cursor]
          if (curLine === '${Else}') {
            ip = cursor + 1
            taken = true
            break
          }
          const { result, bodyStart } = evalCompoundCondition(curLine, cursor + 1)
          let nextBranch = endIf
          let depth = 0
          for (let j = cursor + 1; j < endIf; j += 1) {
            if (/^\$\{If(?:Not)?\}(?:\s|$)/.test(statements[j])) depth += 1
            else if (/^\$\{EndIf\}$/.test(statements[j])) depth -= 1
            else if (depth === 0 && (/^\$\{ElseIf\}(?:\s|$)/.test(statements[j]) || statements[j] === '${Else}')) {
              nextBranch = j
              break
            }
          }
          if (result) {
            ip = bodyStart
            taken = true
            break
          }
          cursor = nextBranch
        }
        if (!taken) ip = endIf + 1
        continue
      }

      if (/^\$\{ElseIf\}(?:\s|$)/.test(line) || line === '${Else}') {
        // Reached the end of a taken branch; jump to matching ${EndIf}
        let depth = 1
        let j = ip + 1
        while (j < statements.length && depth > 0) {
          if (/^\$\{If(?:Not)?\}(?:\s|$)/.test(statements[j])) depth += 1
          else if (/^\$\{EndIf\}$/.test(statements[j])) depth -= 1
          j += 1
        }
        ip = j
        continue
      }

      if (line === '${EndIf}') {
        ip += 1
        continue
      }

      if (line === '${Do}') {
        const loopEnd = findMatchingLoop(statements, ip)
        loopStack.push({ start: ip, end: loopEnd, whileCond: null })
        ip += 1
        continue
      }

      const doWhileMatch = line.match(/^\$\{DoWhile\}\s+(.+)$/)
      if (doWhileMatch) {
        const loopEnd = findMatchingLoop(statements, ip)
        if (evalCondition(doWhileMatch[1])) {
          loopStack.push({ start: ip, end: loopEnd, whileCond: doWhileMatch[1] })
          ip += 1
        } else {
          ip = loopEnd + 1
        }
        continue
      }

      if (line === '${ExitDo}') {
        const loop = loopStack.pop()
        assert.ok(loop, '${ExitDo} outside loop')
        ip = loop.end + 1
        continue
      }

      if (line === '${Loop}') {
        const loop = loopStack[loopStack.length - 1]
        assert.ok(loop, '${Loop} outside loop')
        if (loop.whileCond === null || evalCondition(loop.whileCond)) {
          ip = loop.start + 1
        } else {
          loopStack.pop()
          ip += 1
        }
        continue
      }

      if (line === 'ClearErrors') {
        errorFlag = false
        ip += 1
        continue
      }
      if (line === 'SetErrors') {
        errorFlag = true
        ip += 1
        continue
      }
      if (line === 'Return') return { outcome: 'return', errorLevel, vars }
      if (line === 'Quit') return { outcome: 'quit', errorLevel, vars }
      if (line === 'Abort' || line.startsWith('Abort ')) return { outcome: 'abort', errorLevel, vars }

      const setErrMatch = line.match(/^SetErrorLevel\s+(\d+)$/)
      if (setErrMatch) {
        errorLevel = Number(setErrMatch[1])
        ip += 1
        continue
      }

      const msgMatch = line.match(/^MessageBox\s+([^\s]+)\s+"([^"]*)"(.*)$/)
      if (msgMatch) {
        const tailArgs = parseNsisArguments(msgMatch[3].trim())
        const defaultReply = tailArgs[0] === '/SD' ? tailArgs.splice(0, 2)[1] : null
        if (!silent || !defaultReply) messageBoxes.push({ flags: msgMatch[1], text: expandVars(msgMatch[2]) })
        const reply = silent && defaultReply ? defaultReply : messageBoxReply
        if (reply && tailArgs.length >= 2) {
          const replyIdx = tailArgs.indexOf(reply)
          if (replyIdx !== -1 && tailArgs[replyIdx + 1]) {
            const label = tailArgs[replyIdx + 1]
            assert.ok(labels.has(label), `unknown MessageBox label ${label}`)
            ip = labels.get(label)
            continue
          }
        }
        ip += 1
        continue
      }

      const detailMatch = line.match(/^DetailPrint\s+"([^"]*)"/)
      if (detailMatch) {
        detailPrints.push(expandVars(detailMatch[1]))
        ip += 1
        continue
      }

      if (line.startsWith('Sleep ')) {
        ip += 1
        continue
      }

      if (line.startsWith('SetShellVarContext ')) {
        const current = line === 'SetShellVarContext current'
        vars.set('SMPROGRAMS', current ? 'C:\\UserPrograms' : 'C:\\CommonPrograms')
        vars.set('DESKTOP', current ? 'C:\\UserDesktop' : 'C:\\CommonDesktop')
        ip += 1
        continue
      }

      const strLenMatch = line.match(/^StrLen\s+\$([A-Za-z0-9_]+)\s+(.+)$/)
      if (strLenMatch) {
        vars.set(strLenMatch[1], String(evalAtom(strLenMatch[2]).length))
        ip += 1
        continue
      }

      const gotoMatch = line.match(/^Goto\s+([A-Za-z0-9_.]+)$/)
      if (gotoMatch) {
        assert.ok(labels.has(gotoMatch[1]), `unknown label ${gotoMatch[1]}`)
        ip = labels.get(gotoMatch[1])
        continue
      }

      const strCmpMatch = line.match(/^StrCmp\s+(.+)$/)
      if (strCmpMatch) {
        const args = parseNsisArguments(strCmpMatch[1])
        const left = evalAtom(args[0])
        const right = evalAtom(args[1])
        const jumpTrue = args[2]
        const jumpFalse = args[3]
        const target = String(left).toLowerCase() === String(right).toLowerCase() ? jumpTrue : jumpFalse
        if (target && target !== '0') {
          assert.ok(labels.has(target), `unknown StrCmp label ${target}`)
          ip = labels.get(target)
          continue
        }
        ip += 1
        continue
      }

      const strCpyMatch = line.match(/^StrCpy\s+(.+)$/)
      if (strCpyMatch) {
        const args = parseNsisArguments(strCpyMatch[1])
        const targetVar = args[0].slice(1)
        let val = evalAtom(args[1])
        const maxLenRaw = args[2] !== undefined ? evalAtom(args[2]) : ''
        const offsetRaw = args[3] !== undefined ? evalAtom(args[3]) : ''
        const offset = offsetRaw === '' ? 0 : Number(offsetRaw)
        const start = offset < 0 ? Math.max(0, val.length + offset) : offset
        val = val.slice(start)
        if (maxLenRaw !== '') {
          const maxLen = Number(maxLenRaw)
          val = maxLen < 0 ? val.slice(0, Math.max(0, val.length + maxLen)) : val.slice(0, maxLen)
        }
        vars.set(targetVar, val)
        ip += 1
        continue
      }

      const intOpMatch = line.match(/^IntOp\s+\$([A-Za-z0-9_]+)\s+([^\s]+)\s+([+\-|&])\s+([^\s]+)$/)
      if (intOpMatch) {
        const [, targetVar, leftRaw, op, rightRaw] = intOpMatch
        const left = Number(evalAtom(leftRaw))
        const right = Number(evalAtom(rightRaw))
        const computed = op === '+' ? left + right : op === '-' ? left - right : op === '|' ? (left | right) : (left & right)
        vars.set(targetVar, String(computed))
        ip += 1
        continue
      }

      const strContainsMatch = line.match(/^\$\{StrContains\}\s+\$([A-Za-z0-9_]+)\s+(.+)$/)
      if (strContainsMatch) {
        const args = parseNsisArguments(strContainsMatch[2])
        const needle = evalAtom(args[0])
        const haystack = evalAtom(args[1])
        const matched = String(haystack).toLowerCase().includes(String(needle).toLowerCase())
        vars.set(strContainsMatch[1], matched ? needle : '')
        ip += 1
        continue
      }

      const readRegStrMatch = line.match(/^ReadRegStr\s+\$([A-Za-z0-9_]+)\s+([^\s]+)\s+(.+)$/)
      if (readRegStrMatch) {
        const [, outVar, root, rest] = readRegStrMatch
        const args = parseNsisArguments(rest)
        const entry = readRegEntry(root, expandVars(args[0]), expandVars(args[1]))
        if (!entry || entry.type !== 'REG_SZ') {
          errorFlag = true
          vars.set(outVar, '')
        } else {
          vars.set(outVar, String(entry.value))
        }
        ip += 1
        continue
      }

      const readRegDwordMatch = line.match(/^ReadRegDWORD\s+\$([A-Za-z0-9_]+)\s+([^\s]+)\s+(.+)$/)
      if (readRegDwordMatch) {
        const [, outVar, root, rest] = readRegDwordMatch
        const args = parseNsisArguments(rest)
        const entry = readRegEntry(root, expandVars(args[0]), expandVars(args[1]))
        if (!entry || entry.type !== 'REG_DWORD') {
          errorFlag = true
          vars.set(outVar, '')
        } else {
          vars.set(outVar, String(entry.value))
        }
        ip += 1
        continue
      }

      const enumRegMatch = line.match(/^EnumRegValue\s+\$([A-Za-z0-9_]+)\s+([^\s]+)\s+(.+)$/)
      if (enumRegMatch) {
        const [, outVar, root, rest] = enumRegMatch
        const args = parseNsisArguments(rest)
        const subkey = expandVars(args[0])
        const idx = Number(evalAtom(args[1]))
        const keyEntries = registry[resolveRootKey(root)]?.[subkey]
        const names = keyEntries ? Object.keys(keyEntries) : []
        vars.set(outVar, idx >= 0 && idx < names.length ? names[idx] : '')
        ip += 1
        continue
      }

      const writeRegMatch = line.match(/^WriteReg(Str|DWORD)\s+([^\s]+)\s+(.+)$/)
      if (writeRegMatch) {
        const [, kind, root, rest] = writeRegMatch
        const args = parseNsisArguments(rest)
        const subkey = expandVars(args[0])
        const name = expandVars(args[1])
        const val = kind === 'DWORD' ? Number(evalAtom(args[2])) : expandVars(args[2])
        writeRegEntry(root, subkey, name, kind === 'DWORD' ? 'REG_DWORD' : 'REG_SZ', val)
        ip += 1
        continue
      }

      const deleteRegMatch = line.match(/^DeleteRegKey\s+([^\s]+)\s+(.+)$/)
      if (deleteRegMatch) {
        const rk = resolveRootKey(deleteRegMatch[1])
        const subkey = expandVars(unquoteNsis(deleteRegMatch[2].trim()))
        if (registry[rk]) delete registry[rk][subkey]
        ip += 1
        continue
      }

      const findFirstMatch = line.match(/^FindFirst\s+\$([A-Za-z0-9_]+)\s+\$([A-Za-z0-9_]+)\s+(.+)$/)
      if (findFirstMatch) {
        const [, handleVar, outVar, patternRaw] = findFirstMatch
        const pattern = expandVars(unquoteNsis(patternRaw.trim()))
        const dir = normalizeWinPath(pattern.replace(/\\\*\.?\*?$/, ''))
        const entries = disk.get(dir) ? [...disk.get(dir)] : []
        const handle = String(nextFindId++)
        findHandles.set(handle, { entries, index: 0 })
        vars.set(handleVar, handle)
        vars.set(outVar, entries.length > 0 ? entries[0] : '')
        if (entries.length > 0) findHandles.get(handle).index = 1
        ip += 1
        continue
      }

      const findNextMatch = line.match(/^FindNext\s+\$([A-Za-z0-9_]+)\s+\$([A-Za-z0-9_]+)$/)
      if (findNextMatch) {
        const state = findHandles.get(vars.get(findNextMatch[1]))
        if (state && state.index < state.entries.length) {
          vars.set(findNextMatch[2], state.entries[state.index])
          state.index += 1
        } else {
          vars.set(findNextMatch[2], '')
        }
        ip += 1
        continue
      }

      const findCloseMatch = line.match(/^FindClose\s+\$([A-Za-z0-9_]+)$/)
      if (findCloseMatch) {
        findHandles.delete(vars.get(findCloseMatch[1]))
        ip += 1
        continue
      }

      const createDirMatch = line.match(/^CreateDirectory\s+(.+)$/)
      if (createDirMatch) {
        const dir = normalizeWinPath(expandVars(unquoteNsis(createDirMatch[1].trim())))
        if (!disk.has(dir)) disk.set(dir, [])
        ip += 1
        continue
      }

      const pushMatch = line.match(/^Push\s+(.+)$/)
      if (pushMatch) {
        stack.push(evalAtom(pushMatch[1]))
        ip += 1
        continue
      }

      const popMatch = line.match(/^Pop\s+\$([A-Za-z0-9_]+)$/)
      if (popMatch) {
        assert.ok(stack.length > 0, `Pop from empty stack on: ${line}`)
        vars.set(popMatch[1], stack.pop())
        ip += 1
        continue
      }

      const exchMatch = line.match(/^Exch\s+\$([A-Za-z0-9_]+)$/)
      if (exchMatch) {
        assert.ok(stack.length > 0, `Exch on empty stack on: ${line}`)
        const top = stack.pop()
        stack.push(vars.get(exchMatch[1]))
        vars.set(exchMatch[1], top)
        ip += 1
        continue
      }

      const cleanupMatch = line.match(/^ExecWait\s+'([^']+)' \$R0$/)
      if (cleanupMatch) {
        execCalls.push(expandVars(cleanupMatch[1]))
        errorFlag = cleanupExitCode === null
        if (!errorFlag) vars.set('R0', String(cleanupExitCode))
        ip += 1
        continue
      }

      const nsExecMatch = line.match(/^nsExec::Exec\s+`([^`]*)`$/)
      if (nsExecMatch) {
        const cmd = expandVars(nsExecMatch[1])
        execCalls.push(cmd)
        stack.push('0')
        ip += 1
        continue
      }

      const callMatch = line.match(/^Call\s+([A-Za-z0-9_.]+)$/)
      if (callMatch) {
        const fnName = callMatch[1]
        if (Object.hasOwn(nativeFunctions, fnName)) {
          assert.ok(compiled.functions.has(fnName), 'missing native function ' + fnName)
          nativeFunctions[fnName](vars)
          ip += 1
          continue
        }
        if (fnName === 'xingmangLockInstallDirectory') {
          stack.pop()
          ip += 1
          continue
        }
        if (fnName === 'xingmangCheckPreviousExecutable') {
          vars.set('R0', fileExists(vars.get('R0')) ? '1' : '0')
          ip += 1
          continue
        }
        if (fnName === 'uninstallOldVersion') {
          const res = uninstallOldVersionImpl(stack.pop())
          errorFlag = Boolean(res.errors)
          vars.set('R0', String(res.exitCode ?? 0))
          ip += 1
          continue
        }
        const fnBody = compiled.functions.get(fnName)
        assert.ok(fnBody, `missing function ${fnName}`)
        const subResult = executeStatements(fnBody)
        if (subResult.outcome !== 'return' && subResult.outcome !== 'done') return subResult
        ip += 1
        continue
      }

      if (systemCall && line.startsWith('System::')) {
        systemCall(line, vars, stack)
        ip += 1
        continue
      }
      throw new Error(`unhandled NSIS statement: ${line}`)
    }
    return { outcome: 'done', errorLevel, vars }
  }

  return {
    vars,
    registry,
    disk,
    execCalls,
    messageBoxes,
    detailPrints,
    compiled,
    setErrors: () => { errorFlag = true },
    runMacro: (name, args = []) => executeStatements(compiled.expandMacroLines(name, args)),
    runFunction: (name) => {
      const fnBody = compiled.functions.get(name)
      assert.ok(fnBody, `missing function ${name}`)
      return executeStatements(fnBody)
    },
  }
}

test('the clear-login choice describes both the records erased and the work kept', () => {
  const welcome = macroBody('customUnWelcomePage') + functionBody('un.xingmangWelcomeShow')
  for (const text of ['密码', '开票', '画图', '邮件汇报', 'DeepSeek', '手机遥控', '保留', '对话', '作品', '工具']) {
    assert.ok(welcome.includes(text), text)
  }
})

function cleanupNotice(code, clear, installed = true, silent = false) {
  const installDir = 'C:\\Program Files\\App'
  const rt = createNsisRuntime({
    installDir, buildUninstaller: true, cleanupExitCode: code, silent,
    disk: new Map([[installDir, installed ? [HISTORICAL_EXECUTABLE] : []]]),
  })
  rt.vars.set('xingmangClearLogin', clear ? '1' : '0')
  rt.vars.set('R0', 'saved')
  rt.vars.set('R1', 'first')
  rt.vars.set('R2', 'second')
  assert.ok(['return', 'done'].includes(rt.runFunction('un.xingmangUninstallCleanup').outcome))
  assert.equal(rt.vars.get('R0'), 'saved')
  assert.equal(rt.vars.get('R1'), 'first')
  assert.equal(rt.vars.get('R2'), 'second')
  assert.equal(rt.execCalls.length, installed ? 1 : 0)
  if (installed) assert.equal(rt.execCalls[0].includes('--xingmang-clear-login'), clear)
  if (installed) assert.equal(rt.execCalls[0].includes(' xingmang-record-status-v1 '), clear)
  assert.ok(rt.messageBoxes.length <= 1)
  return rt.messageBoxes[0]?.text ?? ''
}

test('a checked uninstall requires a completed cleanup before reporting only non-login failures', () => {
  for (const code of [0, 1, 2, 5, 16, 64, 65536 + 8, -1073741819]) {
    assert.match(cleanupNotice(code, true), /无法确认登录记录/)
    assert.doesNotMatch(cleanupNotice(code, true), /未报错/)
  }
  for (const code of [1, 2, 5, 64, 71]) {
    assert.match(cleanupNotice(65536 | code, true), /登录记录清理未报错/)
  }
  assert.equal(cleanupNotice(65536, true), '')
})

test('the uninstaller lists only the record categories left behind in one warning', () => {
  const categories = ['星芒账号和密码', '手机遥控记录', '开票登录记录', '邮件汇报', '内置画图技能', 'DeepSeek 账号记录']
  for (const [index, name] of categories.entries()) {
    const code = 65536 | 16 | (128 << index)
    const message = cleanupNotice(code, true)
    assert.deepEqual(categories.filter((label) => message.includes(label)), [name])
    assert.equal(cleanupNotice(code, false), '')
  }
  const combined = cleanupNotice(65536 | 16 | 512 | 1024 | 2048 | 1, true)
  assert.deepEqual(categories.filter((label) => combined.includes(label)), categories.slice(2, 5))
  const unknown = cleanupNotice(65536 | 16 | 8192 | 256, true)
  assert.match(unknown, /无法确认.*账号/)
  assert.match(unknown, /保留/)
  assert.deepEqual(categories.filter((label) => unknown.includes(label)), categories.slice(1))
})

test('an explicitly requested clear reports partial cleanup, another user and missing helpers without blocking', () => {
  assert.equal(cleanupNotice(65536, true), '')
  for (const code of [16, 17, 80, 32, 8, 2, 4, null, 65552, 65553, 65616, 73744]) {
    assert.equal(cleanupNotice(code, false), '')
    assert.equal(cleanupNotice(code, true, true, true), '')
    const message = cleanupNotice(code, true)
    assert.match(message, /登录记录/)
    assert.match(message, /重新安装|重装|联系.*客服/)
    if (code === 32) assert.match(message, /另一个管理员|原.*账号/)
    if ([16, 17, 80, 65552, 65553, 65616].includes(code)) assert.match(message, /没能|未能|未全部|没清|未清/)
    if (code === 2) assert.match(message, /开机/)
  }
  assert.equal(cleanupNotice(0, false, false), '')
  assert.match(cleanupNotice(0, true, false), /登录记录/)
  const dialogs = functionBody('un.xingmangUninstallCleanup').split('\n').filter((line) => /^\s*MessageBox /.test(line))
  assert.ok(dialogs.length > 0)
  for (const line of dialogs) assert.match(line, /\/SD IDOK\s*$/)
})

function buildRegistryForVersion({
  version,
  installDir = 'C:\\Program Files\\xingmang-ai-manager',
  executableName = HISTORICAL_EXECUTABLE,
  uninstallerName = HISTORICAL_UNINSTALLER,
  extraEntries = [],
  omitEntries = [],
  formatValue,
  includeLegacyFormatString = false,
  extraRegistryValues = {},
} = {}) {
  const patch = Number(version.split('.')[2])
  const baseList = version.startsWith('0.2.') && patch < 23 ? HISTORY_43_FILES : HISTORY_45_FILES
  const omitted = new Set(omitEntries)
  const entries = [
    ...baseList.filter((name) => !omitted.has(name)),
    ...(omitted.has(executableName) ? [] : [executableName]),
    ...(omitted.has(uninstallerName) ? [] : [uninstallerName]),
    ...extraEntries,
  ]
  const manifestKey = { Count: { type: 'REG_DWORD', value: entries.length } }
  if (formatValue !== undefined) {
    manifestKey.Format = { type: 'REG_DWORD', value: formatValue }
  } else if (includeLegacyFormatString) {
    manifestKey.Format = { type: 'REG_SZ', value: '2' }
  } else if (version.startsWith('1.') || (version.startsWith('0.2.') && patch >= 25)) {
    manifestKey.Format = { type: 'REG_DWORD', value: 2 }
  }
  entries.forEach((entry, index) => {
    manifestKey[String(index)] = { type: 'REG_SZ', value: entry }
  })
  for (const [k, v] of Object.entries(extraRegistryValues)) {
    manifestKey[k] = v
  }
  return {
    HKLM: {
      'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.xingmang.ai.manager': {
        UninstallString: { type: 'REG_SZ', value: `"${installDir}\\${uninstallerName}" /allusers` },
        DisplayVersion: { type: 'REG_SZ', value: version },
      },
      'Software\\com.xingmang.ai.manager': {
        InstallLocation: { type: 'REG_SZ', value: installDir },
      },
      'Software\\com.xingmang.ai.manager\\InstalledEntries': manifestKey,
    },
    HKCU: {},
  }
}

function buildDiskForVersion(version, installDir = 'C:\\Program Files\\xingmang-ai-manager', filesOverride) {
  const patch = Number(version.split('.')[2])
  const baseList = version.startsWith('0.2.') && patch < 23 ? HISTORY_43_FILES : HISTORY_45_FILES
  const files = filesOverride ?? [...baseList, HISTORICAL_EXECUTABLE, HISTORICAL_UNINSTALLER]
  return new Map([[installDir, files]])
}

// Execute the real preflight and post-install branches. Only the native handle/COM
// operations are doubles. The old uninstaller has already moved the files, leaving
// the source directories behind, before the installer writes the new HKLM record.
const oldFolder = 'C:\\Program Files\\xingmang-ai-manager'
const newFolder = 'D:\\Apps\\xingmang-ai-manager'
const packageFolders = [
  'locales',
  'resources\\bundled-catalog\\cli-hooks',
  'resources\\bundled-catalog\\cli-status-line',
  'resources\\bundled-catalog\\project-instructions',
  'resources\\bundled-catalog',
  'resources\\bundled-skills\\xingmang-ai\\scripts',
  'resources\\bundled-skills\\xingmang-ai',
  'resources\\bundled-skills',
  'resources\\update-handoff',
  'resources',
  '',
]

function simulateRelocation({
  previous = oldFolder, destination = newFolder, version = '0.9.2', installMode = 'all',
  omitEntries = [], fresh = false, oldExeRemains = false, newExeMissing = false,
  extra = [], failedUninstall = false, missingBefore = false, desktopUser = '1',
  withAcceleration = version === '0.2.27', nextVersion = version === '0.9.2' ? '0.2.27' : '0.9.2',
} = {}) {
  const registry = buildRegistryForVersion({ version, installDir: previous, formatValue: 2, omitEntries })
  const perUser = buildRegistryForVersion({ version: '0.2.27', installDir: 'E:\\Other\\xingmang-ai-manager' })
  registry.HKCU = perUser.HKLM
  if (fresh) registry.HKLM = {}
  const disk = buildDiskForVersion(version, previous)
  if (missingBefore) disk.delete(previous)
  const acceleration = 'resources\\acceleration'
  if (withAcceleration) disk.set(path.win32.join(previous, acceleration), ['manifest.json', 'mihomo.exe', 'profile.yaml'])
  const links = []
  const attempts = []
  const layout = withAcceleration ? [acceleration, ...packageFolders] : packageFolders
  const directories = new Set([...layout, ...extra].map(relative => path.win32.join(previous, relative)))
  const runtime = createNsisRuntime({
    installDir: destination, installMode, registry, disk,
    nativeFunctions: {
      xingmangInstallerIsDesktopUser(vars) {
        vars.set('R0', desktopUser)
      },
      xingmangRetargetUserShortcut(vars) {
        assert.equal(vars.get('9'), vars.get('R0').startsWith('C:\\UserPrograms\\') ? 'menu' : 'desktop')
        links.push([vars.get('R0'), vars.get('xingmangPreviousExe'), vars.get('appExe')])
      },
      xingmangRemoveEmptyDirectory(vars) {
        const directory = vars.get('R0')
        attempts.push(directory)
        // FileDispositionInfo on a directory refuses even a single hidden child.
        if (![...directories].some(entry => entry.startsWith(directory + '\\'))) directories.delete(directory)
      },
    },
  })
  assert.equal(runtime.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'done')
  assert.equal(runtime.runMacro('xingmangCheckPreviousInstall', ['HKCU']).outcome, 'done')
  runtime.vars.set('R0', '0')
  if (failedUninstall) runtime.setErrors()
  runtime.runFunction('xingmangHandleOldUninstallResult')
  registry.HKLM = buildRegistryForVersion({ version: nextVersion, formatValue: 2, installDir: destination }).HKLM
  disk.delete(path.win32.join(previous, acceleration))
  if (!oldExeRemains) disk.delete(previous)
  if (!newExeMissing) disk.set(destination, [HISTORICAL_EXECUTABLE])
  runtime.runFunction('xingmangFinishRelocation')
  return { links, attempts, directories, vars: runtime.vars }
}

test('a move repairs the current-user menu and desktop links before launch even when the public ones exist', () => {
  const install = macroBody('customInstall')
  assert.match(install, /Call xingmangFinishRelocation/)
  assert.ok(install.indexOf('Call xingmangFinishRelocation') < install.indexOf('${IfNot} ${isUpdated}'))
  for (const version of ['0.2.27', '0.9.2']) {
    const { links, vars } = simulateRelocation({ version })
    // The desktop link is the fallback customInstall leaves when the public
    // desktop refuses writes. The old uninstaller runs with --updated and keeps
    // it, and the create-if-missing step then skips it (A1-1).
    assert.deepEqual(links, ['C:\\UserPrograms', 'C:\\UserDesktop'].map(folder => [
      path.win32.join(folder, '星芒AI管理工具.lnk'),
      path.win32.join(oldFolder, HISTORICAL_EXECUTABLE),
      path.win32.join(newFolder, HISTORICAL_EXECUTABLE),
    ]))
    assert.equal(vars.get('SMPROGRAMS'), 'C:\\CommonPrograms')
    assert.equal(vars.get('DESKTOP'), 'C:\\CommonDesktop')
  }
})

test('a move tries only known package directories, children first, and respects the old manifest', () => {
  const expected = packageFolders.map(relative => path.win32.join(oldFolder, relative))
  const clean = simulateRelocation()
  assert.deepEqual(clean.attempts, expected)
  assert.equal(clean.directories.size, 0)
  const kept = simulateRelocation({
    omitEntries: ['locales'],
    extra: ['resources\\bundled-skills\\xingmang-ai\\scripts\\.notes', 'resources\\other-empty', 'personal', 'resources-old'],
  })
  assert.deepEqual(kept.attempts, expected.slice(1))
  assert.deepEqual(kept.directories, new Set([
    '', 'locales', 'resources', 'resources\\other-empty', 'resources\\bundled-skills',
    'resources\\bundled-skills\\xingmang-ai', 'resources\\bundled-skills\\xingmang-ai\\scripts',
    'resources\\bundled-skills\\xingmang-ai\\scripts\\.notes', 'personal', 'resources-old',
  ].map(relative => path.win32.join(oldFolder, relative))))
})

test('every folder the packaging config ships under resources is on the cleanup list', () => {
  // A folder added to the package later would be left behind, empty, after a
  // move, with nothing else turning red (A1-2).
  const config = require('../electron-builder.config.cjs')
  const shipped = new Set(['resources'])
  for (const { from, to } of [...(config.extraResources ?? []), ...(config.win.extraResources ?? [])]) {
    const source = path.join(root, from)
    const nested = fs.existsSync(source) && fs.statSync(source).isDirectory()
      ? fs.readdirSync(source, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => path.relative(source, path.join(entry.parentPath, entry.name)))
      : []
    // A single file lands in its parent folder; a folder lands under its own name.
    const target = nested.length > 0 || !path.extname(to) ? to : path.dirname(to)
    for (const relative of ['', ...nested]) {
      let folder = path.win32.join('resources', target, relative.replaceAll(path.sep, '\\'))
      while (folder !== 'resources' && folder !== '.') {
        shipped.add(folder)
        folder = path.win32.dirname(folder)
      }
    }
  }
  const listed = new Set([...packageFolders, 'resources\\acceleration'])
  assert.ok(shipped.size > 5, 'the config lists the folders this test is about')
  assert.deepEqual([...shipped].filter(folder => !listed.has(folder)), [])
})

test('release-only acceleration is pruned only when the old bundle was present and the directory is empty', () => {
  const acceleration = 'resources\\acceleration'
  const release = simulateRelocation({ version: '0.2.27' })
  assert.equal(release.directories.size, 0)
  const kept = simulateRelocation({ version: '0.2.27', extra: [acceleration + '\\keep.txt'] })
  assert.deepEqual(kept.directories, new Set(
    ['', 'resources', acceleration, acceleration + '\\keep.txt'].map(relative => path.win32.join(oldFolder, relative)),
  ))
  const customerFolder = simulateRelocation({ version: '0.9.2', extra: [acceleration] })
  assert.ok(!customerFolder.attempts.includes(path.win32.join(oldFolder, acceleration)))
  assert.ok(customerFolder.directories.has(path.win32.join(oldFolder, acceleration)))
})

test('a custom old /D= directory can own the shortcut without authorizing directory cleanup', () => {
  const previous = 'D:\\用户自选文件夹'
  const result = simulateRelocation({ previous, destination: oldFolder })
  assert.deepEqual(result.links, ['C:\\UserPrograms', 'C:\\UserDesktop'].map(folder => [
    path.win32.join(folder, '星芒AI管理工具.lnk'), path.win32.join(previous, HISTORICAL_EXECUTABLE),
    path.win32.join(oldFolder, HISTORICAL_EXECUTABLE),
  ]))
  assert.deepEqual(result.attempts, [])
})

test('only the interactive user can have a shortcut repaired, even under alternate-account UAC', () => {
  for (const desktopUser of ['0', '', 'unknown']) {
    const result = simulateRelocation({ desktopUser })
    assert.deepEqual(result.links, [])
    assert.equal(result.vars.has('SMPROGRAMS'), false)
    assert.equal(result.directories.size, 0)
  }
  const check = functionBody('xingmangInstallerIsDesktopUser')
  assert.match(check, /GetShellWindow\(\)[\s\S]*GetWindowThreadProcessId[\s\S]*OpenProcess\(i 0x1000,[\s\S]*EqualSid\(/)
  assert.match(check, /StrCpy \$R1 -1\s+Call xingmangReadProcessUser/)
  assert.match(functionBody('xingmangReadProcessUser'), /OpenProcessToken\(p R1, i 8,[\s\S]*GetTokenInformation\(p R3, i 1,/)
})

test('fresh, same-place, incomplete and non-machine installs never repair links or prune directories', () => {
  for (const options of [
    { fresh: true }, { installMode: 'CurrentUser' }, { destination: oldFolder.toUpperCase() },
    { previous: 'C:\\' }, { previous: 'C:\\Program Files' }, { previous: '\\\\host\\share\\xingmang-ai-manager' },
    { destination: '\\\\host\\share\\xingmang-ai-manager' }, { oldExeRemains: true }, { newExeMissing: true },
    { failedUninstall: true }, { missingBefore: true },
  ]) {
    const { links, attempts } = simulateRelocation(options)
    assert.deepEqual({ links, attempts }, { links: [], attempts: [] }, JSON.stringify(options))
  }
})

test('a matching name alone, an unrelated target, or a customized shortcut never authorizes a rewrite', () => {
  const rt = createNsisRuntime()
  const oldExe = path.win32.join(oldFolder, HISTORICAL_EXECUTABLE)
  rt.vars.set('xingmangPreviousDirectory', oldFolder)
  rt.vars.set('xingmangPreviousExe', oldExe)
  function owned({ target = oldExe, args = '', appId = 'com.xingmang.ai.manager', description = '',
    cwd = '', icon = '', iconIndex = '0' } = {}) {
    for (const [index, value] of [target, args, appId, description, cwd, icon, iconIndex].entries()) {
      rt.vars.set('R' + index, value)
    }
    rt.runFunction('xingmangIsManagedUserShortcut')
    return rt.vars.get('R7') === '1'
  }
  const fallback = { appId: '', description: '星芒AI管理工具', cwd: oldFolder, icon: oldExe }
  assert.ok(owned())
  assert.ok(owned(fallback))
  for (const candidate of [
    { target: oldExe + '.bak' }, { target: path.win32.join('D:\\Other', HISTORICAL_EXECUTABLE) },
    { args: '--customer' }, { icon: 'D:\\My.ico' }, { iconIndex: '2' }, { cwd: 'D:\\MyProjects' },
    { appId: '' }, { ...fallback, description: '' }, { ...fallback, icon: '' },
    { ...fallback, cwd: '' }, { ...fallback, appId: 'com.example.other' },
  ]) assert.equal(owned(candidate), false, JSON.stringify(candidate))
})

// W28: the public link was already there before the first launch of 0.2.27.
// Run the installer decision with only file handles, the desktop SID and COM faked.
function finishStartMenu({ common = {}, user = {}, desktopUser = '1', installMode = 'all',
  appPresent = true, appBytes = '1024', defaultPrograms = 'C:\\UserPrograms' } = {}) {
  const name = '星芒AI管理工具.lnk'
  const publicLink = path.win32.join('C:\\CommonPrograms', name)
  const userLink = path.win32.join('C:\\UserPrograms', name)
  const remaining = new Map([[publicLink, common], [userLink, user]].filter(([, link]) => link))
  const handles = new Map()
  const rt = createNsisRuntime({
    installMode,
    nativeFunctions: {
      xingmangInstallerIsDesktopUser(vars) { vars.set('R0', desktopUser) },
      xingmangOpenRelocationPath(vars) {
        const file = vars.get('R0')
        const isApp = file === vars.get('appExe')
        assert.equal(vars.get('R2'), isApp ? 'app' : file === publicLink ? 'publicMenu' : 'userMenu')
        const open = isApp ? appPresent : remaining.has(file) && !remaining.get(file).locked
        const handle = String(handles.size + 1)
        if (open) handles.set(handle, file)
        vars.set('R1', open ? handle : '-1')
        // Windows opens a case-only rename under the requested spelling. The
        // normalized handle path is the spelling actually stored on disk.
        const link = remaining.get(file)
        vars.set('R3', '\\\\?\\' + (link?.name ? path.win32.join(path.win32.dirname(file), link.name) : file))
        vars.set('R4', isApp ? appBytes : '256')
        vars.set('R5', '0')
        vars.set('R6', String(link?.attributes ?? 0x20))
      },
      xingmangReadMenuShortcut(vars) {
        const link = remaining.get(handles.get(vars.get('R1')))
        const { target = vars.get('appExe'), args = '', appId = 'com.xingmang.ai.manager',
          description = '', cwd = '', icon = '', index = '0' } = link
        const fields = [target, args, appId, description, cwd, icon, index]
        fields.forEach((value, i) => vars.set('R' + i, value))
        vars.set('4', String(link.toastType ?? 0))
        vars.set('R9', link.invalid ? '0' : '1')
      },
    },
    systemCall(line, vars) {
      if (line.includes('CompareStringOrdinal')) {
        const comparison = line.match(/CompareStringOrdinal\(w (R\d), i -1, w "([^"]+)", i -1, i 0\) i \.(R\d)/)
        assert.ok(comparison, line)
        vars.set(comparison[3], vars.get(comparison[1]) === comparison[2] ? '2' : '1')
      } else if (line.includes('SHGetFolderPathW')) {
        vars.set('R0', defaultPrograms)
        vars.set('R1', '0')
      } else if (line.includes('SetFileInformationByHandle')) {
        assert.deepEqual([...handles.values()], [vars.get('appExe'), publicLink, userLink])
        assert.equal(handles.get(vars.get('R1')), userLink)
        remaining.delete(userLink)
      } else {
        const close = line.match(/CloseHandle\(p ([Rr]\d)\)/)
        assert.ok(close, line)
        assert.ok(handles.delete(vars.get(close[1].replace(/^r/, ''))), line)
      }
    },
  })
  rt.vars.set('9', publicLink)
  assert.match(macroBody('customInstall'), /Call xingmangRemoveDuplicateStartMenu/)
  rt.runFunction('xingmangRemoveDuplicateStartMenu')
  assert.equal(handles.size, 0)
  if (rt.vars.has('SMPROGRAMS')) assert.equal(rt.vars.get('SMPROGRAMS'), 'C:\\CommonPrograms')
  assert.equal(remaining.get(publicLink), common || undefined)
  return [...remaining.keys()].map(file => path.win32.dirname(file))
}

test('an all-users install removes plain duplicates and keeps the only working menu entry', () => {
  const single = ['C:\\CommonPrograms']
  assert.deepEqual(finishStartMenu(), single, 'matching app IDs without a toast activator')
  const cwd = 'C:\\Program Files\\xingmang-ai-manager'
  const fallback = { appId: '', description: '星芒AI管理工具', cwd, icon: path.win32.join(cwd, HISTORICAL_EXECUTABLE) }
  assert.deepEqual(finishStartMenu({ user: fallback }), single, 'legacy fallback')
  assert.deepEqual(finishStartMenu({ user: null }), single, 'fresh install or second run')
  assert.deepEqual(finishStartMenu({ common: null }), ['C:\\UserPrograms'], 'only the fallback works')
  assert.deepEqual(finishStartMenu({ common: null, user: null }), [], 'deleted before silent update')
})

test('a missing app, another user, an unverified menu or a customized entry preserves the user link', () => {
  const both = ['C:\\CommonPrograms', 'C:\\UserPrograms']
  for (const opts of [{ appPresent: false }, { appBytes: '0' }, { desktopUser: '0' }, { installMode: 'current' },
    { defaultPrograms: 'C:\\Other' }]) assert.deepEqual(finishStartMenu(opts), both)
  for (const link of [{ locked: true }, { invalid: true }, { target: 'D:\\Other\\星芒AI管理工具.exe' },
    { args: '--customer' }, { cwd: 'D:\\Custom' }, { icon: 'D:\\Custom.ico' }, { index: '2' },
    { appId: 'other' }, { appId: '' }, { description: 'My custom menu entry' }]) {
    assert.deepEqual(finishStartMenu({ common: link }), both, JSON.stringify(link))
    assert.deepEqual(finishStartMenu({ user: link }), both, JSON.stringify(link))
  }
})

test('a case-only menu rename or edit is not a default link even on a case-insensitive volume', () => {
  const both = ['C:\\CommonPrograms', 'C:\\UserPrograms']
  for (const link of [{ name: '星芒ai管理工具.lnk' }, { name: '星芒AI管理工具.LNK' },
    { description: '星芒ai管理工具' }, { description: '星芒AI管理工具\u200b' }]) {
    assert.deepEqual(finishStartMenu({ user: link }), both, JSON.stringify(link))
    assert.deepEqual(finishStartMenu({ common: link }), both, JSON.stringify(link))
  }
  const cwd = 'C:\\Program Files\\xingmang-ai-manager'
  const fallback = { appId: '', description: '星芒ai管理工具', cwd, icon: path.win32.join(cwd, HISTORICAL_EXECUTABLE) }
  assert.deepEqual(finishStartMenu({ user: fallback }), both)
})

test('neither a hidden common link nor a hidden user link authorizes deletion', () => {
  const both = ['C:\\CommonPrograms', 'C:\\UserPrograms']
  for (const attributes of [0x02, 0x22, 0x06]) {
    assert.deepEqual(finishStartMenu({ common: { attributes } }), both)
    assert.deepEqual(finishStartMenu({ user: { attributes } }), both)
  }
})

test('the public fallback must carry the app identity and cannot replace a per-user toast registration', () => {
  const both = ['C:\\CommonPrograms', 'C:\\UserPrograms']
  const cwd = 'C:\\Program Files\\xingmang-ai-manager'
  const fallback = { appId: '', description: '星芒AI管理工具', cwd, icon: path.win32.join(cwd, HISTORICAL_EXECUTABLE) }
  assert.deepEqual(finishStartMenu({ common: fallback }), both)
  const common = { ...fallback, appId: 'com.xingmang.ai.manager' }
  assert.deepEqual(finishStartMenu({ common, user: fallback }), ['C:\\CommonPrograms'])
  // VT_CLSID, unexpected type, and failed property read. Electron looks in
  // the user's Programs folder even when the common link has the same ID.
  for (const toastType of [72, 31, -1]) {
    const user = { description: '星芒AI管理工具', cwd, toastType }
    assert.deepEqual(finishStartMenu({ common, user }), both)
    assert.deepEqual(finishStartMenu({ common: { ...common, toastType: 72 }, user }), both)
  }
})

test('elevated relocation uses only checked local handles and never follows or resolves a shell link', () => {
  const open = functionBody('xingmangOpenRelocationPath')
  assert.match(open, /GetDriveTypeW/)
  assert.match(open, /CreateFileW\(w R0, i 0x10080, i 3, p 0, i 3, i 0x2200000, p 0\) p \.R1/)
  assert.match(open, /CreateFileW\(w R0, i 0xC0000000, i 0, p 0, i 3, i 0x200000, p 0\) p \.R1/)
  assert.match(open, /GetFinalPathNameByHandleW\(p R1,/)
  assert.ok(open.includes('== "\\\\?\\$R0"'))
  assert.match(open, /GetFileInformationByHandle\(p R1,/)
  assert.match(open, /& 0x410/)
  assert.match(open, /\$R\d = 1\b/)
  const remove = functionBody('xingmangRemoveEmptyDirectory')
  assert.match(remove, /Call xingmangOpenRelocationPath[\s\S]*SetFileInformationByHandle\(p R1, i 4, \*i 1, i 4\)[\s\S]*CloseHandle\(p R1\)/)
  const nativeSource = fs.readFileSync(path.join(root, 'build', 'installer-relocation.nsh'), 'utf8')
    .split('\n').filter(line => !line.trim().startsWith('#')).join('\n')
  assert.doesNotMatch(nativeSource, /^\s*(?:Delete|RMDir|Rename|CopyFiles|CreateShortCut|FindFirst|FileOpen|Exec\w*|nsExec::|WinShell::)|IPersistFile|::Resolve\b/m)
  assert.match(nativeSource, /ReadFile\(p R1,/)
  assert.match(nativeSource, /WriteFile\(p R1,/)
  assert.match(nativeSource, /PKEY_AppUserModel_ID/)
  assert.match(nativeSource, /Call xingmangIsManagedUserShortcut[\s\S]*IShellLink::SetPath/)
  assert.doesNotMatch(nativeSource, /\$newDesktopLink|\$newStartMenuLink/)
})

test('xingmangPreviousPackage freezes historical executable and uninstaller names without current build variables', () => {
  const previous = include.match(/^!macro xingmangPreviousPackage$([\s\S]*?)^!macroend$/m)?.[1]
  assert.ok(previous, 'build/installer.nsh must define xingmangPreviousPackage')
  for (const forbidden of ['APP_EXECUTABLE_FILENAME', 'UNINSTALL_FILENAME', 'PRODUCT_FILENAME', 'APP_FILENAME']) {
    assert.equal(previous.includes(forbidden), false, `xingmangPreviousPackage must not reference ${forbidden}`)
  }
  for (const macroName of ['XINGMANG_HISTORY_43', 'XINGMANG_HISTORY_45']) {
    const define = include.match(new RegExp(`^!define ${macroName} "([^"]+)"$`, 'm'))?.[1]
    assert.ok(define && !define.includes('${'))
  }

  const branches = previous.split(/\$\{(?:If|ElseIf)\} /).slice(1)
  const covered = new Set()
  for (const branch of branches) {
    const versions = [...branch.matchAll(/\$R9 == "([^"]+)"/g)].map((m) => m[1])
    assert.ok(versions.length > 0)
    assert.ok(branch.includes(`${HISTORICAL_EXECUTABLE}|${HISTORICAL_UNINSTALLER}|`), branch)
    assert.ok(branch.includes(`StrCpy $xingmangManifestExecutable "${HISTORICAL_EXECUTABLE}"`), branch)
    assert.ok(branch.includes(`StrCpy $xingmangManifestUninstaller "${HISTORICAL_UNINSTALLER}"`), branch)
    for (const version of versions) covered.add(version)
  }
  assert.deepEqual([...covered], Array.from({ length: 9 }, (_, n) => `0.2.${19 + n}`))

  const check = include.match(/^!macro xingmangRequireInstalledEntries ROOT$([\s\S]*?)^!macroend$/m)?.[1]
  assert.ok(check)
  assert.match(check, /\$\{If\} \$R6 == \$xingmangManifestExecutable/)
  assert.match(check, /\$\{ElseIf\} \$R6 == \$xingmangManifestUninstaller/)
  assert.doesNotMatch(check, /\$\{If\} \$R6 == "\$\{APP_EXECUTABLE_FILENAME\}"/)
  assert.doesNotMatch(check, /\$\{ElseIf\} \$R6 == "\$\{UNINSTALL_FILENAME\}"/)

  const legacyCheck = include.match(/^!macro xingmangCheckLegacyFile ROOT$([\s\S]*?)^!macroend$/m)?.[1]
  assert.ok(legacyCheck)
  assert.ok(!legacyCheck.includes('APP_EXECUTABLE_FILENAME') && !legacyCheck.includes('UNINSTALL_FILENAME'))
  assert.match(legacyCheck, /\$\{IfNot\} \$\{FileExists\} "\$R0\\\$R2"/)
  assert.match(include, /0\.2\.28 发出后把它的清单也加进去，用真实安装包核对/)
})

test('renamed current build upgrades 0.2.19-0.2.27 using frozen historical filenames and rejects masquerading or tampering', () => {
  const renamedExe = '星芒 AI.exe'
  const renamedUninstaller = 'Uninstall 星芒 AI.exe'
  const renamedEntries = [...HISTORY_45_FILES, renamedExe]

  for (let patch = 19; patch <= 27; patch += 1) {
    const version = `0.2.${patch}`
    const runtime = createNsisRuntime({
      appExecutableFilename: renamedExe,
      uninstallFilename: renamedUninstaller,
      packageEntries: renamedEntries,
      uninstallerIcon: true,
      registry: buildRegistryForVersion({ version }),
      disk: buildDiskForVersion(version),
    })
    const result = runtime.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT'])
    assert.equal(result.outcome, 'done', `legitimate ${version} upgrade failed: ${JSON.stringify(runtime.messageBoxes)}`)
    assert.equal(runtime.messageBoxes.length, 0)
  }

  // Renamed exe/uninstaller masquerading inside 0.2.19-0.2.27 manifests must be rejected.
  for (const version of ['0.2.19', '0.2.22', '0.2.23', '0.2.24', '0.2.25', '0.2.27']) {
    for (const tampered of [
      { executableName: renamedExe },
      { uninstallerName: renamedUninstaller },
      { extraEntries: [renamedExe] },
      { extraEntries: [renamedUninstaller] },
      { extraEntries: ['uninstallerIcon.ico'] },
      { extraEntries: ['customer-notes.txt'] },
      { omitEntries: [HISTORICAL_EXECUTABLE] },
      { omitEntries: [HISTORICAL_UNINSTALLER] },
      { omitEntries: ['resources'] },
      { extraEntries: ['locales'] },
    ]) {
      const runtime = createNsisRuntime({
        appExecutableFilename: renamedExe,
        uninstallFilename: renamedUninstaller,
        packageEntries: renamedEntries,
        uninstallerIcon: true,
        registry: buildRegistryForVersion({ version, ...tampered }),
        disk: buildDiskForVersion(version),
      })
      const result = runtime.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT'])
      assert.equal(result.outcome, 'quit', `expected ${version} tampering ${JSON.stringify(tampered)} to quit`)
      assert.equal(result.errorLevel, 2)
      assert.match(runtime.messageBoxes[0]?.text ?? '', /无法核对星芒的安装清单/)
    }
  }

  // 0.2.19-0.2.22 vs 0.2.23-0.2.27 Electron layout & Format tampering checks.
  const wrong43Extra = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: buildRegistryForVersion({ version: '0.2.22', extraEntries: ['electron_wer.dll'] }),
    disk: buildDiskForVersion('0.2.22'),
  })
  assert.equal(wrong43Extra.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  const wrong45Extra = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: buildRegistryForVersion({ version: '0.2.27', extraEntries: ['dxil.dll'] }),
    disk: buildDiskForVersion('0.2.27'),
  })
  assert.equal(wrong45Extra.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  const legacyWithFormat = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: buildRegistryForVersion({ version: '0.2.24', formatValue: 2 }),
    disk: buildDiskForVersion('0.2.24'),
  })
  assert.equal(legacyWithFormat.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  const modernMissingFormat = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: {
      HKLM: (() => {
        const reg = buildRegistryForVersion({ version: '0.2.27' }).HKLM
        delete reg['Software\\com.xingmang.ai.manager\\InstalledEntries'].Format
        return reg
      })(),
      HKCU: {},
    },
    disk: buildDiskForVersion('0.2.27'),
  })
  assert.equal(modernMissingFormat.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  const legacyWithExtraRegValue = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: buildRegistryForVersion({
      version: '0.2.22',
      extraRegistryValues: { Rogue: { type: 'REG_SZ', value: 'x' } },
    }),
    disk: buildDiskForVersion('0.2.22'),
  })
  assert.equal(legacyWithExtraRegValue.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  // Missing historical exe on disk (even if renamed exe exists) fails 0.2.19-0.2.22 disk check.
  const installDir = 'C:\\Program Files\\xingmang-ai-manager'
  const missingHistoricalDisk = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: buildRegistryForVersion({ version: '0.2.21' }),
    disk: buildDiskForVersion('0.2.21', installDir, [...HISTORY_43_FILES, renamedExe, HISTORICAL_UNINSTALLER]),
  })
  const missingResult = missingHistoricalDisk.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT'])
  assert.equal(missingResult.outcome, 'quit')
  assert.equal(missingResult.errorLevel, 2)
  assert.match(missingHistoricalDisk.messageBoxes[0]?.text ?? '', /旧版的安装文件不完整/)

  // HKCU legacy 0.2.27 under per-machine installer also validates frozen filenames and rejects masquerading.
  const hkcuAllowed = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: { HKLM: {}, HKCU: buildRegistryForVersion({ version: '0.2.27' }).HKLM },
    disk: buildDiskForVersion('0.2.27'),
  })
  assert.equal(hkcuAllowed.runMacro('xingmangCheckPreviousInstall', ['HKCU']).outcome, 'done')

  const hkcuMasquerade = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    registry: {
      HKLM: {},
      HKCU: buildRegistryForVersion({ version: '0.2.27', executableName: renamedExe }).HKLM,
    },
    disk: buildDiskForVersion('0.2.27'),
  })
  assert.equal(hkcuMasquerade.runMacro('xingmangCheckPreviousInstall', ['HKCU']).outcome, 'quit')
})

// Run the real installer code with an in-memory process snapshot. Only Win32 API calls
// are replaced. In particular the doubles never choose the directory, owner or session.
function desktopSession({
  sessionId = 17, user = '测试 用户', domain = 'PC', processes = [], scanFailure = false,
  beforeScan, refuseClose = false, ...options
} = {}) {
  const buffers = new Map()
  const closed = []
  const handles = new Map()
  const registry = buildRegistryForVersion({ version: '0.2.27' })
  registry.HKCU = structuredClone(registry.HKLM)
  let snapshot, index, saved
  let scans = 0
  function handle(key) {
    assert.ok(handles.has(key), 'missing or prematurely closed handle ' + key)
    return handles.get(key)
  }
  const runtime = createNsisRuntime({
    registry,
    systemCall(line, vars, stack) {
      const set = (name, value) => vars.set(name, String(value))
      const ok = success => set('R0', success ? 1 : 0)
      const reg = name => name.startsWith('r') ? name.slice(1) : name
      if (line === 'System::Store "s"') {
        saved = [...vars].filter(([name]) => /^R?\d$/.test(name))
      } else if (line === 'System::Store "l"') {
        assert.equal(handles.size, 0)
        assert.equal(buffers.size, 0)
        for (const [name, value] of saved) vars.set(name, value)
      } else if (line.includes('GetCurrentProcessId() i .R8')) set('R8', 301)
      else if (line.includes('ProcessIdToSessionId(i R8, *i .R1) i .R0')) {
        assert.equal(vars.get('R8'), '301')
        set('R1', sessionId ?? 42)
        ok(sessionId !== null)
      } else if (line.includes('WTSQuerySessionInformationW')) {
        assert.equal(vars.get('R1'), String(sessionId))
        const [, field] = line.match(/\(p 0, i R1, i (5|7), \*p \.R2, \*i \.R3\) i \.R0/)
        const value = field === '5' ? user : domain
        ok(value !== null)
        if (value !== null) {
          buffers.set(field, value)
          set('R2', field)
          set('R3', 2 * (value.length + 1))
        }
      } else if (line.includes('lstrcpynW(w .R4, p R2, i 257)')) {
        set('R4', buffers.get(vars.get('R2')).slice(0, 256))
        set('R0', 3000)
      } else if (line.includes('StrPBrkW(w R4, w R5) p .R0')) {
        set('R0', [...vars.get('R4')].some(ch => vars.get('R5').includes(ch)) ? 3000 : 0)
      } else if (line.includes('WTSFreeMemory(p R2)')) {
        assert.ok(buffers.delete(vars.get('R2')))
      } else if (line.includes('CreateToolhelp32Snapshot(i 2, i 0) p .R2')) {
        beforeScan?.(++scans, processes)
        snapshot = [...processes]
        index = -1
        set('R2', scanFailure === true ? -1 : 500)
        if (scanFailure !== true) handles.set('500', snapshot)
      } else if (line.includes('*(i 556, i, i, p, i, i, i, i, i, &w260) p .R3')) {
        set('R3', 600)
        buffers.set('600', 'entry')
      } else if (/Process32(First|Next)W\(p R2, p R3\) i \.R4 \?e/.test(line)) {
        assert.equal(handle(vars.get('R2')), snapshot)
        assert.equal(buffers.get(vars.get('R3')), 'entry')
        assert.equal(line.includes('FirstW'), index === -1)
        index += 1
        set('R4', index < snapshot.length ? 1 : 0)
        stack.push(scanFailure === 'partial' ? '5' : '18')
      } else if (line.includes('*$R3(i, i, i .r0, p, i, i, i, i, i, &w260 .r1)')) {
        set('0', snapshot[index].pid ?? 1000 + index)
        set('1', snapshot[index].image)
      } else if (line.includes('OpenProcess(')) {
        const [, access] = line.match(/OpenProcess\(i (0x100[01]), i 0, i r0\) p \.R9/)
        const p = snapshot.find((item, i) => (item.pid ?? 1000 + i) === Number(vars.get('0')))
        assert.ok(p)
        set('R9', p.inaccessible ? 0 : 700)
        if (!p.inaccessible) handles.set('700', { process: p, access })
      } else if (line.includes('QueryFullProcessImageNameW(p R9, i 0, w .r2, *i 1024 r3) i .R0')) {
        const { process: p } = handle(vars.get('R9'))
        const location = p.directory === undefined ? oldFolder : p.directory
        const imagePath = location + '\\' + (p.actualImage ?? p.image)
        ok(Boolean(location) && imagePath.length < 1024)
        set('2', imagePath)
        set('3', imagePath.length)
      } else if (line.includes('CompareStringOrdinal(')) {
        const [, left, right, output] = line.match(/CompareStringOrdinal\(w (.\d), i -1, w (.\d), i -1, i 1\) i \.(.\d)/)
        const a = vars.get(reg(left)).toUpperCase()
        const b = vars.get(reg(right)).toUpperCase()
        set(reg(output), a === b ? 2 : a < b ? 1 : 3)
      } else if (line.includes('OpenProcessToken(p R9, i 8, *p .r5) i .R0')) {
        const { process: p } = handle(vars.get('R9'))
        ok(!p.noToken)
        set('5', 800)
        if (!p.noToken) handles.set('800', p)
      } else if (line.includes('GetTokenInformation(p r5, i 12, *i .r2, i 4, *i .r3) i .R0')) {
        const p = handle(vars.get('5'))
        set('2', p.session)
        ok(p.session !== null)
      } else if (line === 'System::Alloc 96') {
        stack.push('900')
        buffers.set('900', null)
      } else if (line.includes('GetTokenInformation(p r5, i 1, p r6, i 96, *i .r3) i .R0')) {
        assert.ok(buffers.has(vars.get('6')))
        const p = handle(vars.get('5'))
        buffers.set(vars.get('6'), p.account)
        ok(p.account !== undefined)
      } else if (line.includes('*$6(p .r7)')) {
        set('7', buffers.get(vars.get('6')) ?? '')
      } else if (line.includes('LookupAccountSidW(p 0, p r7, w .r8, *i 1024, w .r9, *i 1024, *i .r3) i .R0')) {
        const [tokenDomain, tokenUser] = vars.get('7').split('\\')
        ok(Boolean(tokenUser))
        set('3', 1)
        set('8', tokenUser ?? '')
        set('9', tokenDomain)
      } else if (line.includes('TerminateProcess(p R9, i 1) i .R0')) {
        const { process: p, access } = handle(vars.get('R9'))
        assert.equal(access, '0x1001')
        assert.ok(processes.includes(p))
        closed.push(p)
        if (!refuseClose) processes.splice(processes.indexOf(p), 1)
        ok(!refuseClose)
      } else if (line.includes('CloseHandle(')) {
        const [, name] = line.match(/CloseHandle\(p (.\d)\)/)
        assert.ok(handles.delete(vars.get(reg(name))))
      } else if (line.startsWith('System::Free ')) {
        assert.ok(buffers.delete(vars.get(line.split('$')[1])))
      } else {
        assert.fail(line)
      }
    },
    ...options,
  })
  // Retry tests normally enter after the installer preflight and the builder's first attempt.
  if (!options.buildUninstaller && !options.installDir) {
    runtime.vars.set('xingmangShellAppDirectory', oldFolder)
    runtime.vars.set('xingmangUserAppDirectory', oldFolder)
  }
  return { ...runtime, buffers, processes, closed }
}

test('a different installation never blocks a silent install or uninstall, even with the same desktop login', () => {
  for (const buildUninstaller of [false, true]) {
    const others = [newFolder, oldFolder + '-test', oldFolder + '\\archive'].map(directory => ({
      image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory,
    }))
    const rt = desktopSession({ buildUninstaller, silent: true, updated: true, processes: [...others] })
    assert.equal(rt.runMacro('customCheckAppRunning').outcome, 'done')
    assert.deepEqual(rt.processes, others)
    assert.deepEqual(rt.messageBoxes, [])
    assert.deepEqual(rt.execCalls, [])
  }
})

test('interactive confirmation and the final check select the exact executable in the destination', () => {
  for (const buildUninstaller of [false, true]) {
    for (const image of ['星芒 AI.exe', HISTORICAL_EXECUTABLE]) {
      const target = { image, account: 'PC\\测试 用户', session: 17, directory: newFolder }
      const other = { ...target, directory: oldFolder }
      const rt = desktopSession({
        buildUninstaller, installDir: newFolder, appExecutableFilename: '星芒 AI.exe',
        processes: [other, target], messageBoxReply: 'IDOK',
      })
      assert.equal(rt.runMacro('customCheckAppRunning').outcome, 'done')
      assert.deepEqual(rt.processes, [other])
      assert.equal(rt.messageBoxes.length, 1)
    }
  }
})

test('an unknown image path blocks handoff without attempting a close', () => {
  for (const hook of ['customCheckAppRunning', 'customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    const unknown = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory: null }
    const rt = desktopSession({
      processes: [unknown], messageBoxReply: hook === 'customCheckAppRunning' ? 'IDOK' : 'IDRETRY',
      uninstallOldVersionImpl: () => assert.fail('ownership was not established'),
    })
    rt.vars.set('R0', '2')
    assert.equal(rt.runMacro(hook).errorLevel, 2)
    assert.deepEqual(rt.processes, [unknown])
    assert.deepEqual(rt.closed, [])
    assert.deepEqual(rt.execCalls, [])
  }
})

test('a changed image, directory or owner at confirmation is checked again on a fresh handle', () => {
  const target = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, pid: 725 }
  for (const [change, expected] of [
    [{ actualImage: 'terminal.exe' }, 'done'], [{ directory: newFolder }, 'done'],
    [{ directory: null }, 'quit'], [{ account: 'OTHER\\测试 用户' }, 'quit'],
    [{ session: 18 }, 'quit'], [{ noToken: true }, 'quit'], [{ inaccessible: true }, 'quit'],
  ]) {
    const replacement = { ...target, ...change }
    const rt = desktopSession({
      processes: [target], messageBoxReply: 'IDOK',
      beforeScan(scan, list) { if (scan === 2) list[0] = replacement },
    })
    assert.equal(rt.runMacro('customCheckAppRunning').outcome, expected)
    assert.deepEqual(rt.processes, [replacement])
    assert.deepEqual(rt.closed, [])
  }
})

test('an incomplete enumeration or a newly busy target prevents handoff without closing another installation', () => {
  const target = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17 }
  const other = { ...target, directory: newFolder }
  for (const buildUninstaller of [true, false]) {
    const rt = desktopSession({
      processes: [other], buildUninstaller, silent: true,
      beforeScan(scan, list) { if (scan === 2) list.push(target) },
    })
    assert.equal(rt.runMacro('customCheckAppRunning').errorLevel, 2)
    assert.deepEqual(rt.processes, [other, target])
    assert.deepEqual(rt.closed, [])
    const partial = desktopSession({ processes: [other], buildUninstaller, silent: true, scanFailure: 'partial' })
    assert.equal(partial.runMacro('customCheckAppRunning').errorLevel, 2)
    assert.deepEqual(partial.closed, [])
  }
})

test('only the installer checks previously verified locations when the destination changes', () => {
  for (const buildUninstaller of [true, false]) {
    const outside = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory: 'E:\\other' }
    const old = { ...outside, directory: oldFolder }
    const rt = desktopSession({
      buildUninstaller, installDir: newFolder, processes: [old, outside], messageBoxReply: 'IDOK',
    })
    rt.vars.set('xingmangShellAppDirectory', oldFolder)
    assert.equal(rt.runMacro('customCheckAppRunning').outcome, 'done')
    assert.deepEqual(rt.closed, buildUninstaller ? [] : [old])
    assert.deepEqual(rt.processes, buildUninstaller ? [old, outside] : [outside])
    if (!buildUninstaller) assert.ok(rt.messageBoxes[0].text.includes(oldFolder))
  }
})

test('a relocation cannot close an old copy if its installation record changes before confirmation', () => {
  const old = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory: oldFolder }
  const registry = buildRegistryForVersion({ version: '0.2.27' })
  const rt = desktopSession({
    registry, installDir: newFolder, processes: [old], messageBoxReply: 'IDOK',
    beforeScan(_scan, list) {
      if (list.includes(old)) registry.HKLM['Software\\com.xingmang.ai.manager'].InstallLocation.value = newFolder
    },
  })
  rt.vars.set('xingmangShellAppDirectory', oldFolder)
  assert.equal(rt.runMacro('customCheckAppRunning').errorLevel, 2)
  assert.deepEqual(rt.closed, [])
  assert.deepEqual(rt.processes, [old])
})

test('each retry closes only the old installation from the failing registry view', () => {
  const userFolder = 'E:\\本机个人版\\星芒'
  for (const [hook, directory] of [['customUnInstallCheck', oldFolder], ['customUnInstallCheckCurrentUser', userFolder]]) {
    const registry = buildRegistryForVersion({ version: '0.2.27' })
    registry.HKCU = buildRegistryForVersion({ version: '0.2.27', installDir: userFolder }).HKLM
    const processes = [oldFolder, userFolder, newFolder].map(folder => ({
      image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory: folder,
    }))
    const remaining = processes.filter(p => p.directory !== directory)
    const rt = desktopSession({
      registry, installDir: newFolder, processes, messageBoxReply: 'IDRETRY',
      disk: new Map([...buildDiskForVersion('0.2.27'), ...buildDiskForVersion('0.2.27', userFolder)]),
    })
    for (const root of ['SHELL_CONTEXT', 'HKCU']) {
      assert.equal(rt.runMacro('xingmangCheckPreviousInstall', [root]).outcome, 'done')
    }
    rt.vars.set('R0', '2')
    assert.equal(rt.runMacro(hook).outcome, 'done')
    assert.ok(rt.messageBoxes[0].text.includes(directory))
    assert.deepEqual(rt.processes, remaining)
  }
})

test('retry fails closed if the previous directory is missing or changed after preflight', () => {
  for (const directory of ['', newFolder]) {
    const own = { image: HISTORICAL_EXECUTABLE, account: 'PC\\测试 用户', session: 17, directory: oldFolder }
    const other = { ...own, directory: newFolder }
    const rt = desktopSession({
      processes: [own, other], messageBoxReply: 'IDRETRY',
      uninstallOldVersionImpl: () => assert.fail('the installation record changed'),
    })
    rt.registry.HKLM['Software\\com.xingmang.ai.manager'].InstallLocation.value = directory
    rt.vars.set('R0', '2')
    assert.equal(rt.runMacro('customUnInstallCheck').errorLevel, 2)
    assert.deepEqual(rt.processes, [own, other])
    assert.deepEqual(rt.closed, [])
    assert.deepEqual(rt.execCalls, [])
  }
})

test('a silent failure stops after the builder retries, without a dialog or another uninstall', () => {
  for (const hook of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    const rt = desktopSession({ silent: true, uninstallOldVersionImpl: () => assert.fail('unbounded retry') })
    rt.vars.set('R0', '2')
    const result = rt.runMacro(hook)
    assert.equal(result.outcome, 'quit')
    assert.equal(result.errorLevel, 2)
    assert.deepEqual(rt.messageBoxes, [])
    assert.deepEqual(rt.execCalls, [])
  }
})

test('a retry only targets the desktop user in the initiating session and stops before a busy old uninstall', () => {
  const image = HISTORICAL_EXECUTABLE
  const account = 'PC\\测试 用户'
  const others = [{ image, account, session: 18 }, { image, account: 'OTHER\\测试 用户', session: 17 }]
  const rt = desktopSession({
    processes: [{ image, account, session: 17 }, ...others],
    messageBoxReply: 'IDRETRY',
    uninstallOldVersionImpl: () => assert.fail('other sessions are still running'),
  })
  rt.vars.set('R0', '2')
  const result = rt.runMacro('customUnInstallCheck')
  assert.equal(result.outcome, 'quit')
  assert.equal(result.errorLevel, 2)
  assert.deepEqual(rt.processes, others)
  assert.equal(rt.buffers.size, 0)
})

test('random process lists retain every other installation, user, session and unrelated image on retry', () => {
  const fc = require('fast-check')
  const account = 'PC\\测试 用户'
  const app = '星芒 AI.exe'
  const candidates = [app, HISTORICAL_EXECUTABLE, 'terminal.exe'].flatMap(image =>
    [account, 'PC\\other', 'OTHER\\测试 用户'].flatMap(owner =>
      [17, 18].flatMap(session =>
        [oldFolder, newFolder].map(directory => ({ image, session, account: owner, directory })))))
  fc.assert(fc.property(fc.array(fc.constantFrom(...candidates)), processes => {
    const inScope = p => p.directory === oldFolder && p.image !== 'terminal.exe'
    const remaining = processes.filter(p => !inScope(p) || p.account !== account || p.session !== 17)
    const rt = desktopSession({ appExecutableFilename: app, messageBoxReply: 'IDRETRY', processes: [...processes] })
    rt.vars.set('R0', '2')
    const result = rt.runMacro('customUnInstallCheck')
    assert.deepEqual(rt.processes, remaining)
    assert.equal(result.outcome, remaining.some(inScope) ? 'quit' : 'done')
    assert.deepEqual(rt.execCalls, [])
  }))
})

test('both installer and uninstaller block an unattended handoff while another session is active', () => {
  for (const buildUninstaller of [false, true]) {
    for (const image of [HISTORICAL_EXECUTABLE, '星芒 AI.exe']) {
      const other = { image, account: 'PC\\测试 用户', session: 20 }
      const rt = desktopSession({
        appExecutableFilename: '星芒 AI.exe', buildUninstaller, silent: true, updated: true, processes: [other],
      })
      const result = rt.runMacro('customCheckAppRunning')
      assert.equal(result.outcome, 'quit')
      assert.equal(result.errorLevel, 2)
      assert.deepEqual(rt.processes, [other])
      assert.deepEqual(rt.messageBoxes, [])
      assert.equal(rt.buffers.size, 0)
    }
    const empty = desktopSession({ buildUninstaller, silent: true, sessionId: null })
    assert.equal(empty.runMacro('customCheckAppRunning').outcome, 'done')
    assert.deepEqual(empty.execCalls, [])
    const unknown = desktopSession({ buildUninstaller, silent: true, scanFailure: true })
    assert.equal(unknown.runMacro('customCheckAppRunning').outcome, 'quit')
    assert.deepEqual(unknown.execCalls, [])
  }
})

test('unknown or unsafe session attributes never fall back to a machine-wide close', () => {
  for (const inputs of [
    { sessionId: null }, { sessionId: 0 }, { sessionId: -1 }, { user: null }, { domain: null }, { user: '' },
    { domain: '' }, { user: 'A" B' }, { domain: '*' }, { user: 'X?' }, { user: 'A\\B' }, { user: 'x'.repeat(257) },
    { user: 'A\nB' }, { domain: 'X\r' },
  ]) {
    const rt = desktopSession({
      ...inputs, messageBoxReply: 'IDRETRY', processes: [{
        image: HISTORICAL_EXECUTABLE,
        account: (inputs.domain ?? 'PC') + '\\' + (inputs.user ?? '测试 用户'),
        session: inputs.sessionId ?? 17,
      }],
    })
    rt.vars.set('R0', '2')
    assert.equal(rt.runMacro('customUnInstallCheck').outcome, 'quit')
    assert.deepEqual(rt.execCalls, [], JSON.stringify(inputs))
    assert.deepEqual(rt.closed, [], JSON.stringify(inputs))
    assert.equal(rt.buffers.size, 0)
  }
})

test('only interactive consent can close a running copy, and a failed close blocks the upgrade', () => {
  const own = { image: HISTORICAL_EXECUTABLE, account: 'PC\\Runner', session: 17 }
  for (const buildUninstaller of [false, true]) {
    for (const [silent, messageBoxReply] of [[true, 'IDOK'], [false, 'IDCANCEL'], [false, 'IDOK']]) {
      const rt = desktopSession({ buildUninstaller, silent, user: 'Runner', messageBoxReply, processes: [own] })
      const consent = !silent && messageBoxReply === 'IDOK'
      assert.equal(rt.runMacro('customCheckAppRunning').outcome, consent ? 'done' : 'quit')
      assert.deepEqual(rt.processes, consent ? [] : [own])
      assert.deepEqual(rt.closed, consent ? [own] : [])
      assert.deepEqual(rt.execCalls, [])
      assert.equal(rt.messageBoxes.length, silent ? 0 : 1)
    }
    const held = desktopSession({ buildUninstaller, user: 'Runner', processes: [own], messageBoxReply: 'IDOK', refuseClose: true })
    assert.equal(held.runMacro('customCheckAppRunning').errorLevel, 2)
    assert.deepEqual(held.processes, [own])
  }
})

test('a missing per-user uninstaller does not invalidate the previous machine install', () => {
  for (const hook of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    const rt = desktopSession()
    rt.vars.set('xingmangPreviousDirectory', oldFolder)
    rt.setErrors()
    assert.equal(rt.runMacro(hook).outcome, 'done')
    assert.equal(rt.vars.get('xingmangPreviousDirectory'), hook === 'customUnInstallCheck' ? '' : oldFolder)
    assert.deepEqual(rt.messageBoxes, [])
  }
})

test('a manual retry uses the original registry root and cancel never closes the app', () => {
  for (const [hook, root] of [['customUnInstallCheck', 'SHELL_CONTEXT'], ['customUnInstallCheckCurrentUser', 'HKEY_CURRENT_USER']]) {
    const roots = []
    const rt = desktopSession({
      messageBoxReply: 'IDRETRY',
      uninstallOldVersionImpl: (key) => { roots.push(key); return { exitCode: 0 } },
    })
    rt.vars.set('R0', '2')
    assert.equal(rt.runMacro(hook).outcome, 'done')
    assert.deepEqual(roots, [root])
    const cancel = desktopSession({ messageBoxReply: 'IDCANCEL' })
    cancel.vars.set('R0', '2')
    assert.equal(cancel.runMacro(hook).errorLevel, 2)
    assert.deepEqual(cancel.execCalls, [])
    assert.deepEqual(cancel.closed, [])
  }
})

test('renamed current build allows legacy directory upgrade, closes legacy process on retry, and keeps 1.0 manifest intact', () => {
  const renamedExe = '星芒 AI.exe'
  const renamedUninstaller = 'Uninstall 星芒 AI.exe'
  const renamedEntries = [...HISTORY_45_FILES, renamedExe]
  const legacyDir = 'D:\\Apps\\xingmang-ai-manager'

  // Directory page accepts 0.2.27 directory when renamed 1.0 installer runs interactively, including parent browse.
  const dirAllow = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: legacyDir,
    disk: buildDiskForVersion('0.2.27', legacyDir),
  })
  assert.equal(dirAllow.runFunction('xingmangVerifyInstallDirectory').outcome, 'return')
  assert.equal(dirAllow.messageBoxes.length, 0)

  const parentAllow = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: 'D:\\Apps',
    disk: buildDiskForVersion('0.2.27', legacyDir),
  })
  assert.equal(parentAllow.runFunction('xingmangVerifyInstallDirectory').outcome, 'return')
  assert.equal(parentAllow.messageBoxes.length, 0)

  // Foreign non-empty directory is still refused.
  const foreignDir = 'D:\\Downloads\\xingmang-ai-manager'
  const dirRefuse = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: foreignDir,
    disk: new Map([[foreignDir, ['customer-notes.txt']]]),
  })
  assert.equal(dirRefuse.runFunction('xingmangVerifyInstallDirectory').outcome, 'abort')
  assert.match(dirRefuse.messageBoxes[0]?.text ?? '', /已经有别的文件/)

  // Retry handles the renamed and historical executables independently, without a name-wide kill.
  for (const app of [renamedExe, HISTORICAL_EXECUTABLE]) {
    const copies = [...new Set([app, HISTORICAL_EXECUTABLE])].map(image => ({
      image, account: 'PC\\测试 用户', session: 17, directory: oldFolder,
    }))
    const retryRuntime = desktopSession({
      appExecutableFilename: app,
      uninstallFilename: app === renamedExe ? renamedUninstaller : HISTORICAL_UNINSTALLER,
      packageEntries: [...HISTORY_45_FILES, app],
      processes: [...copies],
      messageBoxReply: 'IDRETRY',
      uninstallOldVersionImpl: () => ({ exitCode: 0, errors: false }),
    })
    retryRuntime.vars.set('R0', '2')
    assert.equal(retryRuntime.runFunction('xingmangHandleOldUninstallResult').outcome, 'return')
    assert.deepEqual(retryRuntime.closed, copies)
    assert.deepEqual(retryRuntime.processes, [])
    assert.deepEqual(retryRuntime.execCalls, [])
  }

  // Both installer and uninstaller reference the manifest name variables (-WX safety).
  for (const buildUninstaller of [false, true]) {
    const rt = createNsisRuntime({
      appExecutableFilename: renamedExe,
      uninstallFilename: renamedUninstaller,
      packageEntries: renamedEntries,
      buildUninstaller,
    })
    const expanded = rt.compiled.expandMacroLines('xingmangRequireInstalledEntries', ['SHELL_CONTEXT']).join('\n')
    for (const variable of ['xingmangManifestExecutable', 'xingmangManifestUninstaller']) {
      assert.ok(rt.compiled.declaredVars.has(variable), `missing Var ${variable} for buildUninstaller=${buildUninstaller}`)
      assert.ok(expanded.includes(`$${variable}`), `unused Var ${variable} for buildUninstaller=${buildUninstaller}`)
    }
  }

  // 1.0 records its own manifest, validates it on 1.0 -> 1.0 upgrade and uninstall, and rejects old exe masquerading as 1.0.
  const currentDir = 'C:\\Program Files\\xingmang-ai-manager'
  const installer10 = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: currentDir,
    disk: new Map([[currentDir, [...renamedEntries, renamedUninstaller, 'customer-notes.txt']]]),
  })
  assert.equal(installer10.runFunction('xingmangRecordInstalledEntries').outcome, 'done')
  const written = installer10.registry.HKLM['Software\\com.xingmang.ai.manager\\InstalledEntries']
  assert.equal(written.Format.value, 2)
  assert.equal(written.Count.value, renamedEntries.length + 1)
  const recordedNames = Array.from({ length: written.Count.value }, (_, i) => written[String(i)].value)
  assert.ok(recordedNames.includes(renamedExe) && recordedNames.includes(renamedUninstaller))
  assert.equal(recordedNames.includes('customer-notes.txt'), false)

  const upgrade10 = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: currentDir,
    registry: {
      HKLM: {
        'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.xingmang.ai.manager': {
          UninstallString: { type: 'REG_SZ', value: `"${currentDir}\\${renamedUninstaller}" /allusers` },
          DisplayVersion: { type: 'REG_SZ', value: '1.0.0' },
        },
        'Software\\com.xingmang.ai.manager': {
          InstallLocation: { type: 'REG_SZ', value: currentDir },
        },
        'Software\\com.xingmang.ai.manager\\InstalledEntries': written,
      },
      HKCU: {},
    },
  })
  assert.equal(upgrade10.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'done')

  const masqueradeOldIn10 = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    installDir: currentDir,
    registry: buildRegistryForVersion({
      version: '1.0.0',
      executableName: HISTORICAL_EXECUTABLE,
      uninstallerName: renamedUninstaller,
    }),
  })
  assert.equal(masqueradeOldIn10.runMacro('xingmangCheckPreviousInstall', ['SHELL_CONTEXT']).outcome, 'quit')

  const uninstaller10 = createNsisRuntime({
    appExecutableFilename: renamedExe,
    uninstallFilename: renamedUninstaller,
    packageEntries: renamedEntries,
    buildUninstaller: true,
    installDir: currentDir,
    registry: {
      HKLM: {
        'Software\\com.xingmang.ai.manager': { InstallLocation: { type: 'REG_SZ', value: currentDir } },
        'Software\\com.xingmang.ai.manager\\InstalledEntries': written,
      },
      HKCU: {},
    },
  })
  assert.equal(uninstaller10.runMacro('xingmangRequireInstalledEntries', ['SHELL_CONTEXT']).outcome, 'done')
  const verified = uninstaller10.vars.get('xingmangVerifiedEntries').split('|').filter(Boolean)
  assert.deepEqual(verified, recordedNames)
})
