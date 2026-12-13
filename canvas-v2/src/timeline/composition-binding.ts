import type { LoadTimelineCodecs } from './composition-codecs'

// A desktop packaging plugin can resolve this module to a lazy codec import.
// Web and unbound builds retain the original-only path, with no codec dependency.
export const loadTimelineCodecs: LoadTimelineCodecs | undefined = undefined
