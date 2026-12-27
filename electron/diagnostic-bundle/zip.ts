import { crc32, deflateRawSync } from 'node:zlib'

// 诊断包只有十来个小文本，照 ZIP 规范（APPNOTE 4.3）写最小的一种就够，不为它加依赖。
// 名字、时间都由调用方定死：压缩包里不带作者、电脑名，也不带文件在本机上的位置。

export interface ZipEntry {
  /** 包里的位置，用正斜杠。只收小写字母、数字、点、横线。 */
  readonly name: string
  readonly content: Buffer
}

const entryName = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9]+)?(?:\/[a-z0-9][a-z0-9-]*(?:\.[a-z0-9]+)?)*$/
const maximumEntries = 256
const maximumTotalBytes = 64 * 1024 * 1024

function dosDateTime(at: Date): { date: number; time: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107)
  return {
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
  }
}

export function buildZip(entries: readonly ZipEntry[], at: Date): Buffer {
  if (entries.length > maximumEntries) throw new Error('诊断包里的文件太多')
  if (entries.reduce((sum, { content }) => sum + content.length, 0) > maximumTotalBytes) throw new Error('诊断包太大')
  if (new Set(entries.map(({ name }) => name)).size !== entries.length) throw new Error('诊断包里有重名文件')
  const { date, time } = dosDateTime(at)
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const { name, content } of entries) {
    if (!entryName.test(name)) throw new Error('诊断包里的文件名不对')
    const nameBytes = Buffer.from(name, 'ascii')
    const compressed = deflateRawSync(content)
    const shared = Buffer.alloc(26)
    shared.writeUInt16LE(20, 0)
    shared.writeUInt16LE(0, 2)
    shared.writeUInt16LE(8, 4)
    shared.writeUInt16LE(time, 6)
    shared.writeUInt16LE(date, 8)
    shared.writeUInt32LE(crc32(content) >>> 0, 10)
    shared.writeUInt32LE(compressed.length, 14)
    shared.writeUInt32LE(content.length, 18)
    shared.writeUInt16LE(nameBytes.length, 22)
    shared.writeUInt16LE(0, 24)
    const localSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    local.push(localSignature, shared, nameBytes, compressed)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    central.push(Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), shared, tail, nameBytes)
    offset += localSignature.length + shared.length + nameBytes.length + compressed.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}
