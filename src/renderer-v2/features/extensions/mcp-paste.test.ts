import { describe, expect, it } from 'vitest'
import {
  buildLaunchCommand,
  launchCommandSplitsArguments,
  mcpHeaderLines,
  mcpNameFrom,
  mcpPasteChoiceLabel,
  mcpPasteNotice,
  mcpPastePlaceholders,
  parseMcpPaste,
  splitCommandLine,
  type McpPasteResult,
} from './mcp-paste'

function servers(result: McpPasteResult) {
  if (result.status !== 'ok') throw new Error(`expected servers, got ${JSON.stringify(result)}`)
  return result.servers
}

describe('parseMcpPaste', () => {
  it('reads the mcpServers block most providers hand out, keeping each server name', () => {
    const result = parseMcpPaste(`{
      "mcpServers": {
        "amap-maps": {
          "command": "npx",
          "args": ["-y", "@amap/amap-maps-mcp-server"],
          "env": { "AMAP_MAPS_API_KEY": "abc123" }
        },
        "github": {
          "type": "http",
          "url": "https://api.githubcopilot.com/mcp/",
          "headers": { "Authorization": "Bearer ghp_real" }
        }
      }
    }`)
    expect(servers(result)).toEqual([
      {
        name: 'amap-maps',
        config: { type: 'stdio', command: 'npx', args: ['-y', '@amap/amap-maps-mcp-server'], env: { AMAP_MAPS_API_KEY: 'abc123' } },
        problem: null,
      },
      {
        name: 'github',
        config: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ghp_real' } },
        problem: null,
      },
    ])
  })

  it('accepts comments, trailing commas, curly quotes and a fragment without the outer braces', () => {
    const commented = parseMcpPaste('{\n  // 复制自说明\n  "servers": { "docs": { "url": "https://docs.example.com/mcp", }, },\n}')
    expect(servers(commented)[0]?.config).toEqual({ type: 'http', url: 'https://docs.example.com/mcp', headers: {} })
    const curly = parseMcpPaste('{ \u201Cfetch\u201D: { \u201Ccommand\u201D: \u201Cuvx\u201D, \u201Cargs\u201D: [\u201Cmcp-server-fetch\u201D] } }')
    expect(servers(curly)).toEqual([
      { name: 'fetch', config: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], env: {} }, problem: null },
    ])
    const fragment = parseMcpPaste('"memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] }')
    expect(servers(fragment)[0]?.name).toBe('memory')
  })

  it('reads a single server on its own, the VS Code, OpenCode and Zed layouts', () => {
    expect(servers(parseMcpPaste('{ "command": "npx", "args": ["-y", "@upstash/context7-mcp@1.0.0"] }'))).toEqual([
      { name: 'context7-mcp', config: { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp@1.0.0'], env: {} }, problem: null },
    ])
    expect(servers(parseMcpPaste('{ "mcp": { "servers": { "time": { "type": "stdio", "command": "uvx", "args": ["mcp-server-time"] } } } }'))[0]?.name)
      .toBe('time')
    expect(servers(parseMcpPaste(JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        local: { type: 'local', command: ['npx', '-y', 'demo-server'], environment: { TOKEN: 't' }, enabled: true },
        remote: { type: 'remote', url: 'https://mcp.example.com/mcp', headers: { 'X-Key': 'k' } },
      },
    })))).toEqual([
      { name: 'local', config: { type: 'stdio', command: 'npx', args: ['-y', 'demo-server'], env: { TOKEN: 't' } }, problem: null },
      { name: 'remote', config: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { 'X-Key': 'k' } }, problem: null },
    ])
    expect(servers(parseMcpPaste('{ "context_servers": { "zed": { "command": { "path": "node", "args": ["server.js"], "env": {} } } } }'))[0]?.config)
      .toEqual({ type: 'stdio', command: 'node', args: ['server.js'], env: {} })
  })

  it('reads the Codex and Grok TOML tables, headers included', () => {
    const result = parseMcpPaste([
      '# Codex',
      '[mcp_servers.context7]',
      'command = "npx"',
      'args = [',
      '  "-y", # 包名',
      '  "@upstash/context7-mcp",',
      ']',
      'env = { "CONTEXT7_API_KEY" = "ctx-1" }',
      '',
      '[mcp_servers.figma]',
      'url = \'https://mcp.figma.com/mcp\'',
      'bearer_token_env_var = "FIGMA_TOKEN"',
      '',
      '[mcp_servers.figma.http_headers]',
      '"X-Figma-Region" = "us-east-1"',
      '',
      '[mcp_servers.grok_remote]',
      'url = "https://grok.example.com/mcp"',
      'enabled = true',
      '[mcp_servers.grok_remote.headers]',
      'Authorization = "Bearer \\u0041BC"',
    ].join('\n'))
    expect(servers(result)).toEqual([
      { name: 'context7', config: { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { CONTEXT7_API_KEY: 'ctx-1' } }, problem: null },
      { name: 'figma', config: { type: 'http', url: 'https://mcp.figma.com/mcp', headers: { 'X-Figma-Region': 'us-east-1' }, bearerTokenEnvVar: 'FIGMA_TOKEN' }, problem: null },
      { name: 'grok_remote', config: { type: 'http', url: 'https://grok.example.com/mcp', headers: { Authorization: 'Bearer ABC' } }, problem: null },
    ])
  })

  it('gives up on TOML it does not fully understand instead of guessing', () => {
    for (const text of [
      '[mcp_servers.a]\ncommand = """npx"""',
      '[[mcp_servers.a]]\ncommand = "npx"',
      '[mcp_servers.a]\ncommand = "npx" args = []',
      '[mcp_servers.a]\nstarted = 1979-05-27',
      '[mcp_servers.a]\ncommand = "npx"\ncommand = "uvx"',
    ]) {
      expect(parseMcpPaste(text)).toMatchObject({ status: 'failed', problem: expect.stringContaining('原样复制到此处') })
    }
  })

  it('refuses TOML keys that name the object prototype and leaves the shared prototype untouched', () => {
    const before = Object.getOwnPropertyNames(Object.prototype)
    try {
      for (const text of [
        '[mcp_servers.__proto__]\ncommand = "npx"',
        '[mcp_servers.a.__proto__]\npolluted = "yes"',
        '[mcp_servers.a]\ncommand = "npx"\n__proto__.polluted = "yes"',
        '[mcp_servers.a]\ncommand = "npx"\n"__proto__" = { polluted = "yes" }',
        '[mcp_servers.a]\ncommand = "npx"\nenv = { __proto__ = { polluted = "yes" } }',
        '[mcp_servers.a.constructor.prototype]\npolluted = "yes"',
        '[mcp_servers.a]\ncommand = "npx"\nprototype = "yes"',
      ]) {
        expect(parseMcpPaste(text)).toMatchObject({ status: 'failed', problem: expect.stringContaining('原样复制到此处') })
      }
      expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before)
    } finally {
      // 万一又改坏了，写进原型的东西别留给后面的用例。
      for (const name of Object.getOwnPropertyNames(Object.prototype)) {
        if (!before.includes(name)) Reflect.deleteProperty(Object.prototype, name)
      }
    }
  })

  it('treats names inherited by plain objects as ordinary TOML keys', () => {
    expect(servers(parseMcpPaste('[mcp_servers.toString]\ncommand = "npx"\nenv = { hasOwnProperty = "1", valueOf = "2" }')))
      .toEqual([{ name: 'toString', config: { type: 'stdio', command: 'npx', args: [], env: { hasOwnProperty: '1', valueOf: '2' } }, problem: null }])
  })

  it('reads the claude / codex / grok `mcp add` lines from their docs', () => {
    expect(servers(parseMcpPaste('claude mcp add --transport http notion https://mcp.notion.com/mcp'))).toEqual([
      { name: 'notion', config: { type: 'http', url: 'https://mcp.notion.com/mcp', headers: {} }, problem: null },
    ])
    expect(servers(parseMcpPaste(
      'claude mcp add --transport http corridor https://app.corridor.dev/api/mcp --header "Authorization: Bearer abc" "X-Team: one"',
    ))[0]?.config).toEqual({ type: 'http', url: 'https://app.corridor.dev/api/mcp', headers: { Authorization: 'Bearer abc', 'X-Team': 'one' } })
    expect(servers(parseMcpPaste('claude mcp add my-server -e API_KEY=xxx-1 --scope user -- npx -y my-mcp-server'))[0]).toEqual({
      name: 'my-server', config: { type: 'stdio', command: 'npx', args: ['-y', 'my-mcp-server'], env: { API_KEY: 'xxx-1' } }, problem: null,
    })
    expect(servers(parseMcpPaste('codex mcp add context7 --env TOKEN=t -- npx -y @upstash/context7-mcp'))[0]?.config)
      .toEqual({ type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { TOKEN: 't' } })
    expect(servers(parseMcpPaste('codex mcp add figma --url https://mcp.figma.com/mcp --bearer-token-env-var FIGMA_TOKEN'))[0]?.config)
      .toEqual({ type: 'http', url: 'https://mcp.figma.com/mcp', headers: {}, bearerTokenEnvVar: 'FIGMA_TOKEN' })
    expect(servers(parseMcpPaste('grok mcp add -H "X-Api-Key: k" docs https://docs.example.com/mcp'))[0]?.config)
      .toEqual({ type: 'http', url: 'https://docs.example.com/mcp', headers: { 'X-Api-Key': 'k' } })
    // 文档里拆成几行、带提示符的写法。
    expect(servers(parseMcpPaste('$ claude mcp add airtable \\\n  --env AIRTABLE_API_KEY=key \\\n  -- npx -y airtable-mcp-server'))[0]?.config)
      .toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'airtable-mcp-server'], env: { AIRTABLE_API_KEY: 'key' } })
    expect(servers(parseMcpPaste('claude mcp add-json weather \'{"type":"stdio","command":"/path/to/weather-cli","args":["--api-key","abc"]}\''))[0])
      .toEqual({ name: 'weather', config: { type: 'stdio', command: '/path/to/weather-cli', args: ['--api-key', 'abc'], env: {} }, problem: null })
  })

  it('reads a bare start command or address and suggests a name for it', () => {
    expect(servers(parseMcpPaste('npx -y @modelcontextprotocol/server-filesystem@2026.8.31 "D:\\My Projects"'))).toEqual([
      {
        name: 'server-filesystem',
        config: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2026.8.31', 'D:\\My Projects'], env: {} },
        problem: null,
      },
    ])
    expect(servers(parseMcpPaste('GITHUB_TOKEN=t docker run -i --rm -e GITHUB_TOKEN ghcr.io/github/github-mcp-server:latest'))[0]).toMatchObject({
      name: 'github-mcp-server',
      config: { command: 'docker', env: { GITHUB_TOKEN: 't' } },
    })
    expect(servers(parseMcpPaste('https://mcp.amap.com/mcp?key=abc'))).toEqual([
      { name: 'amap', config: { type: 'http', url: 'https://mcp.amap.com/mcp?key=abc', headers: {} }, problem: null },
    ])
    expect(servers(parseMcpPaste('C:\\tools\\my-server.exe --stdio'))[0]?.name).toBe('my-server')
  })

  it('splits a whole command line written into "command" when there are no arguments', () => {
    expect(servers(parseMcpPaste('{ "x": { "command": "npx -y @acme/tool" } }'))[0]?.config)
      .toEqual({ type: 'stdio', command: 'npx', args: ['-y', '@acme/tool'], env: {} })
    // 带路径的是一个程序，空格是路径的一部分。
    expect(servers(parseMcpPaste('{ "x": { "command": "C:\\\\Program Files\\\\tool\\\\server.exe" } }'))[0]?.config)
      .toEqual({ type: 'stdio', command: 'C:\\Program Files\\tool\\server.exe', args: [], env: {} })
  })

  it('cleans up names the tools would refuse and falls back to a suggestion', () => {
    const result = parseMcpPaste('{ "mcpServers": { "my.server v2": { "url": "https://a.example.com/mcp" }, "高德地图": { "url": "https://mcp.amap.com/mcp" } } }')
    expect(servers(result).map((server) => server.name)).toEqual(['my-server-v2', 'amap'])
    expect(mcpNameFrom('--a__b--')).toBe('a__b')
    expect(mcpNameFrom('x'.repeat(50))).toHaveLength(40)
  })

  it('says why a server cannot be added: SSE, other transports, missing parts, bad formats', () => {
    const result = parseMcpPaste(JSON.stringify({
      mcpServers: {
        old: { type: 'sse', url: 'https://mcp.example.com/sse' },
        guessed: { url: 'https://mcp.example.com/sse' },
        socket: { type: 'websocket', url: 'wss://mcp.example.com' },
        empty: { type: 'stdio' },
        args: { command: 'npx', args: [{ bad: true }] },
        env: { command: 'npx', env: { 'BAD-NAME': 'x' } },
        headers: { url: 'https://mcp.example.com/mcp', headers: { 'Bad Name': 'x' } },
        scheme: { url: 'ftp://mcp.example.com' },
      },
    }))
    expect(servers(result).map((server) => [server.name, server.config, server.problem])).toEqual([
      ['old', null, expect.stringContaining('SSE')],
      ['guessed', null, expect.stringContaining('SSE')],
      ['socket', null, '该连接方式无法在此添加，请尝试提供方给出的其他配置。'],
      ['empty', null, '未在内容中找到启动命令或服务地址。'],
      ['args', null, expect.stringContaining('附加参数格式不正确')],
      ['env', null, expect.stringContaining('附加设置格式不正确')],
      ['headers', null, expect.stringContaining('请求头格式不正确')],
      ['scheme', null, '服务地址需以 http:// 或 https:// 开头'],
    ])
    expect(servers(parseMcpPaste('claude mcp add --transport sse asana https://mcp.asana.com/sse'))[0]?.problem).toContain('SSE')
    expect(servers(parseMcpPaste('https://mcp.example.com/sse'))[0]?.problem).toContain('SSE')
  })

  it('fails in plain words when nothing usable is in the paste', () => {
    expect(parseMcpPaste('   ')).toEqual({ status: 'empty' })
    for (const text of ['随便写的一句话', 'hello world', '{ "mcpServers": ', 'npx "unterminated', 'line one\nline two']) {
      expect(parseMcpPaste(text)).toMatchObject({ status: 'failed', problem: expect.stringContaining('原样复制到此处') })
    }
    expect(parseMcpPaste('{ "theme": "dark" }')).toEqual({
      status: 'failed',
      problem: '未在内容中找到启动命令或服务地址，可能复制不完整，请对照提供方说明检查。',
    })
  })
})

describe('splitCommandLine', () => {
  it('keeps quoted spaces and Windows backslashes, and rejects an unclosed quote', () => {
    expect(splitCommandLine('node "C:\\My Tools\\a.js" \'x y\' "say \\"hi\\""')).toEqual(['node', 'C:\\My Tools\\a.js', 'x y', 'say "hi"'])
    expect(splitCommandLine('a "" b')).toEqual(['a', '', 'b'])
    expect(splitCommandLine('npx "oops')).toBeNull()
  })
})

describe('buildLaunchCommand', () => {
  it('splits a whole command line typed into the launch box into the program and its arguments', () => {
    expect(buildLaunchCommand('  npx -y @amap/amap-maps-mcp-server  ', [])).toEqual({ command: 'npx', args: ['-y', '@amap/amap-maps-mcp-server'] })
    expect(buildLaunchCommand('uvx mcp-server-fetch', [])).toEqual({ command: 'uvx', args: ['mcp-server-fetch'] })
    // 中文输入法打出来的全角空格也算分隔。
    expect(buildLaunchCommand('npx\u3000-y\u3000pkg', [])).toEqual({ command: 'npx', args: ['-y', 'pkg'] })
    expect(buildLaunchCommand('node "C:\\My Tools\\server.js" --port 3', [])).toEqual({ command: 'node', args: ['C:\\My Tools\\server.js', '--port', '3'] })
    expect(buildLaunchCommand('C:\\nodejs\\npx.cmd -y pkg', [])).toEqual({ command: 'C:\\nodejs\\npx.cmd', args: ['-y', 'pkg'] })
  })

  it('splits any bare program name or program file path, not only the well-known runners', () => {
    expect(buildLaunchCommand('my-server --stdio', [])).toEqual({ command: 'my-server', args: ['--stdio'] })
    expect(buildLaunchCommand('C:\\tools\\server.exe --stdio', [])).toEqual({ command: 'C:\\tools\\server.exe', args: ['--stdio'] })
    expect(buildLaunchCommand('D:\\bin\\start.BAT --port 3', [])).toEqual({ command: 'D:\\bin\\start.BAT', args: ['--port', '3'] })
  })

  it('takes a quoted program as one piece and drops the quotes, even with nothing after it', () => {
    expect(buildLaunchCommand('"C:\\Program Files\\nodejs\\node.exe" server.js', [])).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe', args: ['server.js'],
    })
    expect(buildLaunchCommand('"C:\\Program Files\\My Tool\\tool.exe" --stdio', [])).toEqual({
      command: 'C:\\Program Files\\My Tool\\tool.exe', args: ['--stdio'],
    })
    expect(buildLaunchCommand("'/Users/me/My Tools/server'", [])).toEqual({ command: '/Users/me/My Tools/server', args: [] })
  })

  it('puts what it split off in front of the extra arguments already filled in', () => {
    expect(buildLaunchCommand('npx -y', ['pkg', ''])).toEqual({ command: 'npx', args: ['-y', 'pkg', ''] })
    expect(buildLaunchCommand('"C:\\Program Files\\nodejs\\node.exe"', ['server.js'])).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe', args: ['server.js'],
    })
  })

  it('leaves a single program, an unquoted path with spaces and anything it cannot read exactly as before', () => {
    expect(buildLaunchCommand(' npx ', ['-y', 'pkg'])).toEqual({ command: 'npx', args: ['-y', 'pkg'] })
    expect(buildLaunchCommand('C:\\Program Files\\nodejs\\node.exe', ['server.js'])).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe', args: ['server.js'],
    })
    // 第一段长得像 node，但它只是一个带空格的文件夹的前半截。
    expect(buildLaunchCommand('D:\\node tools\\server.exe', [])).toEqual({ command: 'D:\\node tools\\server.exe', args: [] })
    expect(buildLaunchCommand('/Users/me/go projects/server --stdio', [])).toEqual({ command: '/Users/me/go projects/server --stdio', args: [] })
    // 路径里的单引号（O'Brien）不当成引号拆。
    expect(buildLaunchCommand("C:\\Users\\O'Brien\\tool.exe", [])).toEqual({ command: "C:\\Users\\O'Brien\\tool.exe", args: [] })
    expect(buildLaunchCommand('npx -y "oops', [])).toEqual({ command: 'npx -y "oops', args: [] })
    // 没加引号、第一段又不是程序文件的路径：拆不准，照原样交。
    expect(buildLaunchCommand('/usr/local/bin/my-server --stdio', [])).toEqual({ command: '/usr/local/bin/my-server --stdio', args: [] })
  })
})

describe('launchCommandSplitsArguments', () => {
  it('is true only when the launch box will hand some arguments over separately', () => {
    expect(launchCommandSplitsArguments('npx -y @amap/amap-maps-mcp-server')).toBe(true)
    expect(launchCommandSplitsArguments('"C:\\Program Files\\My Tool\\tool.exe" --stdio')).toBe(true)
    expect(launchCommandSplitsArguments('my-server --stdio')).toBe(true)
  })

  it('stays false for a single program, a quoted path alone, an unquoted path with spaces and unreadable text', () => {
    expect(launchCommandSplitsArguments('')).toBe(false)
    expect(launchCommandSplitsArguments('  npx  ')).toBe(false)
    expect(launchCommandSplitsArguments('"C:\\Program Files\\nodejs\\node.exe"')).toBe(false)
    expect(launchCommandSplitsArguments('C:\\Program Files\\nodejs\\node.exe')).toBe(false)
    expect(launchCommandSplitsArguments('D:\\node tools\\server.exe')).toBe(false)
    expect(launchCommandSplitsArguments('npx -y "oops')).toBe(false)
  })
})

describe('mcpPastePlaceholders', () => {
  it('names the settings and headers still holding example text', () => {
    expect(mcpPastePlaceholders({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg', '/path/to/allowed/files'],
      env: { AMAP_MAPS_API_KEY: '您在高德官网上申请的key', EMPTY: '', REAL: 'f3a9c1', TOKEN: '<YOUR_TOKEN>' },
    })).toEqual(['AMAP_MAPS_API_KEY', 'EMPTY', 'TOKEN', '附加参数'])
    expect(mcpPastePlaceholders({
      type: 'http',
      url: 'https://mcp.amap.com/mcp?key=YOUR_API_KEY',
      headers: { Authorization: 'Bearer ${input:github_token}', 'X-Key': 'sk-xxxx', 'X-Real': 'sk-9fa1' },
    })).toEqual(['服务地址', 'Authorization', 'X-Key'])
    expect(mcpPastePlaceholders({ type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ghp_real' } })).toEqual([])
  })
})

describe('mcpPasteNotice', () => {
  it('says what was found, what still needs the customer, and how to add the rest of a multi-server paste', () => {
    expect(mcpPasteNotice({ status: 'empty' }, 0)).toBeNull()
    expect(mcpPasteNotice(parseMcpPaste('hello world'), 0)).toMatchObject({ tone: 'warn', title: '无法识别此配置' })
    expect(mcpPasteNotice(parseMcpPaste('{ "command": "npx", "args": ["-y", "@acme/tool"] }'), 0)).toEqual({
      tone: 'ok',
      title: '已识别：本地程序「tool」',
      body: '已自动填写下方各项，请确认后点击「添加」。',
    })
    const pair = parseMcpPaste('{ "mcpServers": { "a": { "url": "https://a.example.com/mcp", "headers": { "Authorization": "Bearer <token>" } }, "b": { "type": "sse", "url": "https://b.example.com/sse" } } }')
    expect(mcpPasteNotice(pair, 0)).toEqual({
      tone: 'warn',
      title: '已识别：网络服务「a」',
      body: '已自动填写下方各项。Authorization 仍为说明中的示例文字，请替换为实际内容后点击「添加」。每次添加一个，添加后可再次粘贴同一段内容并选择下一个。',
    })
    expect(mcpPasteNotice(pair, 1)).toMatchObject({ tone: 'warn', title: '「b」无法添加' })
  })

  it('labels unnamed servers by position and writes headers one per line', () => {
    expect(mcpPasteChoiceLabel({ name: '', config: null, problem: 'x' }, 2)).toBe('第 3 个')
    expect(mcpHeaderLines({ Authorization: 'Bearer a', 'X-Region': 'cn' })).toBe('Authorization: Bearer a\nX-Region: cn')
  })
})

describe('MCP paste authentication', () => {
  it('preserves explicit authentication names and refuses conversions that would lose authentication', () => {
    const url = 'https://one.example.test/mcp'
    const auth = { bearerTokenEnvVar: 'DOCS_TOKEN', oauthClientId: 'desk', oauthResource: 'files' }
    for (const raw of [JSON.stringify({ url, ...auth }), 'codex mcp add docs --url ' + url + ' --bearer-token-env-var DOCS_TOKEN --oauth-client-id desk --oauth-resource files']) {
      expect(servers(parseMcpPaste(raw))[0]?.config).toEqual({ type: 'http', url, headers: {}, ...auth })
    }
    for (const extra of [{ env_http_headers: { Authorization: 'TOKEN' } }, { oauth: {} }, { bearer_token_env_var: 'not valid' }, { headersHelper: 'helper' }]) {
      const entry = servers(parseMcpPaste(JSON.stringify({ url, ...extra })))[0]
      expect(entry?.config).toBeNull()
      expect(entry?.problem).toContain('认证')
    }
  })
})
