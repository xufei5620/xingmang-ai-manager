import fs from 'node:fs'

// On Windows, Electron 45.7.0 can lose the whole main process here. libuv's fs__opendir frees a buffer
// before it asks Windows why the listing failed; when that wipes the error code, the failure comes back
// as a success without a directory and Node writes through the null pointer. Its own check lets a missing
// folder through, so an ordinary first look at a folder nobody has created yet is enough.
// Opening the folder itself first turns "missing" and "not allowed" into ordinary errors. The listing
// stays a stream, so every caller keeps its limit on how much it reads.
// All directory streams of the main process go through here; open-directory.test.ts watches that.

export async function openDirectory(directoryPath: string): Promise<fs.Dir> {
  if (process.platform !== 'win32') return fs.promises.opendir(directoryPath)
  const handle = await fs.promises.open(directoryPath, 'r')
  try {
    return await fs.promises.opendir(directoryPath)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

export function openDirectorySync(directoryPath: string): fs.Dir {
  if (process.platform !== 'win32') return fs.opendirSync(directoryPath)
  const descriptor = fs.openSync(directoryPath, 'r')
  try {
    return fs.opendirSync(directoryPath)
  } finally {
    fs.closeSync(descriptor)
  }
}
