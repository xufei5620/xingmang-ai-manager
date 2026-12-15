// The kernel's export action is the only caller. Never resolve a module from project data.
export async function loadTimelineCodecs() {
  return (await import('./codecs')).desktopCodecs
}
