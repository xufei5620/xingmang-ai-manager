import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openProjectFolder, type ProjectFolder } from '../task-rollback/file-state'
import { cleanLine, closingMark, createBlockId, createResultStream, openingMark, readAnswerBlock, readResultText, stripAnswerBlock } from './answer-block'
import { createFileLocks } from './file-locks'
import { decidePermission } from './permission'
import { buildSchedule, readPlan, readRouting, readVerdict, type SchedulableTask } from './plan'
import { buildCopyName } from './service'

let base: string
let folder: ProjectFolder

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-plan-')))
  fs.mkdirSync(path.join(base, '项目', '资料'), { recursive: true })
  folder = openProjectFolder(path.join(base, '项目'))
})

afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function block(id: string, value: unknown): string {
  return `${openingMark(id)}\n${JSON.stringify(value)}\n${closingMark(id)}`
}

function item(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { title: '甲', goal: '目标', requirements: ['要求'], writes: ['甲.md'], after: [], ...changes }
}

describe('answer block', () => {
  const id = createBlockId()

  it('reads the one block that carries the id of this round', () => {
    expect(readAnswerBlock(`说明\n${block(id, { a: 1 })}\n`, id)).toEqual({ a: 1 })
    expect(readAnswerBlock(`${openingMark(id)}\n\`\`\`json\n{"a":1}\n\`\`\`\n${closingMark(id)}`, id)).toEqual({ a: 1 })
    expect(stripAnswerBlock(`说明\n${block(id, { a: 1 })}\n再见`, id)).toBe('说明\n\n再见')
  })

  it('reads nothing when the block is old, repeated, quoted, cut or not an object', () => {
    const good = block(id, { a: 1 })
    for (const answer of [
      block(createBlockId(), { a: 1 }),
      `${good}\n${good}`,
      `格式是 ${openingMark(id)}\n${good}`,
      `${good}\n编号是 ${id}`,
      good.slice(0, -4),
      block(id, [1]),
      `${openingMark(id)} {} `,
      `${closingMark(id)}{}${openingMark(id)}`,
      '',
    ]) expect(readAnswerBlock(answer, id)).toBeNull()
  })

  it('never accepts a block without knowing the id, with random inputs', () => {
    fc.assert(fc.property(fc.string({ maxLength: 200 }), fc.jsonValue(), (noise, value) => {
      const other = createBlockId()
      expect(readAnswerBlock(`${noise}${block(other, { value })}${noise}`, id)).toBeNull()
    }))
  })

  it('removes step lines without introducing blank rows in a table', () => {
    const first = '| 类别 | 价格 |\r\n| --- | --- |'
    const second = '| 儿童 | 10 |'
    const answer = '[XM步骤 1]\r\n' + first + '\r\n[XM步骤 2]\r\n' + second + '\r\n' + block(id, { summary: '表格' })
    expect(readResultText(answer, id)).toBe(first.replace('\r\n', '\n') + '\n' + second)
  })

  it('delivers only the messages after the last tool, without repeating an echoed final message', () => {
    const stream = createResultStream()
    stream.append('progress', '我先打开资料')
    stream.append('first', '同一句话', true)
    stream.append('second', '同一句话')
    const answer = '同一句话\n' + block(id, { summary: '两句' })
    expect(readResultText(answer, id, stream.beforeLast())).toBe('同一句话\n同一句话')
    expect(readResultText('只有最后回答', id, stream.beforeLast())).toBe('只有最后回答')
  })

  it('preserves the start of a long split result and never copies a previous message receipt', () => {
    const stream = createResultStream()
    const receipt = block(id, { summary: '不能进正文' })
    stream.append('first', '[XM正文]\n开头' + '📖'.repeat(16_000))
    stream.append('last', receipt)
    const text = readResultText(receipt, id, stream.beforeLast())
    expect(text.startsWith('开头📖')).toBe(true)
    expect(text).toMatch(/已截断/)
    expect(text.length).toBeLessThanOrEqual(12_000)
    expect(Buffer.from(text).toString()).toBe(text)
    expect(readResultText(receipt, id, '正文\n' + receipt)).toBe('正文')
  })

  it('keeps the visible text independent of truncated or repeated metadata with random inputs', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), fc.jsonValue(), (text, value) => {
      const data = block(id, { value })
      const body = '正文\n' + text + '\t📗'
      const visible = readResultText(body, id)
      expect(visible).toContain('正文\n')
      expect(visible).toMatch(/\t📗$/)
      expect(visible).not.toMatch(/(?![\t\n])[\p{Cc}\p{Bidi_Control}]/u)
      expect(readResultText(body + '\n' + data + '\n' + data, id)).toBe(visible)
      expect(readResultText(body + '\n' + data.slice(0, -4), id)).toBe(visible)
    }))
  })

  it('keeps one short line without control or direction characters, with random inputs', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), fc.integer({ min: 2, max: 60 }), (text, length) => {
      const line = cleanLine(text, length)
      expect([...line].length).toBeLessThanOrEqual(length)
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u)
    }))
  })
})

describe('teamwork plan', () => {
  it('keeps only files it can name exactly', () => {
    const reading = readPlan({ title: '周报', tasks: [item({ writes: ['甲.md', './资料/乙.docx', '资料', '资料/', '*.md', '.git/hooks/pre-commit.sh', '没有后缀'] })] }, folder)
    if (!reading.ok) throw new Error(reading.problem)
    expect(reading.plan.tasks[0].writes.map(({ relative }) => relative)).toEqual(['甲.md', '资料/乙.docx'])
    expect(reading.plan.tasks[0].writesAnywhere).toBe(true)
  })

  it('refuses a plan that is incomplete, too long, circular or leaves the folder', () => {
    expect(readPlan(null, folder).ok).toBe(false)
    expect(readPlan({ tasks: [] }, folder).ok).toBe(false)
    expect(readPlan({ tasks: Array.from({ length: 9 }, () => item()) }, folder).ok).toBe(false)
    expect(readPlan({ tasks: [item({ goal: '' })] }, folder).ok).toBe(false)
    expect(readPlan({ tasks: [item({ requirements: [] })] }, folder).ok).toBe(false)
    expect(readPlan({ tasks: [item({ writes: ['../外面.md'] })] }, folder)).toMatchObject({ ok: false, problem: expect.stringContaining('以外') })
    expect(readPlan({ tasks: [item({ after: [2] }), item({ after: [1] })] }, folder).ok).toBe(false)
    expect(readPlan({ tasks: [item({ after: [1] })] }, folder).ok).toBe(false)
  })

  it('never lets two tasks that may touch the same file run together, with random inputs', () => {
    const names = ['a', 'b', 'c', 'd']
    const tasks = fc.array(fc.record({ writes: fc.subarray(names), anywhere: fc.boolean(), after: fc.subarray([0, 1, 2, 3, 4, 5]) }), { minLength: 1, maxLength: 8 })
    fc.assert(fc.property(tasks, (list) => {
      const plan = list.map(({ writes, anywhere, after }, index): SchedulableTask => ({
        taskId: `t${index + 1}`,
        writes: writes.map((key) => ({ key })),
        writesAnywhere: anywhere,
        after: after.filter((other) => other < index).map((other) => `t${other + 1}`),
      }))
      const { blockedBy, stages } = buildSchedule(plan)
      for (const [index, left] of plan.entries()) {
        for (const id of left.after) expect(stages[id]).toBeLessThan(stages[left.taskId])
        for (const right of plan.slice(index + 1)) {
          const shared = left.writes.some(({ key }) => right.writes.some((file) => file.key === key))
          const broad = left.writesAnywhere && (right.writesAnywhere || right.writes.length > 0) || right.writesAnywhere && left.writes.length > 0
          if (shared || broad) {
            expect(blockedBy[left.taskId].includes(right.taskId) || blockedBy[right.taskId].includes(left.taskId)).toBe(true)
            expect(stages[left.taskId]).not.toBe(stages[right.taskId])
          }
        }
      }
    }))
  })

  it('needs a reason to return work and a known task to pass a message on', () => {
    expect(readVerdict({ passed: true })).toEqual({ verdict: 'passed', summary: '' })
    expect(readVerdict({ passed: false, summary: '合计不对' })).toEqual({ verdict: 'returned', summary: '合计不对' })
    for (const value of [null, {}, { passed: 'true' }, { passed: false }]) expect(readVerdict(value)).toBeNull()
    expect(readRouting({ reply: '好', tasks: [2, 2] }, ['t1', 't2'])).toEqual({ reply: '好', taskIds: ['t2'] })
    expect(readRouting({ reply: '好', tasks: [3] }, ['t1', 't2'])).toBeNull()
  })

  it('names copies after the original', () => {
    expect([buildCopyName('资料/大表.xlsx', 1), buildCopyName('大表.xlsx', 2)]).toEqual(['资料/大表_副本.xlsx', '大表_副本2.xlsx'])
  })
})

describe('teamwork permission', () => {
  function decide(changes: Partial<Parameters<typeof decidePermission>[0]>) {
    return decidePermission({ mayChange: true, mode: 'ask', folder, consented: new Set(), incomplete: false, action: { kind: 'files', files: [{ path: '甲.md', operation: 'write' }] }, ...changes })
  }

  it('lets a write through only when it is on the list or the customer chose a wider mode', () => {
    expect(decide({}).verdict).toBe('ask')
    expect(decide({ consented: new Set(['甲.md']) }).verdict).toBe('allow-after-copy')
    expect(decide({ mode: 'accept-edits' }).verdict).toBe('allow-after-copy')
    expect(decide({ consented: new Set(['甲.md']), action: { kind: 'files', files: [{ path: '甲.md', operation: 'write' }, { path: '乙.md', operation: 'write' }] } }).verdict).toBe('ask')
    expect(decide({ consented: new Set(['甲.md', '乙.md']), action: { kind: 'files', files: [{ path: '甲.md', operation: 'move', destination: '乙.md' }] } }).verdict).toBe('ask')
  })

  it('never lets a deletion, a command, an unknown or cut request, or an outside or hidden path through on its own, with random inputs', () => {
    const outside = path.join(base, '外面.md')
    const action = fc.oneof(
      fc.constantFrom('甲.md', '资料/乙.md').map((file) => ({ incomplete: false, action: { kind: 'files' as const, files: [{ path: '甲.md', operation: 'write' as const }, { path: file, operation: 'delete' as const }] } })),
      fc.string().map((command) => ({ incomplete: false, action: { kind: 'command' as const, command } })),
      fc.string().map((summary) => ({ incomplete: false, action: { kind: 'other' as const, summary } })),
      fc.constant({ incomplete: true, action: { kind: 'files' as const, files: [{ path: '甲.md', operation: 'write' as const }] } }),
      fc.constant({ incomplete: false, action: { kind: 'files' as const, files: [] } }),
      fc.constantFrom(outside, '../外面.md', '资料/../../外面.md', '.vscode/tasks.json', '资料/.env').map((file) => ({ incomplete: false, action: { kind: 'files' as const, files: [{ path: '甲.md', operation: 'write' as const }, { path: file, operation: 'write' as const }] } })),
    )
    fc.assert(fc.property(action, fc.constantFrom('ask' as const, 'accept-edits' as const, 'auto' as const, 'full-access' as const), (request, mode) => {
      expect(decide({ ...request, mode, consented: new Set(['甲.md', '资料/乙.md', '.vscode/tasks.json', '资料/.env']) }).verdict).not.toBe('allow-after-copy')
    }))
  })

  it('refuses everything from a round that may only look', () => {
    expect(decide({ mayChange: false, mode: 'full-access', consented: new Set(['甲.md']) }).verdict).toBe('deny')
  })
})

describe('teamwork file locks', () => {
  it('takes all files or none and sees two tasks waiting for each other', () => {
    const locks = createFileLocks()
    expect(locks.acquire('甲', ['1', '2'])).toEqual([])
    expect(locks.acquire('乙', ['3', '2'])).toEqual(['甲'])
    expect(locks.holderOf('3')).toBeNull()
    expect(locks.acquire('乙', ['3'])).toEqual([])
    expect(locks.wait('乙', ['甲'])).toBe(true)
    expect(locks.wait('甲', ['乙'])).toBe(false)
    locks.release('甲')
    expect(locks.acquire('乙', ['2'])).toEqual([])
  })
})
