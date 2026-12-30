import { createHash } from 'node:crypto'
import type { ProviderId } from './catalog'
import { redactHomeDirectory } from './startup-log'
import type { CliInstallation } from './tool-installation'

// The renderer can echo a selection, never choose a filesystem path. Recompute
// from the live probe inside InstallationQueue, including the package prefix
// that npm will actually use. This is a change detector, not authorization.
export function cliUninstallTargetId(provider: ProviderId, installation: CliInstallation, version: string | null): string {
  return createHash('sha256').update(JSON.stringify([
    provider, installation.source, installation.installDirectory, installation.commandPath,
    installation.npmPrefix, installation.packageRoot, version,
  ])).digest('hex')
}

export function uninstallDirectoryLabel(directory: string, home: string, platform: NodeJS.Platform): string {
  return redactHomeDirectory(directory, home, platform).replace(/^(?:%USERPROFILE%|~)/, '用户文件夹')
}
