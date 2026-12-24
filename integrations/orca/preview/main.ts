import { renderPanel } from '../panel/main'
import { createPreviewApi } from './fixtures'

renderPanel({ api: createPreviewApi(), async readVersions() { return {} } })
