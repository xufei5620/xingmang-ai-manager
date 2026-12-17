import type { WorkflowFile } from '../model'
import { canvasAutosaveSignatures } from './canvas-autosave'
import { serializeWorkflow } from './workflow-serializer'
import type { CanvasProjectStore } from './host-project-fields'

export type CanvasWorkflowSnapshot =
  | { content: string; errorMessage: null }
  | { content: null; errorMessage: string }

/** Rendering an editable document must not require that it is currently saveable. */
export function inspectCanvasWorkflowSnapshot(workflow: WorkflowFile, store?: CanvasProjectStore): CanvasWorkflowSnapshot {
  try {
    return { content: serializeWorkflow(workflow, store), errorMessage: null }
  } catch (error) {
    return { content: null, errorMessage: error instanceof Error ? error.message : '工作流暂时无法保存，请检查当前便签和节点内容' }
  }
}

// Each revision belongs to one render's immutable graph. The first reader
// materializes the graph once, whether it is the draft, a close request, or
// the autosave effect. Superseded drag frames need no graph conversion at all.
export function createCanvasSaveRevision(capture: () => WorkflowFile, store?: CanvasProjectStore) {
  let workflow: WorkflowFile | undefined
  let snapshot: CanvasWorkflowSnapshot | undefined
  let keys: ReturnType<typeof canvasAutosaveSignatures> | undefined
  function read() {
    return snapshot ??= inspectCanvasWorkflowSnapshot(workflow ??= capture(), store)
  }
  return {
    get content() { return read().content },
    get errorMessage() { return read().errorMessage },
    get signatures() { return keys ??= canvasAutosaveSignatures(workflow ??= capture()) },
    forProject<P>(project: P) {
      return { project, get content() { return read().content }, get errorMessage() { return read().errorMessage } }
    },
  }
}

export function canvasWorkflowSnapshotNeedsSave(snapshot: Pick<CanvasWorkflowSnapshot, 'content'>, confirmedContent: string | null): boolean {
  return snapshot.content === null || snapshot.content !== confirmedContent
}
