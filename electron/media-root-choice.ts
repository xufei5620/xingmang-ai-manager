import path from 'node:path'
import { readDiskSpace } from './disk-space'
import { ownershipProbeRoot } from './recovery-files'
import { assertDataVolume, localVolumes, overlaps, type RecoveryRootOptions } from './recovery-media-root'
import { activeRelocatedFolderPolicy, resolveRelocatedPath } from './relocated-folders'
import { isInsideOneDrive } from './starter-workspace'

export const mediaRootFolderName = '星芒AI素材'
/** Below this a disk is not worth recommending: one long video would fill it. */
export const mediaRootMinimumFreeBytes = 2 * 1024 ** 3

export interface MediaRootPlace {
  /** The folder that would really be used, never the top level of a disk. */
  directory: string
  availableBytes: number | null
  onSystemDisk: boolean
  /** Needs an explicit yes: another program keeps uploading, moving or emptying these files. */
  syncedBy: 'OneDrive' | 'iCloud' | '百度网盘' | '同步盘' | null
}

export interface MediaRootChoiceContext {
  platform: NodeJS.Platform
  home: string
  /** The drive with the app's own data decides whether any disk can be used, so nothing is suggested without it. */
  userData: string
  env: NodeJS.ProcessEnv
  media: RecoveryRootOptions
  readSpace?: typeof readDiskSpace
}

function systemDrive(env: NodeJS.ProcessEnv): string {
  return /^[a-z]:$/i.test(env.SystemDrive ?? '') ? env.SystemDrive!.toUpperCase() : 'C:'
}

export function defaultMediaRootInHome({ platform, home }: Pick<MediaRootChoiceContext, 'platform' | 'home'>): string {
  if (platform !== 'win32') return path.posix.join(home, mediaRootFolderName)
  // Resolve only the OS profile prefix under the same-user policy. The media
  // folder itself and everything below it must still pass the strict walk.
  const policy = activeRelocatedFolderPolicy()
  const knownHome = (directory: string) => policy?.homeDirectories.some((entry) => path.win32.relative(entry, directory) === '')
  const resolved = knownHome(home) ? resolveRelocatedPath(home, policy) : home
  // A junction retargeted since startup is not a newly discovered empty home.
  return path.win32.join(knownHome(resolved) ? resolved : home, mediaRootFolderName)
}

export function resolveMediaRootFolder(directory: string, platform: NodeJS.Platform): string {
  const impl = platform === 'win32' ? path.win32 : path.posix
  const normalized = impl.resolve(directory)
  return impl.parse(normalized).root === normalized ? impl.join(normalized, mediaRootFolderName) : normalized
}

export function detectSyncedFolder(
  directory: string, context: Pick<MediaRootChoiceContext, 'platform' | 'home' | 'env'>,
): MediaRootPlace['syncedBy'] {
  const { platform, home, env } = context
  if (platform === 'win32' && path.win32.basename(directory) === mediaRootFolderName) {
    // OneDrive may still advertise its original path after a profile move.
    const original = path.win32.join(home, mediaRootFolderName)
    if (directory !== original && directory === defaultMediaRootInHome(context)) {
      const synced = detectSyncedFolder(original, context)
      if (synced) return synced
    }
  }
  if (platform === 'win32' && isInsideOneDrive(directory, env)) return 'OneDrive'
  const segments = directory.split(platform === 'win32' ? /[\\/]+/ : /\/+/).map((part) => part.toLowerCase())
  if (segments.some((part) => /^(?:百度网盘|百度云|baidunetdisk|baiduyun|baidusyncdisk)/.test(part))) return '百度网盘'
  if (platform === 'win32') return segments.includes('iclouddrive') ? 'iCloud' : null
  if (platform !== 'darwin') return null
  const relative = path.posix.relative(home, directory).toLowerCase()
  if (relative === 'library/mobile documents' || relative.startsWith('library/mobile documents/')) return 'iCloud'
  if (relative === 'library/cloudstorage' || relative.startsWith('library/cloudstorage/')) {
    return segments.some((part) => part.startsWith('onedrive')) ? 'OneDrive' : '同步盘'
  }
  return null
}

async function describe(directory: string, context: MediaRootChoiceContext): Promise<MediaRootPlace> {
  const space = await (context.readSpace ?? readDiskSpace)(directory)
  return {
    directory, availableBytes: space?.availableBytes ?? null, syncedBy: detectSyncedFolder(directory, context),
    onSystemDisk: context.platform !== 'win32' || directory.slice(0, 2).toUpperCase() === systemDrive(context.env),
  }
}

/** What to show for a folder the customer picked. Whether it may be used at all is decided when it is claimed. */
export function describeMediaRootFolder(directory: string, context: MediaRootChoiceContext): Promise<MediaRootPlace> {
  return describe(resolveMediaRootFolder(directory, context.platform), context)
}

/**
 * Internal disks only, the one with most free space first. Windows prefers any
 * other disk to the system disk. The other systems keep the folder in the home
 * directory, the only place both versions can find again there.
 */
export async function suggestMediaRootFolders(context: MediaRootChoiceContext): Promise<MediaRootPlace[]> {
  const folders = await listDefaultMediaRootFolders(context)
  const places = await Promise.all(folders.map((folder) => describe(folder, context)))
  return places
    .filter((place) => place.syncedBy === null && (place.availableBytes ?? 0) >= mediaRootMinimumFreeBytes)
    .sort((left, right) => Number(left.onSystemDisk) - Number(right.onSystemDisk)
      || (right.availableBytes ?? 0) - (left.availableBytes ?? 0))
}

/** Every place where the app would put a folder by itself, whether or not it is suitable right now. */
export async function listDefaultMediaRootFolders(context: MediaRootChoiceContext): Promise<string[]> {
  const { platform, home, media } = context
  const inHome = defaultMediaRootInHome(context)
  const relocated = platform === 'win32' && inHome !== path.win32.join(home, mediaRootFolderName)
  const userData = relocated ? ownershipProbeRoot(context.userData) : context.userData
  const volumes = await localVolumes(media, userData)
  media.assertCurrent?.()
  assertDataVolume(volumes, userData, platform)
  if (relocated) assertDataVolume(volumes, inHome, platform)
  const folders = new Set(platform === 'win32'
    ? volumes.mounts.map((mount) => mount.slice(0, 2).toUpperCase() === systemDrive(context.env)
      ? inHome : path.win32.join(mount, mediaRootFolderName))
    : [inHome])
  // The original system drive may be missing from this probe, while the
  // actual profile and the app data are both on a recognised internal drive.
  if (relocated) folders.add(inHome)
  return [...folders].filter((folder) => !volumes.blocked.some((entry) => overlaps(entry, folder)))
}
