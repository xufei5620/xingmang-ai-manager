import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { detectionFailureMessage, dollars, errorMessage, failureWithDetail, operationFailureFrom, overflowedPage, rawErrorMessage, snapshotErrorMessage, speaksChinese, userFacingErrorMessage } from './business-common'

describe('rawErrorMessage', () => {
  it('strips the Electron IPC prefix that would otherwise expose channel names', () => {
    expect(rawErrorMessage(new Error("Error invoking remote method 'config:save': 保存失败")))
      .toBe('保存失败')
  })

  it('strips the error class name Electron re-serializes after the channel name', () => {
    expect(rawErrorMessage(new Error("Error invoking remote method 'config:save': Error: 保存失败")))
      .toBe('保存失败')
    expect(rawErrorMessage(new Error("Error invoking remote method 'account:balance': RealmAccountError: 读取失败")))
      .toBe('读取失败')
  })

  it('strips a class name that does not end in Error', () => {
    // 主进程的 CodexDesktopInstallFailure 以前带着这串英文进了 Windows 的错误框。
    const reason = 'Codex 桌面端未能安装：微软商店安装失败，国内下载线路暂时无法连接。'
    expect(rawErrorMessage(new Error(`Error invoking remote method 'desktop:install-codex': CodexDesktopInstallFailure: ${reason}`)))
      .toBe(reason)
    expect(rawErrorMessage(new Error("Error invoking remote method 'a:one': Error: Error invoking remote method 'b:two': StreamFailure: 真正的原因")))
      .toBe('真正的原因')
  })

  it('strips only the bare class name Electron adds, keeping the error codes the classifier reads', () => {
    // 错误分类靠 EPERM、ERR_TLS 这些原词认出是哪一类，剥多了就认不出来。
    expect(rawErrorMessage(new Error("Error invoking remote method 'cli:install': Error: EPERM: operation not permitted")))
      .toBe('EPERM: operation not permitted')
    expect(rawErrorMessage(new Error("Error invoking remote method 'account:login': Error [ERR_TLS_CERT_ALTNAME_INVALID]: Hostname/IP does not match certificate's altnames")))
      .toBe("Error [ERR_TLS_CERT_ALTNAME_INVALID]: Hostname/IP does not match certificate's altnames")
  })

  it('does not take a drive letter for a class name, so the path is still redacted', () => {
    // 没带类名的拒绝直接以路径开头时，「C:」不能当类名剥掉：剩下的 \Users\张三\…
    // 躲得过盘符那条脱敏，账号名就上屏了（I13）。
    const leak = new Error("Error invoking remote method 'config:save': C:\\Users\\张三\\.codex\\config.toml 写不进去")
    expect(rawErrorMessage(leak)).toBe('C:\\Users\\张三\\.codex\\config.toml 写不进去')
    expect(userFacingErrorMessage(leak)).toBe('本机路径 写不进去')
  })

  it('keeps a business message that happens to start with an error class name', () => {
    // The class tag is only an Electron artifact when it follows the channel
    // name. Stripping it unconditionally would cut into ordinary copy.
    expect(rawErrorMessage(new Error('Error: 这句是业务文案'))).toBe('Error: 这句是业务文案')
  })

  it('strips every layer when the prefix is nested', () => {
    const nested = new Error(
      "Error invoking remote method 'a:one': "
      + "Error invoking remote method 'b:two': "
      + "Error invoking remote method 'c:three': 真正的原因",
    )

    expect(rawErrorMessage(nested)).toBe('真正的原因')
  })

  it('reads a message off a plain object that is not an Error', () => {
    // Structured clone across IPC can deliver an error-shaped plain object.
    expect(rawErrorMessage({ message: '来自结构化克隆的错误' })).toBe('来自结构化克隆的错误')
    expect(rawErrorMessage({ message: "Error invoking remote method 'x:y': 内部原因" }))
      .toBe('内部原因')
  })

  it('returns an empty string for null and undefined so the caller keeps its own fallback', () => {
    // Deliberately different from the legacy helper, which answers 未知错误 here:
    // a Chinese string would be mistaken for a reason the server actually gave.
    expect(rawErrorMessage(null)).toBe('')
    expect(rawErrorMessage(undefined)).toBe('')
  })

  it('stringifies values that carry no message', () => {
    expect(rawErrorMessage('直接抛出的字符串')).toBe('直接抛出的字符串')
    expect(rawErrorMessage(404)).toBe('404')
  })

  it('does not mistake a quoted method name mid-sentence for the prefix', () => {
    expect(rawErrorMessage(new Error("调用 'config:save' 时出错"))).toBe("调用 'config:save' 时出错")
  })

  it('is not affected by regex lastIndex state across calls', () => {
    // The prefix pattern deliberately has no /g flag. If that ever changes,
    // .test() would advance lastIndex and every other call would miss.
    const prefixed = "Error invoking remote method 'config:save': 保存失败"
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(rawErrorMessage(new Error(prefixed))).toBe('保存失败')
    }
  })
})

describe('userFacingErrorMessage', () => {
  it('protects snapshots and the original error before a support copy is built', () => {
    const error = 'EPERM token=fixtureValue sample-person@example.invalid'
    for (const text of [snapshotErrorMessage(error), operationFailureFrom(error).detail]) {
      expect(/fixtureValue|sample-person/.test(text ?? '')).toBe(false)
      expect(text).toContain('EPERM')
    }
  })

  it('hides addresses straddling either display cap with random inputs', () => {
    fc.assert(fc.property(fc.integer({ min: 7, max: 14 }), fc.nat(), (room, id) => {
      const field = (limit: number) => 'x'.repeat(limit - room - 1) + ' sample' + id + '@example.invalid'
      const shown = userFacingErrorMessage(field(1000))
      const detail = operationFailureFrom(field(160)).detail!
      expect(shown.length).toBeLessThanOrEqual(1000)
      expect(detail.length).toBeLessThanOrEqual(160)
      for (const text of [shown, detail]) {
        expect(text).toMatch(/^x+/)
        expect(text.includes('sample')).toBe(false)
      }
    }))
  })

  it('redacts the Windows config path the main process names, account name included', () => {
    // electron/config-files.ts and electron/backups.ts put the failing path in
    // the message. On Windows that path carries the account name (I13).
    const leak = new Error(
      "Error invoking remote method 'config:save': Error: "
      + '配置事务源不是单链接普通文件，已拒绝写入：C:\\Users\\张三\\.codex\\config.toml',
    )

    expect(userFacingErrorMessage(leak)).toBe('配置事务源不是单链接普通文件，已拒绝写入：本机路径')
    expect(userFacingErrorMessage(leak)).not.toContain('张三')
  })

  it('redacts macOS and Linux home paths', () => {
    expect(userFacingErrorMessage(new Error('备份失败：/Users/zhangsan/.codex/config.toml')))
      .toBe('备份失败：本机路径')
    expect(userFacingErrorMessage(new Error('备份失败：/home/zhangsan/.codex/config.toml')))
      .toBe('备份失败：本机路径')
  })

  it('redacts a UNC path', () => {
    expect(userFacingErrorMessage(new Error('拒绝写入：\\\\fileserver\\share\\config.toml')))
      .toBe('拒绝写入：本机路径')
  })

  it('redacts the whole path when the account name has spaces in it', () => {
    // 以前到第一个空格就停，账户名的后半截跟着上屏，也进了「复制给客服」。
    const leak = new Error(
      "Error invoking remote method 'config:switch-account-source': Error: "
      + "Claude Code 改用当前账号未完成：EPERM: operation not permitted, open 'C:\\Users\\Zhang San\\.claude\\settings.json'。已恢复到切换前的配置。",
    )
    expect(userFacingErrorMessage(leak)).toBe("Claude Code 改用当前账号未完成：EPERM: operation not permitted, open '本机路径。已恢复到切换前的配置。")
    expect(userFacingErrorMessage(new Error('C:\\Users\\Mary Ann Smith\\.codex\\config.toml 写不进去'))).toBe('本机路径 写不进去')
    expect(userFacingErrorMessage(new Error('拒绝写入：C:\\Users\\张 三\\.claude\\settings.json，请重试'))).toBe('拒绝写入：本机路径，请重试')
    expect(userFacingErrorMessage(new Error('\\\\?\\C:\\Users\\Zhang San\\x.json 打不开'))).toBe('本机路径 打不开')
  })

  it('redacts folder names with spaces on macOS, Linux and network shares', () => {
    expect(userFacingErrorMessage(new Error("EACCES: permission denied, open '/Users/zhangsan/Library/Application Support/xingmang-ai-manager/backups/a.json'")))
      .toBe("EACCES: permission denied, open '本机路径")
    expect(userFacingErrorMessage(new Error("EACCES: permission denied, mkdir '/home/zhangsan/Pictures/星芒 AI 作品/user-7'")))
      .toBe("EACCES: permission denied, mkdir '本机路径")
    expect(userFacingErrorMessage(new Error('拒绝写入：\\\\fileserver\\Shared Docs\\张三\\config.toml')))
      .toBe('拒绝写入：本机路径')
  })

  it('keeps the words after a path with spaces in it', () => {
    // 过了最后一个分隔符，空格照旧算路径结束：后面的错误码、中文原因、下一个路径都还在。
    expect(userFacingErrorMessage(new Error('spawn C:\\Program Files\\nodejs\\node.exe ENOENT'))).toBe('spawn 本机路径 ENOENT')
    expect(userFacingErrorMessage(new Error('读取 /Users/yoyo/Library/Application Support/config.json 失败'))).toBe('读取 本机路径 失败')
    expect(userFacingErrorMessage(new Error('C:\\Users\\Zhang San\\a.json 与 C:\\Users\\Zhang San\\b.json 都写不进去')))
      .toBe('本机路径 与 本机路径 都写不进去')
    expect(userFacingErrorMessage(new Error("EPERM: operation not permitted, rename 'C:\\Users\\Zhang San\\a.tmp' -> 'C:\\Users\\Zhang San\\a.json'")))
      .toBe("EPERM: operation not permitted, rename '本机路径 -> '本机路径")
    expect(userFacingErrorMessage(new Error('磁盘 C:\\ 已满'))).toBe('磁盘 C:\\ 已满')
  })

  it('keeps the sentence that follows the path intact', () => {
    expect(userFacingErrorMessage(new Error('配置路径越过 Provider 根目录，已拒绝写入：C:\\Users\\张三\\x.toml，请重新选择目录')))
      .toBe('配置路径越过 Provider 根目录，已拒绝写入：本机路径，请重新选择目录')
  })

  it('collapses control characters so a stack fragment cannot reshape the dialog', () => {
    expect(userFacingErrorMessage(new Error('保存失败\n\tat handler (main.js:1)')))
      .toBe('保存失败 at handler (main.js:1)')
  })

  it('caps the length so one runaway message cannot fill the surface', () => {
    expect(userFacingErrorMessage(new Error('长'.repeat(2000)))).toHaveLength(1000)
  })

  it('answers an empty string for an empty cause', () => {
    expect(userFacingErrorMessage(null)).toBe('')
    expect(userFacingErrorMessage(new Error(''))).toBe('')
  })
})

describe('errorMessage', () => {
  it('never puts a config path on screen', () => {
    const leak = new Error(
      "Error invoking remote method 'config:save': Error: "
      + '保存 Codex 配置失败：C:\\Users\\张三\\.codex\\config.toml',
    )

    expect(errorMessage(leak)).toBe('保存 Codex 配置失败：本机路径')
  })

  it('keeps the precise new-api wording ahead of the heuristics', () => {
    // The table added for R-S4 must still win, including when the message
    // arrives wrapped by IPC.
    expect(errorMessage(new Error("Error invoking remote method 'account:change-password': Error: original password is incorrect")))
      .toBe('原密码错误，请重新输入')
    expect(errorMessage(new Error('user has been banned'))).toBe('该账号已被封禁，请联系客服')
  })

  it('matches the table on a plain object and on a bare string too', () => {
    // The previous implementation required an Error instance, so a structured
    // clone across IPC fell straight through to the generic fallback.
    expect(errorMessage({ message: 'registration has been disabled' }))
      .toBe('当前暂未开放注册，请联系客服')
    expect(errorMessage('database error')).toBe('服务暂时不可用，请稍后重试')
  })

  it('still maps an expired session and a network timeout', () => {
    expect(errorMessage(new Error('Request failed with status 401'))).toContain('登录')
    expect(errorMessage(new Error('fetch failed: ENOTFOUND'))).toContain('网络')
  })

  it('uses the caller fallback when nothing recognizes the cause', () => {
    expect(errorMessage(new Error('EPIPE'), '更新检查没有完成')).toBe('更新检查没有完成')
    expect(errorMessage(null, '更新检查没有完成')).toBe('更新检查没有完成')
    expect(errorMessage(new Error(''), '更新检查没有完成')).toBe('更新检查没有完成')
  })

  it('keeps its own generic fallback when the caller passes none', () => {
    expect(errorMessage(new Error('EPIPE'))).toBe('操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。')
  })

  it('does not take an English failure for Chinese because of a redacted path', () => {
    // 脱敏后的占位词「本机路径」本身是汉字。以前这几句都以半个引号的英文原样上屏（第三十批 A）。
    const ipc = (reason: string) => new Error(`Error invoking remote method 'config:save': Error: ${reason}`)
    const failures = [
      "EPERM: operation not permitted, open 'C:\\Users\\yoyo\\.codex\\config.toml'",
      "EPERM: operation not permitted, rename 'C:\\Users\\yoyo\\.codex\\config.toml.tmp' -> 'C:\\Users\\yoyo\\.codex\\config.toml'",
      "EACCES: permission denied, open '/Users/yoyo/.claude/settings.json'",
      "EBUSY: resource busy or locked, rename 'D:\\Users\\yoyo\\.claude\\settings.json'",
      "ENOENT: no such file or directory, open 'C:\\Users\\张三\\.codex\\auth.json'",
      "EISDIR: illegal operation on a directory, read 'C:\\Users\\张 三\\.grok\\config.toml'",
      "EPERM: operation not permitted, open \"/home/yoyo/.codex/config.toml\"",
    ]
    for (const reason of failures) {
      expect(errorMessage(ipc(reason), '保存配置没有成功')).toBe('保存配置没有成功')
      expect(errorMessage(ipc(reason))).toBe('操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。')
    }
  })

  it('still shows a Chinese reason whose group name carries a slash', () => {
    // 分组名「GPT-中转/订阅」带斜杠，不能因此把整句当成路径换成兜底句（第三十批 A）。
    expect(errorMessage(new Error('当前账号不可使用分组「GPT-中转/订阅」'), '保存配置没有成功')).toBe('当前账号不可使用分组「GPT-中转/订阅」')
  })

  it('treats an English failure with or without a path the same way', () => {
    expect(errorMessage(new Error("ENOSPC: no space left on device, write 'C:\\Users\\yoyo\\.codex\\config.toml'"), '保存配置没有成功'))
      .toBe(errorMessage(new Error('ENOSPC: no space left on device, write'), '保存配置没有成功'))
  })

  it('masks keys in a Chinese reason it shows as is', () => {
    // 主进程把第三方原话拼在中文后面时（读不懂的配置里挨着出错那行的令牌），屏幕上也要打码（第三十批 B）。
    const shown = errorMessage(new Error('Codex 配置读不懂：api_key = "sk-abcdefghijklmnopqrstuvwxyz0123" 附近，令牌 ghp_abcdefghijklmnopqrstuvwxyz0123456789'))
    expect(shown).toContain('Codex 配置读不懂')
    expect(shown).not.toMatch(/sk-abcdef|ghp_abcdef/)
    expect(shown).toContain('[REDACTED]')
  })
})

describe('speaksChinese', () => {
  it('reads the sentence itself, not the path placeholder, quoted parts or a Chinese user name', () => {
    expect(speaksChinese("EPERM: operation not permitted, open '本机路径")).toBe(false)
    expect(speaksChinese("ENOENT: no such file or directory, open '本机路径 三\\.codex\\config.toml'")).toBe(false)
    expect(speaksChinese('Error: user "张三" not found')).toBe(false)
    expect(speaksChinese('spawn 本机路径 三\\AppData\\Roaming\\npm\\codex.cmd ENOENT')).toBe(false)
    expect(speaksChinese('保存 Codex 配置失败：本机路径')).toBe(true)
    expect(speaksChinese('配置文件 本机路径 不是单链接普通文件')).toBe(true)
    expect(speaksChinese('Codex config.toml 无法解析，未执行修改（第 4 行附近）')).toBe(true)
    expect(speaksChinese('当前账号不可使用分组「GPT-中转/订阅」')).toBe(true)
  })
})

describe('snapshotErrorMessage', () => {
  it('redacts the local path a probe failure carries into the snapshot', () => {
    // describeProbeFailure hands Error.message through untouched, so a failed
    // stat lands on screen with the Windows account name in it.
    expect(snapshotErrorMessage("ENOENT: no such file or directory, open 'C:\\Users\\yoyo\\AppData\\Roaming\\claude.json'"))
      .toBe("ENOENT: no such file or directory, open '本机路径")
    expect(snapshotErrorMessage('读取 /Users/yoyo/.codex/config.toml 失败')).toBe('读取 本机路径 失败')
  })

  it('keeps a Chinese reason that names no path', () => {
    expect(snapshotErrorMessage('Claude Desktop 本地配置无法确认，请重新检测。'))
      .toBe('Claude Desktop 本地配置无法确认，请重新检测。')
  })

  it('reports nothing rather than an empty string so callers keep their own fallback', () => {
    expect(snapshotErrorMessage(null)).toBeNull()
    expect(snapshotErrorMessage(undefined)).toBeNull()
    expect(snapshotErrorMessage('   ')).toBeNull()
  })
})

describe('detectionFailureMessage', () => {
  const permission = '无权读取该工具的文件，通常是被安全软件拦截。请点击「重新检测」；如仍失败，请在「反馈与客服」页导出报告并发送给客服。'
  const busy = '该工具的文件正被其他程序占用。请关闭正在使用它的窗口后点击「重新检测」。'
  const missing = '检测时未找到所需文件，可能已被安全软件拦截或删除。请点击「重新检测」；如仍失败，请在「反馈与客服」页导出报告并发送给客服。'
  const other = '检测该工具时出错，原因已记录到日志。请点击「重新检测」；如仍失败，请在「反馈与客服」页导出报告并发送给客服。'

  it('says in plain words that a permission error is most likely security software', () => {
    expect(detectionFailureMessage("EPERM: operation not permitted, scandir 'C:\\Users\\yoyo\\AppData\\Roaming\\npm'")).toBe(permission)
    expect(detectionFailureMessage("EACCES: permission denied, open '/Users/yoyo/Library/Application Support/WorkBuddy/config.json'")).toBe(permission)
    expect(detectionFailureMessage('spawn EPERM')).toBe(permission)
    expect(detectionFailureMessage("Access to the path 'C:\\Program Files\\WindowsApps' is denied.")).toBe(permission)
  })

  it('asks to close whatever holds a busy file', () => {
    expect(detectionFailureMessage("EBUSY: resource busy or locked, open 'C:\\Users\\yoyo\\.codex\\config.toml'")).toBe(busy)
    expect(detectionFailureMessage('The process cannot access the file because it is being used by another process.')).toBe(busy)
  })

  it('says a file went missing for ENOENT', () => {
    expect(detectionFailureMessage("ENOENT: no such file or directory, stat 'C:\\Users\\yoyo\\AppData\\Roaming\\npm\\codex.cmd'")).toBe(missing)
    expect(detectionFailureMessage('spawn codex ENOENT')).toBe(missing)
  })

  it('points anything else in English at the log instead of putting it on screen', () => {
    expect(detectionFailureMessage('Unexpected token < in JSON at position 0')).toBe(other)
    expect(detectionFailureMessage('UNKNOWN: unknown error, lstat')).toBe(other)
  })

  it('never puts the words behind a Codex desktop probe summary on screen, even in Chinese', () => {
    // 11-18 客户截图：查包那段的中文说法原样上了屏。现在主进程交英文摘要＋原话，界面认开头。
    const maybeUpdating = '暂未识别到 Codex 桌面端，可能正在更新。请等待一两分钟后点击「重新检测」。'
    expect(detectionFailureMessage('Codex desktop package probe: unrecognized result (no package entry has a usable name, version and install folder): {"packages":{"InstallLocation":"C:\\Users\\张三\\x"}}')).toBe(maybeUpdating)
    expect(detectionFailureMessage('Codex desktop package probe: unrecognized result (empty output)')).toBe(maybeUpdating)
    expect(detectionFailureMessage('Codex desktop package probe: unrecognized result (unknown error text): 当前用户未检测到 Codex Desktop')).toBe(maybeUpdating)
    // PowerShell 自己报错、超时的不是「没认出」，照旧说检测出了错。
    expect(detectionFailureMessage('Codex desktop status probe: package step failed: 拒绝访问。')).toBe(other)
    expect(detectionFailureMessage('Codex desktop status probe: PowerShell gave no answer within 24 s and was stopped')).toBe(other)
    // 写给客户、带着下一步的那句照旧原样显示。
    expect(detectionFailureMessage('无法读取本机 Codex 桌面端的安装信息，请使用安装它时所用的 Windows 账户登录，再重新打开星芒重试。'))
      .toBe('无法读取本机 Codex 桌面端的安装信息，请使用安装它时所用的 Windows 账户登录，再重新打开星芒重试。')
  })

  it('keeps a reason that was written in Chinese, with its path redacted', () => {
    expect(detectionFailureMessage('读取 Node.js 安装位置时被拒绝')).toBe('读取 Node.js 安装位置时被拒绝')
    expect(detectionFailureMessage('读取 /Users/yoyo/.codex/config.toml 失败')).toBe('读取 本机路径 失败')
    expect(detectionFailureMessage('无法确认当前安装状态：/Applications/Codex.app')).toBe('无法确认当前安装状态：/Applications/Codex.app')
  })

  it('does not take an English error for Chinese because of the path placeholder or a Chinese user name', () => {
    // 脱敏把路径换成了「本机路径」，中文用户名也只在路径里：句子本身还是英文。
    expect(detectionFailureMessage("EPERM: operation not permitted, scandir 'C:\\Users\\张三\\AppData\\Roaming\\npm'")).toBe(permission)
    // 用户名带空格时整段路径照样换掉，句子本身还是英文。
    expect(detectionFailureMessage("EACCES: permission denied, open 'C:\\Users\\张 三\\AppData\\Roaming\\npm'")).toBe(permission)
    expect(detectionFailureMessage('spawn C:\\Users\\张 三\\AppData\\Roaming\\npm\\codex.cmd ENOENT')).toBe(missing)
  })

  it('reports nothing so callers keep their own fallback', () => {
    expect(detectionFailureMessage(null)).toBeNull()
    expect(detectionFailureMessage(undefined)).toBeNull()
    expect(detectionFailureMessage('  ')).toBeNull()
  })
})

describe('dollars', () => {
  it('keeps thousands separators and two decimals and falls back to a dash', () => {
    expect(dollars(23456.784)).toBe('$23,456.78')
    expect(dollars(0)).toBe('$0.00')
    expect(dollars(null)).toBe('—')
    expect(dollars(undefined)).toBe('—')
    expect(dollars(Number.NaN)).toBe('—')
  })

  it('puts the minus sign in front of the dollar sign for an account in debt', () => {
    expect(dollars(-0.03)).toBe('-$0.03')
    expect(dollars(-1234.5)).toBe('-$1,234.50')
    // 四舍五入后是 0 的负数不写成「-$0.00」。
    expect(dollars(-0.004)).toBe('$0.00')
    expect(dollars(-0)).toBe('$0.00')
  })
})

describe('overflowedPage', () => {
  it('steps back to the last real page once the current one has emptied out', () => {
    expect(overflowedPage(2, 20)).toBe(1)
    expect(overflowedPage(2, 21)).toBeNull()
    expect(overflowedPage(1, 0)).toBeNull()
    expect(overflowedPage(3, 0)).toBe(1)
    expect(overflowedPage(5, 41, 20)).toBe(3)
  })
})

describe('operationFailureFrom', () => {
  it('keeps the swallowed English original as detail instead of dropping it', () => {
    expect(operationFailureFrom(new Error('spawn EPERM'), '打开 Codex 桌面端'))
      .toEqual({ message: '打开 Codex 桌面端未完成', detail: 'spawn EPERM' })
  })

  it('folds an English failure that names a file into detail instead of showing it', () => {
    // 错误框以前把这句当成中文放在醒目处，不留 detail（第三十批 A）。
    const cause = new Error("Error invoking remote method 'config:rewrite-key': Error: EPERM: operation not permitted, open 'C:\\Users\\张三\\.codex\\config.toml'")
    expect(operationFailureFrom(cause, '重新写入密钥')).toEqual({
      message: '重新写入密钥未完成',
      detail: "EPERM: operation not permitted, open '本机路径",
    })
  })

  it('leaves no detail when the message already explains the cause', () => {
    expect(operationFailureFrom(new Error('配置文件写入失败：磁盘只读'), '保存')).toEqual({ message: '配置文件写入失败：磁盘只读' })
    expect(operationFailureFrom(new Error('fetch failed'), '刷新')).toEqual({ message: '网络连接失败，请检查网络后重试。' })
  })

  it('masks keys in the original before it reaches the screen', () => {
    const failure = operationFailureFrom(new Error('EBUSY: resource busy Bearer sk-abcdefghijklmnop api_key=abc123'), '重新写入密钥')
    expect(failure.detail).toBeDefined()
    expect(failure.detail).not.toMatch(/sk-abcdef|abcdefghijklmnop|abc123/)
    expect(failure.detail).toContain('EBUSY')
  })

  it('caps the original at 160 characters and falls back to 操作未完成 without an action', () => {
    const failure = operationFailureFrom(new Error('x'.repeat(400)))
    expect(failure.message).toBe('操作未完成')
    expect(failure.detail).toHaveLength(160)
    expect(operationFailureFrom(new Error(''))).toEqual({ message: '操作未完成' })
  })
})

describe('failureWithDetail', () => {
  it('keeps the generic banner sentence and hands the redacted original over for classification', () => {
    // useOperation 交给页头红条的两样东西：上屏那句照旧，原话只拿来认类别。
    const failure = failureWithDetail(new Error("EBUSY: resource busy or locked, rename 'C:\\Users\\yoyo\\.codex\\config.toml' api_key=abc123"))
    expect(failure.message).toBe('操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。')
    expect(failure.detail).toContain('EBUSY: resource busy or locked')
    expect(failure.detail).not.toMatch(/yoyo|abc123/)
  })

  it('leaves no detail when the shown sentence already explains the cause', () => {
    expect(failureWithDetail(new Error('配置文件写入失败：磁盘只读'))).toEqual({ message: '配置文件写入失败：磁盘只读' })
    expect(failureWithDetail(new Error('fetch failed'))).toEqual({ message: '网络连接失败，请检查网络后重试。' })
    expect(failureWithDetail(null)).toEqual({ message: '操作失败，请重试；如仍失败，请在「反馈与客服」页将报告发送给客服。' })
  })
})
