import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { cliVerifiedVersions } from './cli-verified-versions'
import {
  appendCodexModelCatalog,
  applyCodexRelayModelCatalog,
  borrowCodexModelEntry,
  buildCodexRelayModelCatalog,
  bundledCodexModelCatalogSource,
  bundledDeepSeekCodexModelCatalogSource,
  codexCliAcceptsModelCatalog,
  codexDesktopAcceptsModelCatalog,
  codexModelCatalogContent,
  codexModelCatalogEntryProblem,
  codexModelDisplayName,
  codexModelCatalogFileName,
  codexModelCatalogListsModel,
  codexModelCatalogRequiredCliVersion,
  codexRelayModelCatalogOutdated,
  combineCodexModelCatalogVerdicts,
  fitCodexModelCatalogToCli,
  isManagedCodexModelCatalogSetting,
  parseCodexModelCatalog,
  readBundledCodexModelCatalog,
  removeCodexRelayModelCatalog,
  resolveBundledCodexModelCatalogPath,
  resolveBundledDeepSeekCodexModelCatalogPath,
} from './codex-model-catalog'
import { isNewerVersion } from './versions'

const repositoryRoot = path.resolve(__dirname, '..')
const bundledPath = resolveBundledCodexModelCatalogPath(repositoryRoot)
const deepSeekPath = resolveBundledDeepSeekCodexModelCatalogPath(repositoryRoot)

function readDeepSeekCatalog() {
  return readBundledCodexModelCatalog(deepSeekPath, bundledDeepSeekCodexModelCatalogSource.sha256)
}
const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-catalog-'))
  temporaryDirectories.push(directory)
  return directory
}

// 一个 Codex 读得进去的最小型号；测试按需覆盖字段。
function entry(slug: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug,
    display_name: slug,
    model_messages: { instructions_template: 'You are Codex.' },
    supported_reasoning_levels: [{ effort: 'medium', description: 'Balanced' }],
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority: 1,
    support_verbosity: true,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    experimental_supported_tools: [],
    ...overrides,
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('bundled Codex model catalog', () => {
  it('is the upstream file byte for byte, as pinned by its source record', () => {
    const digest = createHash('sha256').update(fs.readFileSync(bundledPath)).digest('hex')
    expect(digest).toBe(bundledCodexModelCatalogSource.sha256)
    expect(bundledCodexModelCatalogSource).toMatchObject({ repository: 'openai/codex', path: 'codex-rs/models-manager/models.json' })
  })

  it('loads every model without dropping any, including GPT-6.1 Sol in the menu', () => {
    const catalog = readBundledCodexModelCatalog(bundledPath)
    expect(catalog.rejected).toEqual([])
    const sol = catalog.models.find((model) => model.slug === 'gpt-6.1-sol')
    expect(sol).toMatchObject({ visibility: 'list', supported_in_api: true })
    // GPT-6.3 Astra 官方标 0.177.0，带「持续」档的最多要求到 0.155.0，剩下最高的是 GPT-6.2 的 0.166.0；
    // 整份名单要求的最低版本不能高过推荐装的那一版。
    expect(codexModelCatalogRequiredCliVersion(catalog)).toBe('0.166.0')
    expect(isNewerVersion(cliVerifiedVersions.codex.recommended?.version ?? '0.0.0', codexModelCatalogRequiredCliVersion(catalog))).toBe(false)
  })

  it('lists GPT-6.3 Astra with the persistent reasoning level the relay offers since 2026-12-11', () => {
    // 「持续」（persistent）是 GPT-6.3 Astra 独有的第七档，排在 Ultra 后面；Codex 0.177.0 起才带每轮 24 小时的预算。
    const catalog = readBundledCodexModelCatalog(bundledPath)
    const astra = catalog.models.find((model) => model.slug === 'gpt-6.3-astra')
    expect(astra).toMatchObject({ visibility: 'list', supported_in_api: true, minimal_client_version: '0.177.0', display_name: 'GPT-6.3-Astra' })
    const levels = (astra?.supported_reasoning_levels as Array<{ effort: string }>).map((level) => level.effort)
    expect(levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
    const others = catalog.models.filter((model) => model.slug !== 'gpt-6.3-astra')
    expect(others.some((model) => (model.supported_reasoning_levels as Array<{ effort: string }>).some((level) => level.effort === 'persistent'))).toBe(false)
  })

  it('lists GPT-6.2 Sol and GPT-6.2 Astra, which the relay offers and Codex 0.169.0 does not ship', () => {
    // xm 站 11-18 上了这两个型号，Codex 自己是 rust-v0.169.1 才把它们放进名单；随包名单停在
    // rust-v0.169.0 时菜单里选不到，硬选上走通用资料。官方标的最低客户端版本是 0.166.0，
    // 不高过推荐的 0.169.0。
    const catalog = readBundledCodexModelCatalog(bundledPath)
    for (const slug of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
      expect(catalog.models.find((model) => model.slug === slug)).toMatchObject({
        visibility: 'list',
        supported_in_api: true,
        minimal_client_version: '0.166.0',
      })
    }
  })

  it('ships the upstream license and notice next to the catalog', () => {
    const directory = path.dirname(bundledPath)
    expect(fs.readFileSync(path.join(directory, 'LICENSE'), 'utf8')).toContain('Apache License')
    expect(fs.readFileSync(path.join(directory, 'NOTICE'), 'utf8')).toContain('OpenAI')
  })

  it('refuses a bundled copy that differs from the pinned one', () => {
    const directory = temporaryDirectory()
    const changed = path.join(directory, 'models.json')
    fs.writeFileSync(changed, fs.readFileSync(bundledPath, 'utf8').replace('"gpt-6.1-sol"', '"gpt-6.1-sol-x"'), 'utf8')
    expect(() => readBundledCodexModelCatalog(changed)).toThrow('与发布时不一致')
    const oversized = path.join(directory, 'big.json')
    fs.writeFileSync(oversized, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20))
    expect(() => readBundledCodexModelCatalog(oversized)).toThrow('大小异常')
  })
})

describe('bundled DeepSeek model metadata for Codex', () => {
  it('is the file DeepSeek publishes for Codex byte for byte, as pinned by its source record', () => {
    const digest = createHash('sha256').update(fs.readFileSync(deepSeekPath)).digest('hex')
    expect(digest).toBe(bundledDeepSeekCodexModelCatalogSource.sha256)
    expect(bundledDeepSeekCodexModelCatalogSource.url).toBe('https://api-docs.deepseek.com/quick_start/agent_integrations/codex')
  })

  it('loads both DeepSeek models with the patch tool, and only Flash takes images', () => {
    const catalog = readDeepSeekCatalog()
    expect(catalog.rejected).toEqual([])
    expect(catalog.models.map((model) => model.slug)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    for (const model of catalog.models) {
      expect(model).toMatchObject({ visibility: 'list', supported_in_api: true, apply_patch_tool_type: 'freeform', shell_type: 'shell_command' })
    }
    expect(catalog.models.map((model) => model.input_modalities)).toEqual([['text', 'image'], ['text']])
  })

  it('needs no newer Codex CLI than the recommended one', () => {
    const required = codexModelCatalogRequiredCliVersion(readDeepSeekCatalog())
    expect(required).toBe('0.164.0')
    expect(isNewerVersion(cliVerifiedVersions.codex.recommended?.version ?? '0.0.0', required)).toBe(false)
  })

  it('carries the OpenAI Codex prompt from the bundled catalog, which is where its license comes from', () => {
    // README 里「许可」那一行的依据：两项的提示词就是随包官方名单里 gpt-5.6-sol 那段，只差一处标题大小写。
    const official = readBundledCodexModelCatalog(bundledPath).models.find((model) => model.slug === 'gpt-5.6-sol')
    const template = (official?.model_messages as { instructions_template: string }).instructions_template
    for (const model of readDeepSeekCatalog().models) {
      expect(model.base_instructions).toBe(template.replace('# Destructive actions', '# Destructive Actions'))
    }
  })

  it('refuses a DeepSeek copy that differs from the pinned one', () => {
    const changed = path.join(temporaryDirectory(), 'models.json')
    fs.writeFileSync(changed, fs.readFileSync(deepSeekPath, 'utf8').replace('"deepseek-v4-pro"', '"deepseek-v5-pro"'), 'utf8')
    expect(() => readBundledCodexModelCatalog(changed, bundledDeepSeekCodexModelCatalogSource.sha256)).toThrow('与发布时不一致')
    // 不带第二个参数时照旧按官方名单的 sha256 核，DeepSeek 那份过不了。
    expect(() => readBundledCodexModelCatalog(deepSeekPath)).toThrow('与发布时不一致')
  })

  it('joins the official catalog after it, and the official entry wins a repeated name', () => {
    const official = { models: [entry('gpt-5.5'), entry('deepseek-flash', { display_name: 'official' })], rejected: [] }
    const vendor = { models: [entry('deepseek-flash'), entry('deepseek-v4-pro')], rejected: [{ slug: 'odd', reason: 'slug 无效' }] }
    const joined = appendCodexModelCatalog(official, vendor)
    expect(joined.models.map((model) => model.slug)).toEqual(['gpt-5.5', 'deepseek-flash', 'deepseek-v4-pro'])
    expect(joined.models[1]).toBe(official.models[1])
    expect(joined.rejected).toEqual([{ slug: 'odd', reason: 'slug 无效' }, { slug: 'deepseek-flash', reason: '重复的 slug' }])
  })

  it('puts the DeepSeek models the account offers in the menu next to the GPT ones, unchanged', () => {
    const joined = appendCodexModelCatalog(readBundledCodexModelCatalog(bundledPath), readDeepSeekCatalog())
    expect(joined.rejected).toEqual([])
    // 中转（new-api 的 DeepSeek 渠道）还会列出 -max、-low 这类带推理档位后缀的名字，DeepSeek 那份里没有，不进菜单。
    const built = buildCodexRelayModelCatalog(joined, ['gpt-6.1-sol', 'deepseek-v4-pro', 'deepseek-flash', 'deepseek-flash-max'])
    expect(built?.models.map((model) => model.slug)).toEqual(['gpt-6.1-sol', 'deepseek-flash', 'deepseek-v4-pro'])
    expect(built?.borrowed).toEqual([])
    expect(built?.models[1]).toBe(joined.models.find((model) => model.slug === 'deepseek-flash'))
    expect(codexModelCatalogListsModel(built!, 'deepseek-flash')).toBe(true)
    expect(parseCodexModelCatalog(codexModelCatalogContent(built!)).rejected).toEqual([])
  })

  it('gives the old DeepSeek Flash names the Flash entry, which DeepSeek still serves them with', () => {
    const joined = appendCodexModelCatalog(readBundledCodexModelCatalog(bundledPath), readDeepSeekCatalog())
    const flash = joined.models.find((model) => model.slug === 'deepseek-flash')!
    const built = buildCodexRelayModelCatalog(joined, ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])
    expect(built?.models.map((model) => model.slug)).toEqual(['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])
    expect(built?.borrowed).toEqual([
      { slug: 'deepseek-v4-flash', from: 'deepseek-flash' },
      { slug: 'deepseek-v4-flash-vision-exp', from: 'deepseek-flash' },
    ])
    expect(built?.models[0]).toEqual({ ...flash, slug: 'deepseek-v4-flash', display_name: 'DeepSeek-V4-Flash' })
    // 不带 DeepSeek 那份时没有可借的，照旧不写。
    expect(buildCodexRelayModelCatalog(readBundledCodexModelCatalog(bundledPath), ['deepseek-v4-flash'])).toBeNull()
  })
})

describe('Codex model catalog parsing', () => {
  it('drops entries Codex would refuse and keeps the first of a repeated slug', () => {
    const parsed = parseCodexModelCatalog(JSON.stringify({
      models: [
        entry('gpt-ok'),
        entry('gpt-bad-shell', { shell_type: 'bash' }),
        entry('gpt-no-prompt', { model_messages: null }),
        entry('gpt-ok', { display_name: 'second' }),
        'not an object',
      ],
    }))
    expect(parsed.models.map((model) => model.display_name)).toEqual(['gpt-ok'])
    expect(parsed.rejected).toEqual([
      { slug: 'gpt-bad-shell', reason: 'shell_type 无效' },
      { slug: 'gpt-no-prompt', reason: '缺少提示词' },
      { slug: 'gpt-ok', reason: '重复的 slug' },
      { slug: null, reason: '不是对象' },
    ])
  })

  it.each([
    ['an unknown visibility', { visibility: 'secret' }, 'visibility 无效'],
    ['a priority outside i32', { priority: 2 ** 31 }, 'priority 无效'],
    ['a truncation mode Codex does not know', { truncation_policy: { mode: 'chars', limit: 1 } }, 'truncation_policy 无效'],
    ['an unknown input modality', { input_modalities: ['text', 'video'] }, 'input_modalities 无效'],
    ['a reasoning level without a description', { supported_reasoning_levels: [{ effort: 'high' }] }, 'supported_reasoning_levels 无效'],
    ['a slug with a control character', { slug: 'gpt\n6' }, 'slug 无效'],
    ['a malformed minimal client version', { minimal_client_version: 'latest' }, 'minimal_client_version 无效'],
  ])('rejects an entry with %s', (_label, overrides, reason) => {
    expect(codexModelCatalogEntryProblem(entry('gpt-x', overrides))).toBe(reason)
  })

  it('accepts the older base_instructions spelling and leaves optional fields unset', () => {
    expect(codexModelCatalogEntryProblem(entry('gpt-x', { model_messages: undefined, base_instructions: 'You are Codex.' }))).toBeNull()
    expect(codexModelCatalogEntryProblem(entry('gpt-x', { default_verbosity: null, apply_patch_tool_type: 'freeform' }))).toBeNull()
  })

  it('refuses a catalog Codex could not start with at all', () => {
    expect(() => parseCodexModelCatalog('{')).toThrow('不是有效 JSON')
    expect(() => parseCodexModelCatalog('{"items":[]}')).toThrow('缺少型号列表')
    expect(() => parseCodexModelCatalog(JSON.stringify({ models: [entry('gpt-x', { shell_type: 'bash' })] }))).toThrow('没有可用的型号')
  })
})

describe('Codex relay model catalog', () => {
  const official = { models: [entry('gpt-6-astra'), entry('gpt-6.1-sol'), entry('codex-auto-review', { visibility: 'hide' }), entry('gpt-5.5')] }

  it('keeps only the models the account can use, in the official order and unchanged', () => {
    const catalog = buildCodexRelayModelCatalog(official, ['gpt-5.5', ' gpt-6.1-sol ', 'claude-opus-5', 'codex-auto-review'])
    expect(catalog?.models.map((model) => model.slug)).toEqual(['gpt-6.1-sol', 'codex-auto-review', 'gpt-5.5'])
    expect(catalog?.models[0]).toBe(official.models[1])
  })

  describe('models the bundled catalog does not know yet', () => {
    const catalog = {
      models: [
        entry('gpt-6.2-sol', { priority: 1, minimal_client_version: '0.166.0', availability_nux: { message: 'Try GPT-6.2 Sol' }, upgrade: { model: 'gpt-6.2-sol' } }),
        entry('gpt-6.1-terra', { priority: 3 }),
        entry('gpt-daybreak-blue-latest', { visibility: 'hide' }),
        entry('codex-auto-review', { visibility: 'hide' }),
      ],
    }

    it('borrows the newest sibling entry, renamed, and lists it right before that sibling', () => {
      const built = buildCodexRelayModelCatalog(catalog, ['gpt-6.2-sol', 'gpt-6.3-sol', 'gpt-6.2-terra'])
      expect(built?.models.map((model) => model.slug)).toEqual(['gpt-6.3-sol', 'gpt-6.2-sol', 'gpt-6.2-terra'])
      expect(built?.borrowed).toEqual([{ slug: 'gpt-6.3-sol', from: 'gpt-6.2-sol' }, { slug: 'gpt-6.2-terra', from: 'gpt-6.1-terra' }])
      const borrowed = built!.models[0]
      expect(borrowed).toEqual({
        ...catalog.models[0],
        slug: 'gpt-6.3-sol',
        display_name: 'GPT-6.3-Sol',
        availability_nux: null,
        upgrade: null,
      })
      expect(codexModelCatalogEntryProblem(borrowed)).toBeNull()
      // 官方那一项原样不动。
      expect(built!.models[1]).toBe(catalog.models[0])
    })

    it('writes a catalog even when the account only offers the new model, not the sibling it borrows from', () => {
      const built = buildCodexRelayModelCatalog(catalog, ['gpt-6.3-sol', 'claude-opus-5'])
      expect(built?.models.map((model) => model.slug)).toEqual(['gpt-6.3-sol'])
      expect(codexModelCatalogListsModel(built!, 'gpt-6.3-sol')).toBe(true)
      // 借来的那项照抄最低客户端版本，命令行够不上时照样只少写它。
      expect(fitCodexModelCatalogToCli(built!, { installed: true, version: '0.160.0' })).toBeNull()
    })

    it('borrows nothing for older models, dated snapshots, media models, unknown families or odd names', () => {
      for (const model of ['gpt-4.1', 'gpt-6.2-sol-2026-11-17', 'gpt-image-3', 'gpt-6.3-sol-fast', 'gpt-7-nova', 'gpt-6.3 sol', 'gpt-daybreak-blue-v2', 'claude-opus-6']) {
        expect(buildCodexRelayModelCatalog(catalog, ['gpt-6.2-sol', model])?.borrowed).toEqual([])
      }
      expect(buildCodexRelayModelCatalog(catalog, ['codex-auto-review', 'codex-auto-review-2'])).toBeNull()
    })

    it('borrows at most six at a time, so a long list of made-up names cannot swell the file', () => {
      const flood = Array.from({ length: 20 }, (_, index) => `gpt-${7 + index}-sol`)
      const built = buildCodexRelayModelCatalog(catalog, flood)
      expect(built?.borrowed).toHaveLength(6)
      expect(built?.models).toHaveLength(6)
    })

    it('spells display names the way the official catalog does', () => {
      expect(codexModelDisplayName('gpt-6.3-sol')).toBe('GPT-6.3-Sol')
      expect(codexModelDisplayName('gpt-7-astra')).toBe('GPT-7-Astra')
      expect(codexModelDisplayName('deepseek-v4-flash')).toBe('DeepSeek-V4-Flash')
      expect(borrowCodexModelEntry(entry('gpt-6.2-sol'), 'gpt-6.3-sol')).toMatchObject({ slug: 'gpt-6.3-sol', display_name: 'GPT-6.3-Sol' })
    })

    it('borrows from the real bundled catalog: GPT-6.2 Sol for a GPT-6.3 Sol, GPT-6.1 Terra for a GPT-6.2 Terra', () => {
      const bundled = readBundledCodexModelCatalog(bundledPath)
      const built = buildCodexRelayModelCatalog(bundled, ['gpt-6.3-sol', 'gpt-6.2-terra', 'gpt-6.2-sol'])
      expect(built?.borrowed).toEqual([{ slug: 'gpt-6.3-sol', from: 'gpt-6.2-sol' }, { slug: 'gpt-6.2-terra', from: 'gpt-6.1-terra' }])
      expect(built?.models.map((model) => model.slug)).toEqual(['gpt-6.3-sol', 'gpt-6.2-sol', 'gpt-6.2-terra'])
      expect(parseCodexModelCatalog(codexModelCatalogContent(built!)).rejected).toEqual([])
    })
  })

  it('writes no catalog when nothing the account offers would show in the menu', () => {
    expect(buildCodexRelayModelCatalog(official, ['claude-opus-5'])).toBeNull()
    expect(buildCodexRelayModelCatalog(official, [])).toBeNull()
    expect(buildCodexRelayModelCatalog(official, ['codex-auto-review'])).toBeNull()
  })

  it('needs the newest minimal client version among the written models, and never less than 0.147.0', () => {
    expect(codexModelCatalogRequiredCliVersion({ models: [entry('a', { minimal_client_version: '0.124.0' })] })).toBe('0.147.0')
    expect(codexModelCatalogRequiredCliVersion({
      models: [entry('a', { minimal_client_version: '0.153.0' }), entry('b', { minimal_client_version: '0.155.0' }), entry('c')],
    })).toBe('0.155.0')
  })

  it('leaves out only the models the installed Codex CLI is too old for', () => {
    const catalog = {
      models: [
        entry('gpt-6.2-sol', { minimal_client_version: '0.166.0' }),
        entry('gpt-6.1-sol', { minimal_client_version: '0.153.0' }),
        entry('codex-auto-review', { visibility: 'hide', minimal_client_version: '0.98.0' }),
        entry('gpt-no-version'),
      ],
    }
    const slugs = (cli: { installed: boolean; version: string | null } | null) => fitCodexModelCatalogToCli(catalog, cli)?.models.map((model) => model.slug)
    expect(slugs({ installed: true, version: 'codex-cli 0.160.0' })).toEqual(['gpt-6.1-sol', 'codex-auto-review', 'gpt-no-version'])
    expect(slugs({ installed: true, version: '0.166.0-alpha.3' })).toEqual(['gpt-6.1-sol', 'codex-auto-review', 'gpt-no-version'])
    expect(slugs({ installed: true, version: '0.166.0' })).toEqual(['gpt-6.2-sol', 'gpt-6.1-sol', 'codex-auto-review', 'gpt-no-version'])
    expect(slugs({ installed: true, version: '0.169.0' })).toEqual(['gpt-6.2-sol', 'gpt-6.1-sol', 'codex-auto-review', 'gpt-no-version'])
    // 筛完的名单整份够得上，后面那道版本关照常放行。
    expect(codexCliAcceptsModelCatalog({ installed: true, version: '0.160.0' }, fitCodexModelCatalogToCli(catalog, { installed: true, version: '0.160.0' })!)).toBe('accepted')
  })

  it('falls back to an older sibling the installed CLI can read instead of dropping a new GPT model', () => {
    const official = {
      models: [
        entry('gpt-6.3-astra', { minimal_client_version: '0.177.0', display_name: 'GPT-6.3-Astra' }),
        entry('gpt-6.2-astra', { minimal_client_version: '0.166.0' }),
        entry('gpt-6-astra', { minimal_client_version: '0.153.0' }),
        entry('codex-auto-review', { visibility: 'hide', minimal_client_version: '0.98.0' }),
      ],
    }
    const offered = { models: [official.models[0], official.models[2]] }
    const fitted = (version: string) => fitCodexModelCatalogToCli(offered, { installed: true, version }, official)
    // 够得上就用官方那一项，原样不动。
    expect(fitted('0.177.3')?.models[0]).toBe(official.models[0])
    // 够不上 0.177.0 时借 6.2 Astra 的：账号没列 6.2 Astra 也照借，名字照旧是 6.3。
    expect(fitted('0.171.0')?.models).toEqual([
      { ...official.models[1], slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', availability_nux: null, upgrade: null },
      official.models[2],
    ])
    // 6.2 Astra 也够不上时退到再旧一档；同系列一个都读不懂就只能不写。
    expect(fitted('0.160.0')?.models[0]).toMatchObject({ slug: 'gpt-6.3-astra', minimal_client_version: '0.153.0' })
    expect(fitCodexModelCatalogToCli({ models: [official.models[0]] }, { installed: true, version: '0.150.0' }, official)).toBeNull()
    // 不给官方名单（DeepSeek 那份）时照旧只少写它。
    expect(fitCodexModelCatalogToCli(offered, { installed: true, version: '0.171.0' })?.models).toEqual([official.models[2]])
  })

  it('never borrows for non-GPT or non-chat models the CLI is too old for', () => {
    const official = { models: [entry('deepseek-flash', { minimal_client_version: '0.100.0' }), entry('gpt-6-astra', { minimal_client_version: '0.153.0' })] }
    const offered = {
      models: [
        entry('deepseek-flash-2', { minimal_client_version: '0.177.0' }),
        entry('gpt-image-3', { minimal_client_version: '0.177.0' }),
        official.models[1],
      ],
    }
    expect(fitCodexModelCatalogToCli(offered, { installed: true, version: '0.171.0' }, official)?.models).toEqual([official.models[1]])
  })

  it('gives a CLI older than 0.177.0 the official GPT-6.3 Astra entry with the persistent level, which the desktop app reads too', () => {
    // 名单命令行和桌面端共用一份；桌面端自带的 Codex 比命令行新，借 6.2 Astra 的资料会让桌面端也没有「持续」
    // （2026-12-17 无影云电脑，命令行 0.171.0）。0.155.0 起读得懂、用得了，照写官方那一项。
    const bundled = readBundledCodexModelCatalog(bundledPath)
    const offered = buildCodexRelayModelCatalog(bundled, ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.5'])!
    expect(offered.borrowed).toEqual([])
    const levels = (entry: Record<string, unknown>) => (entry.supported_reasoning_levels as Array<{ effort: string }>).map((level) => level.effort)
    for (const version of ['0.171.0', 'codex-cli 0.156.1', '0.176.0-alpha.10.1', 'codex-cli 0.177.3']) {
      const fitted = fitCodexModelCatalogToCli(offered, { installed: true, version }, bundled)!
      expect(fitted.models.map((model) => model.slug)).toEqual(['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.5'])
      expect(fitted.models[0]).toBe(offered.models[0])
      expect(levels(fitted.models[0])).toContain('persistent')
      expect(codexCliAcceptsModelCatalog({ installed: true, version }, fitted)).toBe('accepted')
      expect(parseCodexModelCatalog(codexModelCatalogContent(fitted)).rejected).toEqual([])
    }
    // 同系列里有更新的 6.3 Astra 照写，够不上的 6.2 Astra 照旧借比它旧的 6 Astra，不整项丢掉。
    const withSibling = buildCodexRelayModelCatalog(bundled, ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'])!
    const mid = fitCodexModelCatalogToCli(withSibling, { installed: true, version: '0.160.0' }, bundled)!
    expect(mid.models.map((model) => model.slug)).toEqual(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'])
    expect(mid.models[0]).toBe(withSibling.models[0])
    expect(mid.models[1]).toMatchObject({ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', minimal_client_version: '0.153.0' })
    // 比 0.155.0 还旧的不认得「持续」这个取值，照旧借同系列读得懂的那一项。
    const older = fitCodexModelCatalogToCli(offered, { installed: true, version: '0.154.2' }, bundled)!
    expect(older.models[0]).toMatchObject({ slug: 'gpt-6.3-astra', minimal_client_version: '0.153.0' })
    expect(levels(older.models[0])).not.toContain('persistent')
    expect(codexCliAcceptsModelCatalog({ installed: true, version: '0.154.2' }, older)).toBe('accepted')
  })

  it('asks no more than 0.155.0 of a model that offers the persistent level, and the official version of every other model', () => {
    const persistentLevels = [{ effort: 'high', description: 'h' }, { effort: 'persistent', description: 'p' }]
    const astra = entry('gpt-6.3-astra', { minimal_client_version: '0.177.0', supported_reasoning_levels: persistentLevels })
    const sol = entry('gpt-6.2-sol', { minimal_client_version: '0.166.0' })
    const early = entry('gpt-6-astra', { minimal_client_version: '0.153.0', supported_reasoning_levels: persistentLevels })
    expect(codexModelCatalogRequiredCliVersion({ models: [astra] })).toBe('0.155.0')
    expect(codexModelCatalogRequiredCliVersion({ models: [astra, sol] })).toBe('0.166.0')
    // 官方标得比 0.155.0 低的照官方的来，不往上抬。
    expect(codexModelCatalogRequiredCliVersion({ models: [early] })).toBe('0.153.0')
    const slugs = (version: string) => fitCodexModelCatalogToCli({ models: [astra, sol] }, { installed: true, version })?.models.map((model) => model.slug)
    expect(slugs('0.177.0')).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(slugs('0.166.0')).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(slugs('0.160.0')).toEqual(['gpt-6.3-astra'])
    expect(slugs('0.155.0')).toEqual(['gpt-6.3-astra'])
    expect(slugs('0.155.0-alpha.16.3')).toBeUndefined()
    expect(codexCliAcceptsModelCatalog({ installed: true, version: '0.160.0' }, { models: [astra] })).toBe('accepted')
    expect(codexCliAcceptsModelCatalog({ installed: true, version: '0.154.2' }, { models: [astra] })).toBe('too-old')
  })

  it('keeps the catalog as it is when there is no Codex CLI or its version cannot be read', () => {
    const catalog = { models: [entry('gpt-6.2-sol', { minimal_client_version: '0.166.0' })] }
    expect(fitCodexModelCatalogToCli(catalog, { installed: false, version: null })).toBe(catalog)
    expect(fitCodexModelCatalogToCli(catalog, { installed: true, version: null })).toBe(catalog)
    expect(fitCodexModelCatalogToCli(catalog, { installed: true, version: 'codex-cli' })).toBe(catalog)
    expect(fitCodexModelCatalogToCli(catalog, null)).toBe(catalog)
  })

  it('writes no catalog when the installed Codex CLI is too old for every model the menu would show', () => {
    const catalog = {
      models: [entry('gpt-6.2-sol', { minimal_client_version: '0.166.0' }), entry('codex-auto-review', { visibility: 'hide', minimal_client_version: '0.98.0' })],
    }
    expect(fitCodexModelCatalogToCli(catalog, { installed: true, version: '0.165.2' })).toBeNull()
  })

  it.each([
    [{ installed: false, version: null }, 'accepted'],
    [{ installed: true, version: '0.156.1' }, 'accepted'],
    [{ installed: true, version: 'codex-cli 0.160.0' }, 'accepted'],
    [{ installed: true, version: 'codex-cli 0.154.2' }, 'too-old'],
    [{ installed: true, version: '0.146.1' }, 'too-old'],
    [{ installed: true, version: null }, 'unknown'],
    [{ installed: true, version: 'codex-cli' }, 'unknown'],
  ] as const)('judges Codex CLI %j as %s for a catalog that needs 0.155.0', (cli, verdict) => {
    const catalog = { models: [entry('gpt-6-sol', { minimal_client_version: '0.155.0' })] }
    expect(codexCliAcceptsModelCatalog(cli, catalog)).toBe(verdict)
  })

  it.each([
    [{ installed: false, version: null }, 'accepted'],
    [{ installed: true, version: '26.930.2377.0' }, 'accepted'],
    [{ installed: true, version: '26.930.11008' }, 'accepted'],
    [{ installed: true, version: '26.917.8451.0' }, 'accepted'],
    [{ installed: true, version: '27.105.100.0' }, 'accepted'],
    [{ installed: true, version: '26.909.1234.0' }, 'too-old'],
    [{ installed: true, version: '26.727.51351' }, 'too-old'],
    [{ installed: true, version: '25.1201.3.0' }, 'too-old'],
    [{ installed: true, version: null }, 'unknown'],
    [{ installed: true, version: 'beta' }, 'unknown'],
    [{ installed: null, version: null }, 'unknown'],
  ] as const)('judges Codex desktop app %j as %s by its release', (desktop, verdict) => {
    expect(codexDesktopAcceptsModelCatalog(desktop)).toBe(verdict)
  })

  it('refuses the catalog when any reader is too old, and holds still when any reader is unknown', () => {
    expect(combineCodexModelCatalogVerdicts(['accepted', 'accepted'])).toBe('accepted')
    expect(combineCodexModelCatalogVerdicts(['accepted', 'unknown'])).toBe('unknown')
    expect(combineCodexModelCatalogVerdicts(['unknown', 'too-old'])).toBe('too-old')
    expect(combineCodexModelCatalogVerdicts([])).toBe('accepted')
  })

  it('tells whether the configured default model keeps its official entry', () => {
    const catalog = buildCodexRelayModelCatalog(official, ['gpt-5.5', 'gpt-6.1-sol', 'claude-opus-5'])!
    expect(codexModelCatalogListsModel(catalog, ' gpt-6.1-sol ')).toBe(true)
    expect(codexModelCatalogListsModel(catalog, 'claude-opus-5')).toBe(false)
    expect(codexModelCatalogListsModel(catalog, 'gpt-6-astra')).toBe(false)
  })

  it('writes the same bytes for the same catalog, ending in a newline Codex can parse back', () => {
    const catalog = { models: [official.models[1]] }
    const content = codexModelCatalogContent(catalog)
    expect(content).toBe(codexModelCatalogContent({ models: [{ ...official.models[1] }] }))
    expect(content.endsWith('}\n')).toBe(true)
    expect(parseCodexModelCatalog(content).models).toEqual(catalog.models)
  })
})

describe('Codex model catalog setting', () => {
  it('points config.toml at its own file and takes back only that line', () => {
    const parsed: Record<string, unknown> = { model: 'gpt-6.1-sol' }
    expect(applyCodexRelayModelCatalog(parsed, true)).toBe(true)
    expect(parsed.model_catalog_json).toBe(codexModelCatalogFileName)
    expect(isManagedCodexModelCatalogSetting(parsed.model_catalog_json)).toBe(true)
    expect(applyCodexRelayModelCatalog(parsed, false)).toBe(false)
    expect(parsed).toEqual({ model: 'gpt-6.1-sol' })

    parsed.model_catalog_json = codexModelCatalogFileName
    removeCodexRelayModelCatalog(parsed)
    expect('model_catalog_json' in parsed).toBe(false)
  })

  it('never touches a catalog the user pointed Codex at', () => {
    const parsed: Record<string, unknown> = { model_catalog_json: '/Users/me/my-models.json' }
    expect(applyCodexRelayModelCatalog(parsed, true)).toBe(false)
    expect(applyCodexRelayModelCatalog(parsed, false)).toBe(false)
    removeCodexRelayModelCatalog(parsed)
    expect(parsed.model_catalog_json).toBe('/Users/me/my-models.json')
    expect(codexRelayModelCatalogOutdated(parsed, '{"models":[]}\n', null)).toBe(false)
    expect(codexRelayModelCatalogOutdated(parsed, null, null)).toBe(false)
  })

  it.each([
    ['nothing written yet', undefined, 'new', null, true],
    ['the same file already in place', codexModelCatalogFileName, 'new', 'new', false],
    ['the file went missing', codexModelCatalogFileName, 'new', null, true],
    ['the account now offers other models', codexModelCatalogFileName, 'new', 'old', true],
    ['our line left over after the account lost every model', codexModelCatalogFileName, null, 'old', true],
    ['no line and none wanted', undefined, null, null, false],
  ] as const)('calls the catalog outdated correctly when %s', (_label, setting, expected, file, outdated) => {
    const parsed: Record<string, unknown> = setting === undefined ? {} : { model_catalog_json: setting }
    expect(codexRelayModelCatalogOutdated(parsed, expected, file)).toBe(outdated)
  })
})
