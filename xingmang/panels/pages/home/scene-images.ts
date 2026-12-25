import balloonsNight from '../../assets/scenes/balloons-night.webp'
import balloonsNightThumbnail from '../../assets/scenes/balloons-night-thumbnail.webp'
import balloonsThumbnail from '../../assets/scenes/balloons-thumbnail.webp'
import balloons from '../../assets/scenes/balloons.webp'
import cranesNight from '../../assets/scenes/cranes-night.webp'
import cranesNightThumbnail from '../../assets/scenes/cranes-night-thumbnail.webp'
import cranesThumbnail from '../../assets/scenes/cranes-thumbnail.webp'
import cranes from '../../assets/scenes/cranes.webp'
import kitesNight from '../../assets/scenes/kites-night.webp'
import kitesNightThumbnail from '../../assets/scenes/kites-night-thumbnail.webp'
import kitesThumbnail from '../../assets/scenes/kites-thumbnail.webp'
import kites from '../../assets/scenes/kites.webp'
import origamiBirdsNight from '../../assets/scenes/origami-birds-night.webp'
import origamiBirdsNightThumbnail from '../../assets/scenes/origami-birds-night-thumbnail.webp'
import origamiBirdsThumbnail from '../../assets/scenes/origami-birds-thumbnail.webp'
import origamiBirds from '../../assets/scenes/origami-birds.webp'
import paperPlanesNight from '../../assets/scenes/paper-planes-night.webp'
import paperPlanesNightThumbnail from '../../assets/scenes/paper-planes-night-thumbnail.webp'
import paperPlanesThumbnail from '../../assets/scenes/paper-planes-thumbnail.webp'
import paperPlanes from '../../assets/scenes/paper-planes.webp'
import sunriseNight from '../../assets/scenes/sunrise-night.webp'
import sunriseNightThumbnail from '../../assets/scenes/sunrise-night-thumbnail.webp'
import sunriseThumbnail from '../../assets/scenes/sunrise-thumbnail.webp'
import sunrise from '../../assets/scenes/sunrise.webp'
import sunsetNight from '../../assets/scenes/sunset-night.webp'
import sunsetNightThumbnail from '../../assets/scenes/sunset-night-thumbnail.webp'
import sunsetThumbnail from '../../assets/scenes/sunset-thumbnail.webp'
import sunset from '../../assets/scenes/sunset.webp'
import type { HeroSceneId } from './types'

interface SceneImages {
  day: string
  night: string
  dayThumbnail: string
  nightThumbnail: string
}

export const sceneImages: Readonly<Record<HeroSceneId, SceneImages>> = {
  'origami-birds': { day: origamiBirds, night: origamiBirdsNight, dayThumbnail: origamiBirdsThumbnail, nightThumbnail: origamiBirdsNightThumbnail },
  'paper-planes': { day: paperPlanes, night: paperPlanesNight, dayThumbnail: paperPlanesThumbnail, nightThumbnail: paperPlanesNightThumbnail },
  cranes: { day: cranes, night: cranesNight, dayThumbnail: cranesThumbnail, nightThumbnail: cranesNightThumbnail },
  kites: { day: kites, night: kitesNight, dayThumbnail: kitesThumbnail, nightThumbnail: kitesNightThumbnail },
  sunset: { day: sunset, night: sunsetNight, dayThumbnail: sunsetThumbnail, nightThumbnail: sunsetNightThumbnail },
  balloons: { day: balloons, night: balloonsNight, dayThumbnail: balloonsThumbnail, nightThumbnail: balloonsNightThumbnail },
  sunrise: { day: sunrise, night: sunriseNight, dayThumbnail: sunriseThumbnail, nightThumbnail: sunriseNightThumbnail },
}
