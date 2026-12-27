// 查编好的助手：要的系统库是不是都在单子上，该开的保护是不是都开着。只读文件里的字节，不运行它。
//
// 用法：node native/xm-cu-agent/verify-imports.cjs <xm-cu-agent.exe>
'use strict'

const { readFileSync } = require('node:fs')

/** 每一个都是系统自带的。要加，先说清助手拿它做什么：这里没有任何能联网的，也不该有。 */
const allowedLibraries = [
  'advapi32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'api-ms-win-shcore-scaling-l1-1-1.dll', 'bcrypt.dll', 'bcryptprimitives.dll', 'crypt32.dll', 'dwmapi.dll',
  'gdi32.dll', 'kernel32.dll', 'ntdll.dll', 'ole32.dll', 'oleaut32.dll', 'propsys.dll', 'user32.dll', 'version.dll', 'wintrust.dll',
]

/** 能动鼠标键盘的只许这一个入口；下面这几个是旧的、能绕开记号的，或者能伸进别的程序里去的。 */
const refusedFunctions = [
  'mouse_event', 'keybd_event', 'SetCursorPos', 'BlockInput', 'AttachThreadInput', 'ReadProcessMemory', 'WriteProcessMemory', 'CreateRemoteThread', 'CreateProcessW', 'CreateProcessA',
  'ShellExecuteW', 'ShellExecuteExW', 'RegisterHotKey', 'OpenClipboard', 'SetClipboardData', 'GetClipboardData', 'RegSetValueExW', 'RegCreateKeyExW',
]

const protections = [[0x0020, 'HIGH_ENTROPY_VA'], [0x0040, 'DYNAMIC_BASE'], [0x0100, 'NX_COMPAT'], [0x4000, 'GUARD_CF']]
const systemFolderOnly = 0x0800

function readText(bytes, start) {
  return bytes.toString('latin1', start, bytes.indexOf(0, start))
}

function readExecutable(bytes) {
  const header = bytes.readUInt32LE(0x3c)
  if (bytes.toString('latin1', header, header + 4) !== 'PE\0\0') throw new Error('这不是 Windows 程序')
  const optional = header + 24
  if (bytes.readUInt16LE(optional) !== 0x20b) throw new Error('只查 64 位的')
  const sections = Array.from({ length: bytes.readUInt16LE(header + 6) }, (_, index) => {
    const at = optional + bytes.readUInt16LE(header + 20) + index * 40
    return { address: bytes.readUInt32LE(at + 12), size: Math.max(bytes.readUInt32LE(at + 8), bytes.readUInt32LE(at + 16)), start: bytes.readUInt32LE(at + 20) }
  })
  function locate(address) {
    const section = sections.find((entry) => address >= entry.address && address < entry.address + entry.size)
    if (!section) throw new Error('文件里的位置对不上')
    return address - section.address + section.start
  }
  function directory(index) {
    const address = bytes.readUInt32LE(optional + 112 + index * 8)
    return address === 0 ? null : locate(address)
  }
  function readFunctions(table) {
    const names = []
    for (let at = locate(table); bytes.readBigUInt64LE(at) !== 0n; at += 8) {
      const entry = bytes.readBigUInt64LE(at)
      names.push(entry >> 63n ? `#${entry & 0xffffn}` : readText(bytes, locate(Number(entry)) + 2))
    }
    return names
  }
  /** 一开始就要的，和用到才要的，两张表都看。 */
  function readImports(index, size, nameOffset, tableOffset) {
    const found = []
    for (let at = directory(index); at !== null && bytes.readUInt32LE(at + nameOffset) !== 0; at += size) {
      const table = bytes.readUInt32LE(at + tableOffset) || bytes.readUInt32LE(at + 16)
      found.push({ library: readText(bytes, locate(bytes.readUInt32LE(at + nameOffset))).toLowerCase(), functions: readFunctions(table) })
    }
    return found
  }
  const loadConfig = directory(10)
  return {
    windowed: bytes.readUInt16LE(optional + 68) === 2,
    flags: bytes.readUInt16LE(optional + 70),
    loadFlags: loadConfig === null ? 0 : bytes.readUInt16LE(loadConfig + 78),
    imports: [...readImports(1, 20, 12, 0), ...readImports(13, 32, 4, 16)],
  }
}

function verifyExecutable(bytes) {
  const { windowed, flags, loadFlags, imports } = readExecutable(bytes)
  const functions = imports.flatMap((entry) => entry.functions)
  return [
    ...imports.filter(({ library }) => !allowedLibraries.includes(library)).map(({ library }) => `多了一个系统库：${library}`),
    ...functions.filter((name) => refusedFunctions.includes(name)).map((name) => `不许用：${name}`),
    ...(functions.filter((name) => name === 'SendInput').length === 1 ? [] : ['动鼠标键盘的入口应该正好一个']),
    ...protections.filter(([bit]) => !(flags & bit)).map(([, name]) => `没开：${name}`),
    ...(windowed ? [] : ['会弹出一个黑窗口']),
    ...(loadFlags === systemFolderOnly ? [] : ['没有限定只从系统文件夹里找系统库']),
  ]
}

module.exports = { allowedLibraries, readExecutable, verifyExecutable }

if (require.main === module) {
  const bytes = readFileSync(process.argv[2])
  const problems = verifyExecutable(bytes)
  if (problems.length > 0) {
    console.error(problems.join('\n'))
    process.exitCode = 1
  } else {
    console.log(`系统库 ${readExecutable(bytes).imports.length} 个，都在单子上；保护都开着。`)
  }
}
