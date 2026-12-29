import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { ProviderBadge, ProviderLogo } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { buildGraphLayout, findFlights, type Box } from './graph-layout'
import { StatusDot } from './StatusDot'
import { describeTask, findPrimaryTask, findProvider, groupByStage, type TaskPresentation } from './task-state'
import type { TeamworkProvider, TeamworkTask } from './types'

interface TeamworkGraphProps {
  coordinatorId: string
  providers: ReadonlyArray<TeamworkProvider>
  tasks: ReadonlyArray<TeamworkTask>
  reviewEnabled: boolean
  primaryTaskId?: string
  /** 全部做完了，成果可以打开。 */
  finished: boolean
  /** 成果那一格写什么。不写就用最主要那一项的文件名和说明。 */
  result?: { title: string; icon: TaskIcon; detail?: string }
  onOpenTask(taskId: string): void
  onOpenResult(): void
}

type TaskIcon = NonNullable<TeamworkTask['artifact']>['icon']

interface Flight {
  key: number
  path: string
}

const designArea = { width: 580, height: 742 }
const flightMilliseconds = 1000

function boxStyle({ x, y, width, height }: Box): CSSProperties {
  return { left: x, top: y, width, height }
}

function PaperPlane() {
  return (
    <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M30 16 3 5l6 11Z" fill="#6fa3ea" />
      <path d="M30 16 3 27l6-11Z" fill="#2f6fce" />
      <path d="M30 16H9l-2 7Z" fill="#17315c" />
    </svg>
  )
}

function TaskMark({ task, tone }: { task: TeamworkTask; tone: TaskPresentation['tone'] }) {
  if (task.status === 'running' || task.status === 'reworking') return <Icon name="loader-circle" size={17} className={classNames('teamwork-spin', task.status === 'reworking' && 'reworking')} />
  if (tone === 'done') return <StatusDot tone="done" size={20} />
  if (tone === 'attention') return <StatusDot tone={task.status === 'awaiting-answer' ? 'question' : 'attention'} size={20} />
  if (tone === 'error') return <StatusDot tone="error" size={20} />
  return null
}

/** 分工图：主 AI 在上，任务在中间，成果在下。按面板的实际大小排，不整块缩放，字不会变小。 */
export function TeamworkGraph(props: TeamworkGraphProps) {
  const { tasks, providers } = props
  const frame = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState(designArea)
  const [flights, setFlights] = useState<ReadonlyArray<Flight>>([])
  const previousTasks = useRef(tasks)
  const nextFlight = useRef(0)
  const stages = useMemo(() => groupByStage(tasks), [tasks])
  const layout = useMemo(() => buildGraphLayout(stages, area), [stages, area])
  const coordinator = findProvider(providers, props.coordinatorId)
  const primary = findPrimaryTask(props)
  const result = props.result ?? { title: primary?.artifact?.name ?? '成果', icon: primary?.artifact?.icon ?? 'file', detail: primary?.executionNotice ?? primary?.resultSummary }

  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return undefined
    function measure() {
      if (element && element.clientWidth > 0) setArea({ width: element.clientWidth, height: element.clientHeight })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const paths = new Map(layout.edges.map(({ id, path }) => [id, path]))
    const added = findFlights(previousTasks.current, stages).flatMap((id) => {
      const path = paths.get(id)
      return path === undefined ? [] : [{ key: nextFlight.current += 1, path }]
    })
    previousTasks.current = tasks
    if (added.length === 0) return
    setFlights((current) => [...current, ...added])
    const keys = new Set(added.map(({ key }) => key))
    window.setTimeout(() => setFlights((current) => current.filter(({ key }) => !keys.has(key))), flightMilliseconds)
  }, [layout, stages, tasks])

  return (
    <div className="teamwork-graph" ref={frame}>
      <ScrollArea>
        <div className="teamwork-graph-canvas" style={{ height: Math.max(layout.height, area.height) }}>
          <svg width={area.width} height={Math.max(layout.height, area.height)} aria-hidden="true">
            {layout.edges.map(({ id, path, active }) => <path key={id} d={path} className={classNames(active && 'active')} />)}
          </svg>
          {coordinator && (
            <div className="teamwork-coordinator" style={boxStyle(layout.coordinator)}>
              <ProviderBadge name={coordinator.logo} />
              <span><b>{coordinator.name}</b><small>主 AI</small></span>
            </div>
          )}
          {stages.flat().map((task) => {
            const box = layout.tasks[task.id]
            const provider = findProvider(providers, task.providerId)
            const reviewer = props.reviewEnabled && (task.status === 'checking' || task.status === 'completed') ? findProvider(providers, task.reviewerId) : undefined
            const { tone, label, progress } = describeTask(task, stages, props.reviewEnabled)
            if (!box) return null
            return (
              <button
                key={task.id}
                type="button"
                className={classNames('teamwork-node', tone)}
                data-task-id={task.id}
                style={boxStyle(box)}
                aria-label={[task.title, provider?.name, label].filter(Boolean).join('，')}
                title={reviewer && `${reviewer.name} ${label}`}
                onClick={() => props.onOpenTask(task.id)}
              >
                <span className="teamwork-node-provider">
                  {provider && <ProviderBadge name={provider.logo} />}
                  <small>{provider?.name}</small>
                  <TaskMark task={task} tone={tone} />
                </span>
                <b>{task.title}</b>
                {task.artifact && <span className="teamwork-node-file"><Icon name={task.artifact.icon} size={14} /><span>{task.artifact.name}</span></span>}
                <span className="teamwork-node-status">{reviewer && <i><ProviderLogo name={reviewer.logo} size={12} /></i>}<span>{label}</span></span>
                {progress !== undefined && <u><i style={{ width: `${progress * 100}%` }} /></u>}
              </button>
            )
          })}
          <button type="button" className={classNames('teamwork-result', props.finished && 'finished')} style={boxStyle(layout.result)} disabled={!props.finished} onClick={props.onOpenResult}>
            <span className="teamwork-tile"><Icon name={result.icon} size={18} /></span>
            <span className="teamwork-fill"><b>{result.title}</b><small>{props.finished ? result.detail : '等待交付'}</small></span>
            {props.finished && <Icon name="chevron-right" size={17} />}
          </button>
          {flights.map(({ key, path }) => <i key={key} className="teamwork-flight" style={{ offsetPath: `path('${path}')` }}><PaperPlane /></i>)}
        </div>
      </ScrollArea>
    </div>
  )
}
