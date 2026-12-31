// 从一份 Windows 崩溃记录里取出「什么错、在哪个文件的哪个位置」和出错那条线程栈上的返回位置，不解释、不带内存内容。
import path from 'node:path'

const streamTypes = { threads: 3, modules: 4, exception: 6 }
const maximumFrames = 80

export function summarizeMinidump(dump) {
  if (dump.length < 32 || dump.toString('latin1', 0, 4) !== 'MDMP') throw new Error('不是崩溃记录')
  const streams = new Map()
  const directory = dump.readUInt32LE(12)
  for (let index = 0; index < dump.readUInt32LE(8); index += 1) {
    const at = directory + index * 12
    streams.set(dump.readUInt32LE(at), dump.readUInt32LE(at + 8))
  }
  const modules = []
  const moduleList = streams.get(streamTypes.modules)
  if (moduleList !== undefined) {
    for (let index = 0; index < dump.readUInt32LE(moduleList); index += 1) {
      const at = moduleList + 4 + index * 108
      const nameAt = dump.readUInt32LE(at + 20)
      const name = dump.toString('utf16le', nameAt + 4, nameAt + 4 + dump.readUInt32LE(nameAt))
      modules.push({ name: path.win32.basename(name), base: dump.readBigUInt64LE(at), size: BigInt(dump.readUInt32LE(at + 8)) })
    }
  }
  function locate(address) {
    const found = modules.find(({ base, size }) => address >= base && address < base + size)
    return found ? `${found.name}+0x${(address - found.base).toString(16)}` : null
  }
  const exception = streams.get(streamTypes.exception)
  if (exception === undefined) return { code: null, at: null, frames: [] }
  const threadId = dump.readUInt32LE(exception)
  const address = dump.readBigUInt64LE(exception + 24)
  // 出错时想读写的地址：几个字节的小数就是拿着空指针在写。
  const touched = dump.readUInt32LE(exception + 32) >= 2 ? `0x${dump.readBigUInt64LE(exception + 48).toString(16)}` : null
  // 栈指针以下是用过的旧数据，从它往上才是真在等着返回的函数。Windows x64 的 CONTEXT 里它在第 152 个字节。
  const context = dump.readUInt32LE(exception + 164)
  const stackPointer = dump.readBigUInt64LE(context + 152)
  const frames = []
  const threads = streams.get(streamTypes.threads)
  for (let index = 0; threads !== undefined && index < dump.readUInt32LE(threads); index += 1) {
    const at = threads + 4 + index * 48
    if (dump.readUInt32LE(at) !== threadId) continue
    const size = dump.readUInt32LE(at + 32)
    const stack = dump.readUInt32LE(at + 36)
    const base = dump.readBigUInt64LE(at + 24)
    const used = stackPointer > base && stackPointer < base + BigInt(size) ? Number(stackPointer - base) : 0
    for (let offset = used; offset + 8 <= size && frames.length < maximumFrames; offset += 8) {
      const frame = locate(dump.readBigUInt64LE(stack + offset))
      if (frame) frames.push(frame)
    }
  }
  return { code: `0x${dump.readUInt32LE(exception + 8).toString(16).padStart(8, '0')}`, at: locate(address) ?? `0x${address.toString(16)}`, touched, frames }
}
