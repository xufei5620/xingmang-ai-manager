import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CanvasProjectStore } from '../../../electron/canvas-project-store'
import { AiAssetMetadataStore } from '../../../electron/ai-asset-metadata-store'
import { AiAssetStore } from '../../../electron/ai-asset-store'
import { AiAudioAssetStore } from '../../../electron/ai-audio-asset-store'
import { AiVideoAssetStore } from '../../../electron/ai-video-asset-store'
import { CanvasProjectAssetManager, createCanvasProjectAssetContext } from '../../../electron/canvas-project-asset-manager'
import { toCanvasNode, toWorkflowNode } from '../App'
import type { CanvasNode } from '../nodes/WorkflowNodes'
import { canvasCapabilities } from '../host-capabilities'
import { emptyCanvasAssetPage, type CanvasAssetSummary, type CanvasListedAssetSummary } from '../host'
import { applyCatalogClipDurationToNodes } from '../library/media-assets'
import type { WorkflowFile } from '../model'
import { canvasAutosaveErrorMessage } from './canvas-autosave'
import { serializeWorkflow } from './workflow-serializer'
import {
  canvasWorkflowSnapshotNeedsSave,
  createCanvasSaveRevision,
  inspectCanvasWorkflowSnapshot,
  type CanvasWorkflowSnapshot,
} from './workflow-snapshot'

const sourceText = fs.readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const source = ts.createSourceFile('App.tsx', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

function actualAppEffect(snippet: string, environment: Record<string, unknown>): () => void | (() => void) {
  let expression = ''
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node)
      && node.expression.getText(source) === 'useEffect'
      && node.arguments[0]?.getText(source).includes(snippet)
    ) {
      expression = node.arguments[0].getText(source)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!expression) throw new Error(`Missing actual App useEffect matching: ${snippet}`)
  const transpiled = ts.transpileModule(`return (${expression})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(environment), transpiled)(...Object.values(environment)) as () => void | (() => void)
}

const roots: string[] = []
function tempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function minimalWavOneSecond(): Buffer {
  const sampleRate = 8_000
  const dataBytes = sampleRate * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

function makeAssetContext(outputRoot: string) {
  const fixedNow = () => new Date('2026-10-15T08:00:00.000Z')
  return createCanvasProjectAssetContext(
    new AiAssetStore({ outputRoot, now: fixedNow }),
    new AiVideoAssetStore({ outputRoot, now: fixedNow }),
    new AiAudioAssetStore({ outputRoot, now: fixedNow }),
    new AiAssetMetadataStore({ outputRoot, now: fixedNow }),
    async () => undefined,
  )
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('2570-11: legacy canvas project readonly open across asset load and autosave', () => {
  it.each([
    { label: 'missing audio result.durationSeconds', initialDuration: undefined },
    { label: 'existing audio result.durationSeconds=1', initialDuration: 1 },
  ])('writes zero disk changes for $label after open, catalog load, and autosave timer', async ({ initialDuration }) => {
    vi.useFakeTimers()

    const userId = 7
    const projectId = '44444444-4444-4444-8444-444444444444'
    const projectRoot = tempRoot('xm-ro-projects-')
    const workspaceDir = tempRoot('xm-ro-workspace-')
    const globalRoot = tempRoot('xm-ro-global-')
    const wavInputDir = tempRoot('xm-ro-wav-')
    const wavPath = path.join(wavInputDir, 'one-sec.wav')
    fs.writeFileSync(wavPath, minimalWavOneSecond())

    const projects = new CanvasProjectStore(projectRoot)
    const seededCreatedAt = '2026-09-01T10:00:00.000Z'
    const seededUpdatedAt = '2026-09-02T12:00:00.000Z'
    const seededLastOpenedAt = '2026-09-03T15:30:00.000Z'

    const globalContext = makeAssetContext(globalRoot)
    const manager = new CanvasProjectAssetManager({
      projects,
      global: globalContext,
      create: makeAssetContext,
    })
    const globalAudio = await globalContext.audios.storeLocalFile(userId, wavPath)

    const initialWorkflow: WorkflowFile = {
      schemaVersion: 2,
      name: '旧项目只读回归',
      viewport: { x: 0, y: 0, zoom: 1 },
      mediaGroups: { image: '生图分组', video: '视频分组' },
      nodes: [
        {
          id: 'audio-node-1',
          kind: 'audio-input',
          definitionVersion: 1,
          position: { x: 100, y: 120 },
          data: {
            prompt: '原始旁白提示词',
            model: '',
            status: 'idle',
            result: {
              kind: 'audio',
              assetId: globalAudio.assetId,
              localUrl: globalAudio.localUrl,
              mimeType: 'audio/wav',
              ...(initialDuration !== undefined ? { durationSeconds: initialDuration } : {}),
            },
          },
        },
      ],
      edges: [],
    }

    const userProjectDir = path.join(projectRoot, `user-${userId}`)
    fs.mkdirSync(userProjectDir, { recursive: true })
    const projectFile = path.join(userProjectDir, `${projectId}.json`)
    fs.writeFileSync(
      projectFile,
      JSON.stringify(
        {
          version: 3,
          id: projectId,
          createdAt: seededCreatedAt,
          updatedAt: seededUpdatedAt,
          lastOpenedAt: seededLastOpenedAt,
          workspaceDirectory: workspaceDir,
          workflow: JSON.parse(serializeWorkflow(initialWorkflow)) as Record<string, unknown>,
        },
        null,
        2,
      ),
    )

    const beforeBytes = fs.readFileSync(projectFile)
    const beforeMtimeMs = fs.statSync(projectFile).mtimeMs
    const beforeWorkspaceEntries = fs.readdirSync(workspaceDir)

    // 1. Open through real CanvasProjectStore (must not write lastOpenedAt or rewrite file).
    const opened = await projects.open(userId, projectId)
    expect(opened.project.updatedAt).toBe(seededUpdatedAt)
    expect(opened.project.lastOpenedAt).toBe(seededLastOpenedAt)
    expect(fs.readFileSync(projectFile).equals(beforeBytes)).toBe(true)

    // 2. Hydrate App.tsx state from opened project.
    const parsedWorkflow = JSON.parse(opened.content) as WorkflowFile
    let nodes: CanvasNode[] = parsedWorkflow.nodes.map(toCanvasNode)
    let autoSaveState: 'idle' | 'pending' | 'saving' | 'saved' | 'failed' = 'pending'
    const lastConfirmedContentRef = {
      current: serializeWorkflow(
        { ...parsedWorkflow, nodes: nodes.map(toWorkflowNode) },
        canvasCapabilities().project,
      ),
    }
    const projectHydrationRef = { current: true }
    const lastAutosaveSignatureRef = { current: null as string | null }
    const lastAutosaveGraphSignatureRef = { current: null as string | null }
    const autoSaveRevisionRef = { current: 0 }
    const autosaveTimerRef = { current: null as ReturnType<typeof setTimeout> | null }
    const projectSaveChainRef = { current: Promise.resolve() }
    const projectEpochRef = { current: 1 }

    const captureWorkflow = (): WorkflowFile => ({
      ...parsedWorkflow,
      nodes: nodes.map(toWorkflowNode),
    })

    const latestBrowserSnapshotRef = {
      current: {
        project: opened.project,
        ...inspectCanvasWorkflowSnapshot(captureWorkflow(), canvasCapabilities().project),
      } as { project: typeof opened.project } & Pick<CanvasWorkflowSnapshot, 'content' | 'errorMessage'>,
    }

    const queueProjectSave = vi.fn((project: typeof opened.project, content: string, _revision: number) => {
      const savePromise = projects.save(userId, project.id, content).then((saved) => {
        lastConfirmedContentRef.current = content
        latestBrowserSnapshotRef.current = { project: saved, content, errorMessage: null }
      })
      projectSaveChainRef.current = savePromise
      return savePromise
    })

    const catalogItem: CanvasListedAssetSummary = {
      assetId: globalAudio.assetId,
      mediaType: 'audio',
      localUrl: globalAudio.localUrl,
      thumbnailUrl: '',
      mimeType: 'audio/wav',
      fileName: 'one-sec.wav',
      displayName: 'one-sec.wav',
      createdAt: '2026-10-15T08:00:00.000Z',
      durationSeconds: 1,
    }

    let markListSettled!: () => void
    const listSettled = new Promise<void>((resolve) => { markListSettled = resolve })
    const listAssets = vi.fn(async () => {
      const context = await manager.forProject(userId, projectId)
      const page = await context.media.listOwnedPage(userId)
      expect(page.total).toBe(0)
      return { ...emptyCanvasAssetPage(), items: [catalogItem], total: 1 }
    })

    vi.stubGlobal('window', { xingmangCanvasHost: {}, setTimeout, clearTimeout })

    const setNodes = vi.fn((updater: CanvasNode[] | ((current: CanvasNode[]) => CanvasNode[])) => {
      nodes = typeof updater === 'function' ? updater(nodes) : updater
      const snapshot = createCanvasSaveRevision(captureWorkflow, canvasCapabilities().project)
      latestBrowserSnapshotRef.current = {
        project: opened.project,
        content: snapshot.content,
        errorMessage: snapshot.errorMessage,
      }
    })

    const runAutosaveEffect = () => {
      const workflowSerialization = createCanvasSaveRevision(captureWorkflow, canvasCapabilities().project)
      latestBrowserSnapshotRef.current = {
        project: opened.project,
        content: workflowSerialization.content,
        errorMessage: workflowSerialization.errorMessage,
      }
      return actualAppEffect('signature === lastAutosaveSignatureRef.current', {
        projectCanEdit: true,
        window: { xingmangCanvasHost: {}, setTimeout, clearTimeout },
        activeProject: opened.project,
        closeBusyRef: { current: false },
        projectTransitionRef: { current: false },
        saveConflictRef: { current: false },
        draftRecoveryPendingRef: { current: false },
        collaborationState: null,
        collaborationRef: { current: null },
        deferMotionSave: false,
        setAutoSaveState: (next: typeof autoSaveState | ((prev: typeof autoSaveState) => typeof autoSaveState)) => {
          autoSaveState = typeof next === 'function' ? next(autoSaveState) : next
        },
        workflowSerialization,
        projectHydrationRef,
        lastAutosaveSignatureRef,
        lastAutosaveGraphSignatureRef,
        lastConfirmedContentRef,
        projectEpochRef,
        projectCanEditRef: { current: true },
        projectSaveChainRef,
        latestBrowserSnapshotRef,
        canvasWorkflowSnapshotNeedsSave,
        autoSaveRevisionRef,
        autosaveTimerRef,
        queueProjectSave,
        setBanner: vi.fn(),
        canvasAutosaveErrorMessage,
      })()
    }

    // Hydration pass
    runAutosaveEffect()
    expect(projectHydrationRef.current).toBe(false)
    expect(autoSaveState).toBe('saved')

    // 3. Run real App.tsx catalog listAssets useEffect -> backfills memory durationSeconds
    let assetCatalog: CanvasAssetSummary[] = []
    actualAppEffect('setAssetQuery(query)', {
      window: { xingmangCanvasHost: {} },
      assetsRequestRevisionRef: { current: 0 },
      currentAssetLibraryScope: () => `${userId}:${projectId}`,
      agentMountedRef: { current: true },
      assetQueryGenerationRef: { current: 0 },
      assetQueryRef: { current: null },
      setAssetQuery: vi.fn(),
      setAssetPage: vi.fn(),
      setAssetCatalog: (updater: CanvasAssetSummary[] | ((curr: CanvasAssetSummary[]) => CanvasAssetSummary[])) => {
        assetCatalog = typeof updater === 'function' ? updater(assetCatalog) : updater
      },
      activeProject: opened.project,
      setAssetsLoading: (loading: boolean) => {
        if (!loading) markListSettled()
      },
      hostBridge: () => ({ listAssets }),
      emptyCanvasAssetPage,
      setNodes,
      applyCatalogClipDurationToNodes,
      setBanner: vi.fn(),
    })()

    await listSettled
    await flushMicrotasks()
    expect(listAssets).toHaveBeenCalledTimes(1)
    expect(nodes[0].data.result?.durationSeconds).toBe(1)

    // 4. Trigger autosave effect with catalog-enriched nodes & advance past 800ms debounce
    runAutosaveEffect()
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()

    expect(queueProjectSave).not.toHaveBeenCalled()
    expect(autoSaveState).toBe('saved')
    expect(canvasWorkflowSnapshotNeedsSave(latestBrowserSnapshotRef.current, lastConfirmedContentRef.current)).toBe(false)
    expect(fs.readFileSync(projectFile).equals(beforeBytes)).toBe(true)
    expect(fs.statSync(projectFile).mtimeMs).toBe(beforeMtimeMs)
    expect(fs.readdirSync(workspaceDir)).toEqual(beforeWorkspaceEntries)

    const reopenedAfterIdle = await projects.open(userId, projectId)
    expect(reopenedAfterIdle.project.updatedAt).toBe(seededUpdatedAt)
    expect(reopenedAfterIdle.project.lastOpenedAt).toBe(seededLastOpenedAt)

    // 5. Perform an explicit user edit and confirm autosave still writes cleanly after 800ms
    setNodes((current) =>
      current.map((node) => ({
        ...node,
        data: { ...node.data, prompt: '用户主动修改后的提示词' },
      })),
    )
    runAutosaveEffect()
    await vi.advanceTimersByTimeAsync(850)
    await flushMicrotasks()

    expect(queueProjectSave).toHaveBeenCalledTimes(1)
    const reopenedAfterEdit = await projects.open(userId, projectId)
    const persistedAfterEdit = JSON.parse(reopenedAfterEdit.content) as WorkflowFile
    expect(persistedAfterEdit.nodes[0].data.prompt).toBe('用户主动修改后的提示词')
    if (initialDuration === undefined) {
      expect(persistedAfterEdit.nodes[0].data.result?.durationSeconds).toBeUndefined()
    } else {
      expect(persistedAfterEdit.nodes[0].data.result?.durationSeconds).toBe(1)
    }
  })
})
