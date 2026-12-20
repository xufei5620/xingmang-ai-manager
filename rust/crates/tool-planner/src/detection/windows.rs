//! 候选清单只含固定的程序名和相对路径，不枚举目录，不启动任何入口。
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use super::{Detection, Evidence, InstallHint, InstallSource, RUNTIMES, Runtime, TOOLS, Tool, npm};
use crate::Platform;

mod local;
#[cfg(test)]
mod tests;

const PATH_LIMIT: usize = 32;

#[derive(Clone, Copy)]
enum Target {
    App(Tool),
    Env(Runtime),
}

use Runtime::*;
use Target::*;
use Tool::*;

type Entry = (Target, &'static str);
const COMMANDS: &[Entry] = &[
    (App(Claude), "claude.cmd"),
    (App(Claude), "claude.exe"),
    (App(Codex), "codex.cmd"),
    (App(Codex), "codex.exe"),
    (App(AntigravityCli), "agy.exe"),
    (App(Grok), "grok.exe"),
    (App(Grok), "grok.cmd"),
    (Env(Node), "node.exe"),
    (Env(Npm), "npm.cmd"),
    (Env(Npm), "npm.exe"),
    (Env(Python), "python.exe"),
    (Env(Python), "python3.exe"),
    (Env(Git), "git.exe"),
];

const NPM_SHIMS: &[Entry] = &[(App(Claude), "claude.cmd"), (App(Codex), "codex.cmd")];
const NODE: &[Entry] = &[(Env(Node), "node.exe"), (Env(Npm), "npm.cmd")];
const GIT: &[Entry] = &[(Env(Git), "git.exe")];
const WORKBUDDY: &[Entry] = &[(App(WorkBuddy), "WorkBuddy.exe")];
const WORKBUDDY_AI: &[Entry] = &[(App(WorkBuddy), "WorkBuddyAI.exe")];
const CLAUDE_APP: &[Entry] = &[(App(ClaudeDesktop), "Claude.exe")];
const CODEX_APP: &[Entry] = &[
    (App(CodexDesktop), "Codex.exe"),
    (App(CodexDesktop), "ChatGPT.exe"),
];

pub(super) fn detect() -> Detection {
    scan(std::env::consts::ARCH, |name| match name {
        "ProgramData" => local::program_data(),
        _ => std::env::var_os(name),
    })
}

fn npm_hint(
    dir: &Path,
    tool: Tool,
    source: InstallSource,
) -> Result<Option<InstallHint>, Evidence> {
    use Evidence::{NotDetected, Unconfirmed};
    let package = npm::package(tool).ok_or(Unconfirmed)?;
    let managed = source == InstallSource::ManagedNpm;
    // Do not associate an unrelated PATH command with the version of a
    // different copy from APPDATA, npm_config_prefix or the first npm.cmd.
    let parent = dir
        .file_name()
        .filter(|s| s.eq_ignore_ascii_case("bin"))
        .and_then(|_| dir.parent());
    for prefix in std::iter::once(dir).chain(parent) {
        for modules in ["node_modules", r"lib\node_modules"] {
            let package_dir = prefix.join(modules).join(package);
            let root = match local::Directory::open(&package_dir) {
                Ok(root) => root,
                Err(NotDetected) => continue,
                Err(reason) => return Err(reason),
            };
            let entry = npm::parse(tool, &root.manifest()?, managed).ok_or(Unconfirmed)?;
            root.package_entry(entry.relative)
                .map_err(|_| Unconfirmed)?;
            return Ok(Some(entry.hint));
        }
    }
    // A loose shim remains a file clue for legacy callers. Do not present
    // it as a managed package or make any executable available to callers.
    if managed { Err(Unconfirmed) } else { Ok(None) }
}

fn inspect(
    dir: &Path,
    directory: &local::Directory,
    target: Target,
    name: &'static str,
    source: Option<InstallSource>,
) -> Result<Option<InstallHint>, Evidence> {
    let _entry = directory.entry(name)?;
    let (App(tool), Some(source)) = (target, source) else {
        return Ok(None);
    };
    if matches!(tool, Claude | Codex)
        && name.ends_with(".cmd")
        && source != InstallSource::NativeDirectory
    {
        return npm_hint(dir, tool, source);
    }
    if source == InstallSource::Npm || name.ends_with(".cmd") {
        return Ok(None);
    }
    Ok(Some(InstallHint::location(source)))
}

fn scan(arch: &str, read: impl Fn(&str) -> Option<OsString>) -> Detection {
    use InstallSource::*;
    let mut snapshot = Detection {
        tools: [Evidence::NotDetected; TOOLS.len()],
        runtimes: [Evidence::NotDetected; RUNTIMES.len()],
        ..Detection::default()
    };
    let mut check = |dir: &Path, entries: &[Entry], source: Option<InstallSource>| {
        let mut directory = None;
        for &(target, name) in entries {
            let slot = match target {
                App(tool) if !tool.visible(Platform::Windows, arch) => continue,
                App(tool) => &mut snapshot.tools[tool as usize],
                Env(runtime) => &mut snapshot.runtimes[runtime as usize],
            };
            // A loose shim is enough to report an entry, but keep looking
            // for an independently matched package. Never graft its version
            // onto the first shim or discard a hit on a later error.
            let loose = matches!(target, App(tool @ (Claude | Codex))
                if snapshot.tool_hints[tool as usize].is_none());
            if *slot == Evidence::Found && !loose {
                continue;
            }
            let result = match directory.get_or_insert_with(|| local::Directory::open(dir)) {
                Ok(directory) => inspect(dir, directory, target, name, source),
                Err(reason) => Err(*reason),
            };
            // 其他目录的缺失不能覆盖已经发现的入口或一次无法确认的查询。
            match result {
                Ok(hint) => {
                    *slot = Evidence::Found;
                    if let App(tool) = target {
                        snapshot.tool_hints[tool as usize] = hint;
                    }
                }
                Err(Evidence::NotDetected) => {}
                Err(reason) if *slot != Evidence::Found => *slot = reason,
                Err(_) => {}
            }
        }
    };

    let location = |key| read(key).filter(|s| !s.is_empty()).map(PathBuf::from);
    if let Some(data) = location("ProgramData") {
        let cli = data.join(r"XingMangAI\Cli");
        check(&cli.join("npm"), NPM_SHIMS, Some(ManagedNpm));
        check(
            &cli.join(r"native\grok"),
            &[(App(Grok), "grok.exe")],
            Some(ManagedNative),
        );
    }
    if let Some(home) = location("USERPROFILE") {
        check(&home.join(r".local\bin"), COMMANDS, Some(NativeDirectory));
        check(
            &home.join(r".grok\bin"),
            &[(App(Grok), "grok.exe")],
            Some(NativeDirectory),
        );
    }
    if let Some(roaming) = location("APPDATA") {
        check(&roaming.join("npm"), COMMANDS, Some(InstallSource::Npm));
    }
    if let Some(prefix) = location("npm_config_prefix")
        && !prefix.iter().any(|s| s.eq_ignore_ascii_case("WindowsApps"))
    {
        check(&prefix, NPM_SHIMS, Some(InstallSource::Npm));
        check(&prefix.join("bin"), NPM_SHIMS, Some(InstallSource::Npm));
    }
    if let Some(local) = location("LOCALAPPDATA") {
        check(
            &local.join(r"agy\bin"),
            &[(App(AntigravityCli), "agy.exe")],
            Some(NativeDirectory),
        );
        check(&local.join("AnthropicClaude"), CLAUDE_APP, None);
        check(&local.join("WorkBuddy"), WORKBUDDY, None);
        check(&local.join("WorkBuddyAI"), WORKBUDDY_AI, None);
        let programs = local.join("Programs");
        check(&programs.join("Claude"), CLAUDE_APP, None);
        check(&programs.join("WorkBuddy"), WORKBUDDY, None);
        check(&programs.join("WorkBuddyAI"), WORKBUDDY_AI, None);
        check(
            &programs.join("antigravity"),
            &[(App(AntigravityDesktop), "Antigravity.exe")],
            None,
        );
        check(
            &programs.join(r"Python\Python312"),
            &[(Env(Python), "python.exe")],
            None,
        );
        check(&programs.join(r"Git\cmd"), GIT, None);
        check(&programs.join("nodejs"), NODE, None);
        check(
            &programs.join("nodejs"),
            NPM_SHIMS,
            Some(InstallSource::Npm),
        );
    }
    if let Some(programs) = location("ProgramFiles") {
        check(&programs.join("nodejs"), NODE, None);
        check(
            &programs.join("nodejs"),
            NPM_SHIMS,
            Some(InstallSource::Npm),
        );
        check(&programs.join(r"Git\cmd"), GIT, None);
        check(&programs.join(r"Git\bin"), GIT, None);
        check(&programs.join("WorkBuddy"), WORKBUDDY, None);
        check(&programs.join("WorkBuddyAI"), WORKBUDDY_AI, None);
    }
    if let Some(path) = read("PATH") {
        let mut seen = std::collections::HashSet::new();
        for dir in std::env::split_paths(&path).take(PATH_LIMIT) {
            if !dir.is_absolute() || !local::valid_directory(&dir) {
                continue;
            }
            // 商店应用的别名和内置 CLI 不能算独立命令。只检查 PATH 已给出的应用目录。
            let lower = dir
                .to_string_lossy()
                .replace('/', "\\")
                .to_ascii_lowercase();
            let lower = lower.trim_end_matches('\\');
            if !seen.insert(lower.to_owned()) {
                continue;
            }
            if let Some((_, suffix)) = lower.split_once(r"\windowsapps\") {
                let Some((package, folder)) = suffix.split_once('\\') else {
                    continue;
                };
                let app = match folder {
                    "app" => &dir,
                    r"app\resources" => dir.parent().unwrap_or(&dir),
                    _ => continue,
                };
                if package.starts_with("openai.codex_") || package.starts_with("openai.codexbeta_")
                {
                    check(app, CODEX_APP, None);
                } else if package.starts_with("claude_") {
                    check(app, CLAUDE_APP, None);
                }
            } else if lower.ends_with(r"\anthropicclaude") || lower.ends_with(r"\programs\claude") {
                check(&dir, CLAUDE_APP, None);
            } else if !lower.ends_with(r"\windowsapps") {
                check(&dir, COMMANDS, Some(SearchPath));
            }
        }
    }
    for tool in TOOLS {
        if !tool.visible(Platform::Windows, arch) {
            snapshot.tools[tool as usize] = Evidence::Unconfirmed;
        }
    }
    snapshot
}
