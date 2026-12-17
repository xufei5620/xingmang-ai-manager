import type { WorkflowFile } from '../model'

type AutosaveGraph = Pick<WorkflowFile, 'nodes' | 'edges' | 'sequences' | 'activeSequenceId'>

function graphParts({ nodes, edges, sequences, activeSequenceId }: AutosaveGraph) {
  return { nodes, edges, ...(sequences?.length ? { sequences, activeSequenceId } : {}) }
}

export function canvasAutosaveGraphSignature(workflow: AutosaveGraph): string {
  return JSON.stringify(graphParts(workflow))
}

type AutosaveDocument = AutosaveGraph & Pick<WorkflowFile, 'mediaGroups'>

// These are in-memory equality keys, never persisted. JSON escapes literal
// newlines, so the separator cannot occur inside a component.
export function canvasAutosaveSignature(workflow: AutosaveDocument, graph = canvasAutosaveGraphSignature(workflow)): string {
  return JSON.stringify(workflow.mediaGroups ?? {}) + '\n' + graph
}

export function canvasAutosaveSignatures(workflow: AutosaveDocument & Pick<WorkflowFile, 'viewport'>) {
  const graphSignature = canvasAutosaveGraphSignature(workflow)
  const signature = JSON.stringify(workflow.viewport) + '\n' + canvasAutosaveSignature(workflow, graphSignature)
  return { signature, graphSignature }
}

export function canvasAutosaveErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
  if (/EPERM|EACCES|EBUSY|operation not permitted|写入被系统占用/i.test(message)) {
    return '自动保存失败：项目文件正被占用，请稍后再试。当前窗口里的提示词还在，先不要关画布。'
  }
  return `自动保存失败：${message}`
}
