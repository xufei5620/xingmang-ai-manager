import type { Edge } from '@xyflow/react'
import type { CanvasRunGraph, CanvasRunScope } from '../host'
import type { CanvasCapabilityProfile } from '../host-capabilities'
import type { VideoProtocol } from '../lib/video-request-protocol'
import { dramaPreflightBlockReasons } from '../library/drama-graph'
import type { CanvasNodeSourceCatalog } from '../library/node-model-availability'
import type { CanvasNode } from '../nodes/WorkflowNodes'
import { cachedNodeIdsForPreflight } from './pinned-reuse'
import { buildCanvasRunPreflight, type CanvasRunPreflightInput } from './run-preflight'

interface RunGroups {
  image: string
  video: string
  videoProtocol?: VideoProtocol
  text: string
  imageModel?: string
  videoModel?: string
  textModel?: string
}

interface EditorRunInput {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  scope: CanvasRunScope
  groups: RunGroups
  models: { image: readonly string[]; video: readonly string[]; text: readonly string[] }
  sourceCatalog: CanvasNodeSourceCatalog
  imageAssetDimensions: CanvasRunPreflightInput['imageAssetDimensions']
  capabilities: CanvasCapabilityProfile
}

type ProjectRunGraph = (
  nodes: readonly CanvasNode[], edges: readonly Edge[], groups: RunGroups, catalog: CanvasNodeSourceCatalog,
) => CanvasRunGraph

// The toolbar, a node action and the second check at confirmation must use the
// same graph, selected sources, cache hints and script gates for each revision.
export function prepareCanvasEditorRun(input: EditorRunInput, project: ProjectRunGraph) {
  const { nodes, edges, groups, scope, sourceCatalog, models } = input
  const graph = project(nodes, edges, groups, sourceCatalog)
  const preflight = buildCanvasRunPreflight({
    graph, scope, sourceCatalog,
    capabilities: input.capabilities,
    imageAssetDimensions: input.imageAssetDimensions,
    cachedNodeIds: cachedNodeIdsForPreflight(nodes, scope),
    imageGroup: groups.image || undefined,
    videoGroup: groups.video || undefined,
    videoProtocol: groups.videoProtocol,
    textGroup: groups.text || undefined,
    imageModels: models.image,
    videoModels: models.video,
    textModels: models.text,
    nodeBlockReasons: dramaPreflightBlockReasons(nodes, edges),
  })
  return { graph, preflight }
}
