import { describe, expect, it } from 'vitest'
import { control, inventoryWindow, observation } from './fixtures.test-support'
import { agentLineLimits, agentPayloadKinds, agentTimeoutMs, buildAgentRequest, encodeAgentRequest, type AgentCommand, type AgentOperation } from './protocol'
import { createAgentLineReader, parseAgentMessage } from './protocol-parse'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function answer(operation: AgentOperation, payload: unknown) {
  return parseAgentMessage(JSON.stringify({ seq: 7, id: 'cu-7', ok: true, payload }), (seq, id) => seq === 7 && id === 'cu-7' ? operation : null)
}

describe('desktop agent requests', () => {
  const typing: AgentCommand = {
    op: 'type_text',
    target: { windowId: '1001', processId: 4200, processStartedAt: '1', program: 'd:\\inventory\\inventory.exe', signer: 'CN=Sample', digest: null },
    params: { at: { snapshotId: 's1', ref: 'e3' }, text: '第一行\n第二行', replace: false, expect: { role: 'document', name: '正文' }, confirmed: null },
  }

  it('writes one line per request and carries its own time limit', () => {
    const line = encodeAgentRequest(buildAgentRequest(typing, 3, 'cu-3'))
    expect(line.endsWith('\n')).toBe(true)
    expect(line.trimEnd()).not.toContain('\n')
    expect(JSON.parse(line)).toMatchObject({ seq: 3, id: 'cu-3', op: 'type_text', timeoutMs: agentTimeoutMs.type_text })
  })

  it('refuses a request that is too long or has a bad number', () => {
    expect(() => encodeAgentRequest(buildAgentRequest({ ...typing, params: { ...typing.params, text: '字'.repeat(agentLineLimits.requestBytes / 3) } }, 1, 'a'))).toThrow()
    expect(() => buildAgentRequest(typing, 0, 'a')).toThrow()
    expect(() => buildAgentRequest(typing, 1, 'a b')).toThrow()
  })

  it('gives stopping far less time than the 300 ms it must finish in', () => {
    expect(agentTimeoutMs.abort).toBeLessThanOrEqual(100)
  })
})

describe('desktop agent answers', () => {
  it('reads every kind of answer', () => {
    expect(answer('click', { kind: 'ack' })).toEqual({ type: 'done', seq: 7, id: 'cu-7', payload: { kind: 'ack' } })
    expect(answer('observe', observation())).toMatchObject({ type: 'done', payload: observation() })
    expect(answer('list_windows', { kind: 'windows', windows: [inventoryWindow()] })).toMatchObject({ payload: { windows: [inventoryWindow()] } })
    for (const webPage of [true, false, null]) expect(answer('check_window', { kind: 'window-check', webPage })).toMatchObject({ payload: { webPage } })
    expect(answer('check_window', { kind: 'window-check' })).toBeNull()
    expect(answer('inspect_tree', { kind: 'tree', snapshotId: 's1', nodes: [control()], truncated: false })).toMatchObject({ payload: { nodes: [control()] } })
    expect(answer('capture_region', { kind: 'image', snapshotId: 's2', mimeType: 'image/png', width: 1, height: 1, data: png })).toMatchObject({ payload: { width: 1 } })
    expect(answer('hello', { kind: 'hello', protocol: 1, version: '1.0.0', elevated: false, permissions: null })).toMatchObject({ payload: { version: '1.0.0' } })
  })

  it('rejects an answer of another kind for every operation', () => {
    for (const operation of Object.keys(agentPayloadKinds) as AgentOperation[]) {
      const other = agentPayloadKinds[operation] === 'ack' ? { kind: 'windows', windows: [] } : { kind: 'ack' }
      expect(answer(operation, other), operation).toBeNull()
    }
  })

  it('rejects an answer nobody is waiting for', () => {
    expect(parseAgentMessage(JSON.stringify({ seq: 8, id: 'cu-8', ok: true, payload: { kind: 'ack' } }), () => null)).toBeNull()
  })

  it('rejects the whole message when one field is wrong', () => {
    const missing: Record<string, unknown> = { ...observation() }
    delete missing.passwordVisible
    expect(answer('observe', missing)).toBeNull()
    for (const row of [null, '', '张三\n816.00', '长'.repeat(1_000)]) expect(answer('observe', observation({ row, rowDigest: row ? '0f'.repeat(16) : null })), String(row)).toMatchObject({ payload: { row } })
    for (const row of [undefined, 7, ['张三'], '长'.repeat(1_001)]) expect(answer('observe', { ...observation(), row, rowDigest: 'ab' }), String(row)).toBeNull()
    // A row either was read as a whole, and then there is a mark of all of it, or there is neither.
    for (const [row, rowDigest] of [['张三', null], ['张三', ''], ['张三', undefined], ['张三', 7], ['张三', 'a'.repeat(65)], ['', 'ab'], [null, 'ab']]) {
      expect(answer('observe', { ...observation(), row, rowDigest }), `${row} ${rowDigest}`).toBeNull()
    }
    for (const aroundUnread of [undefined, null, 0, 'false']) expect(answer('observe', { ...observation(), aroundUnread }), String(aroundUnread)).toBeNull()
    expect(answer('observe', observation({ aroundUnread: true }))).toMatchObject({ payload: { aroundUnread: true } })
    for (const unnamedBetween of [undefined, null, 0, 'false']) expect(answer('observe', { ...observation(), unnamedBetween }), String(unnamedBetween)).toBeNull()
    expect(answer('observe', observation({ unnamedBetween: true }))).toMatchObject({ payload: { unnamedBetween: true } })
    for (const dialogUnread of [undefined, null, 1, 'true']) expect(answer('observe', { ...observation(), dialogUnread }), String(dialogUnread)).toBeNull()
    expect(answer('observe', observation({ dialogUnread: true }))).toMatchObject({ payload: { dialogUnread: true } })
    // Every line of a dialog says where it is written.
    const lines = [{ from: 'title', text: '提示' }, { from: 'said', text: '要保存吗？' }, { from: 'field', text: '备注' }, { from: 'pick', text: '仓库' }, { from: 'shown', text: '说明' }, { from: 'choice', text: '不再提示' }, { from: 'data', text: '张三' }]
    for (const dialog of [null, [], lines, [{ from: 'said', text: '长'.repeat(1_000) }], Array.from({ length: 400 }, () => ({ from: 'data', text: '长'.repeat(900) }))]) {
      expect(answer('observe', { ...observation(), dialog })).toMatchObject({ payload: { dialog } })
    }
    for (const dialog of [
      undefined, '提示', {}, ['提示'], [{ text: '提示' }], [{ from: 'said' }], [{ from: 'said', text: '' }], [{ from: 'said', text: 7 }], [{ from: 'button', text: '提示' }], [{ from: 'said', text: '长'.repeat(1_001) }],
      [{ from: 'said', text: '长'.repeat(600) }, { from: 'data', text: '短'.repeat(600) }], Array.from({ length: 401 }, () => ({ from: 'data', text: '张三' })),
    ]) {
      expect(answer('observe', { ...observation(), dialog }), JSON.stringify(dialog)?.slice(0, 80)).toBeNull()
    }
    expect(answer('observe', { ...observation(), dialog: [{ from: 'said', text: '提示', more: 1 }] })).toMatchObject({ payload: { dialog: [{ from: 'said', text: '提示' }] } })
    for (const field of ['controlInDialog', 'focusedInDialog', 'controlInTitleBar']) {
      for (const value of [undefined, null, 1, 'true']) expect(answer('observe', { ...observation(), [field]: value }), `${field} ${value}`).toBeNull()
      expect(answer('observe', observation({ [field]: true }))).toMatchObject({ payload: { [field]: true } })
    }
    expect(answer('observe', { ...observation(), session: 'fine' })).toBeNull()
    expect(answer('observe', { ...observation(), control: { ...control(), role: 'secret-box' } })).toBeNull()
    expect(answer('observe', { ...observation(), window: { ...inventoryWindow(), windowId: '-1' } })).toBeNull()
    expect(answer('observe', { ...observation(), window: { ...inventoryWindow(), elevated: 'no' } })).toBeNull()
    expect(answer('observe', { ...observation(), window: { ...inventoryWindow(), signer: null, signatureTrusted: true } })).toBeNull()
    expect(answer('observe', { ...observation(), window: { ...inventoryWindow(), signatureTrusted: undefined } })).toBeNull()
    expect(answer('inspect_tree', { kind: 'tree', snapshotId: 's1', nodes: Array.from({ length: 801 }, () => control()), truncated: true })).toBeNull()
    for (const line of ['', 'null', '[]', '{', '{"event":"customer_input"}', '{"seq":7,"id":"cu-7","ok":false,"code":"whatever"}']) {
      expect(parseAgentMessage(line, () => 'click'), line).toBeNull()
    }
  })

  it('never lets the content of a password box through', () => {
    const leaked = control({ role: 'password', name: '密码', value: 'hunter2' })
    expect(answer('inspect_tree', { kind: 'tree', snapshotId: 's1', nodes: [leaked], truncated: false })).toBeNull()
    expect(answer('observe', observation({ focused: leaked }))).toBeNull()
  })

  it('only takes real pictures within the size limit', () => {
    const picture = { kind: 'image', snapshotId: 's2', mimeType: 'image/png', width: 1, height: 1, data: png }
    expect(answer('capture_region', { ...picture, data: Buffer.from('<svg/>').toString('base64') })).toBeNull()
    expect(answer('capture_region', { ...picture, mimeType: 'image/svg+xml' })).toBeNull()
    expect(answer('capture_region', { ...picture, width: 5_000 })).toBeNull()
    expect(answer('capture_region', { ...picture, data: `${png.slice(0, -4)}\n==` })).toBeNull()
  })

  it('reads failures and the two unprompted messages', () => {
    expect(parseAgentMessage('{"seq":7,"id":"cu-7","ok":false,"code":"target_covered"}', () => 'click')).toEqual({ type: 'failed', seq: 7, id: 'cu-7', code: 'target_covered' })
    expect(parseAgentMessage('{"event":"beat"}', () => null)).toEqual({ type: 'beat' })
    expect(parseAgentMessage('{"event":"customer_input","escape":true}', () => null)).toEqual({ type: 'customer_input', escape: true })
  })
})

describe('desktop agent line reader', () => {
  function read(chunks: readonly Buffer[], maximum?: number) {
    const lines: string[] = []
    let overflows = 0
    const reader = createAgentLineReader({ onLine: (line) => lines.push(line), onOverflow: () => { overflows += 1 } }, maximum)
    for (const chunk of chunks) reader.push(chunk)
    return { lines, overflows }
  }

  it('joins split lines without breaking characters cut in half', () => {
    const bytes = Buffer.from('{"a":"进销存"}\r\n\n{"b":1}\n{"c"')
    expect(read([...bytes].map((byte) => Buffer.from([byte])))).toEqual({ lines: ['{"a":"进销存"}', '{"b":1}'], overflows: 0 })
    expect(read([bytes])).toEqual({ lines: ['{"a":"进销存"}', '{"b":1}'], overflows: 0 })
  })

  it('keeps what it held when the pipe reuses its buffer', () => {
    const shared = Buffer.from('ab')
    const lines: string[] = []
    const reader = createAgentLineReader({ onLine: (line) => lines.push(line), onOverflow() {} })
    reader.push(shared)
    shared.write('zz')
    reader.push(Buffer.from('c\n'))
    expect(lines).toEqual(['abc'])
  })

  it('gives up once on an endless line and reads nothing after it', () => {
    expect(read([Buffer.from('ok\n12345'), Buffer.from('67890'), Buffer.from('\nlate\n')], 8)).toEqual({ lines: ['ok'], overflows: 1 })
  })
})
