use super::*;
use Evidence::*;
use std::fs;

// 默认临时目录以点开头，属于检测器应跳过的隐藏目录。
fn tempdir() -> std::io::Result<tempfile::TempDir> {
    tempfile::Builder::new().prefix("tool-planner-").tempdir()
}

fn write_stub(root: &Path, relative: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, b"not an executable").unwrap();
}

fn codex_package(prefix: &Path, version: &str) -> PathBuf {
    let package = prefix.join(r"node_modules\@openai\codex");
    write_stub(&package, r"bin\codex.js");
    let manifest = package.join("package.json");
    fs::write(
        &manifest,
        format!(
            r#"{{"name":"@openai/codex","version":"{version}","bin":{{"codex":"bin/codex.js"}}}}"#
        ),
    )
    .unwrap();
    manifest
}

// 所有查询都注入合成环境。不读取用户的 PATH、主目录或工具安装状态。
fn fixtures(root: &Path, path: &[PathBuf], arch: &str) -> Detection {
    scan(arch, |key| match key {
        "USERPROFILE" | "APPDATA" | "LOCALAPPDATA" | "ProgramFiles" => Some(root.into()),
        "PATH" => Some(std::env::join_paths(path).unwrap()),
        _ => None,
    })
}

#[test]
fn absent_candidates_and_empty_environment_have_no_positive_results() {
    let detection = scan("x86_64", |_| None);
    for tool in TOOLS {
        assert_eq!(detection.tool(tool), NotDetected);
    }
    for runtime in RUNTIMES {
        assert_eq!(detection.runtime(runtime), NotDetected);
    }
}

#[test]
fn path_only_reports_fixed_regular_files_and_never_returns_private_paths() {
    let temp = tempdir().unwrap();
    let bin = temp.path().join("private-path-sentinel");
    for name in [
        "claude.cmd",
        "codex.exe",
        "node.exe",
        "python3.exe",
        "git.exe",
        "gemini.exe",
        "opencode.exe",
    ] {
        write_stub(&bin, name);
    }
    fs::create_dir(bin.join("grok.exe")).unwrap();
    let result = fixtures(temp.path(), &[bin], "x86_64");
    assert_eq!(result.tool(Claude), Found);
    assert_eq!(result.tool(Codex), Found);
    assert!(result.tool_hint(Claude).is_none());
    assert_eq!(
        result.tool_hint(Codex).unwrap().source(),
        InstallSource::SearchPath
    );
    assert!(result.tool_hint(Codex).unwrap().version().is_none());
    assert_eq!(result.tool(Grok), NotDetected);
    assert_eq!(result.tool(ClaudeDesktop), NotDetected);
    assert_eq!(result.tool(CodexDesktop), NotDetected);
    assert_eq!(result.runtime(Node), Found);
    assert_eq!(result.runtime(Npm), NotDetected);
    assert_eq!(result.runtime(Python), Found);
    assert_eq!(result.runtime(Git), Found);
    assert!(!format!("{result:?}").contains("private-path-sentinel"));
}

#[test]
fn fixed_locations_keep_cli_desktop_and_runtimes_independent() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    for relative in [
        r".local\bin\claude.exe",
        r"npm\codex.cmd",
        r".grok\bin\grok.exe",
        r"agy\bin\agy.exe",
        r"Programs\antigravity\Antigravity.exe",
        r"Programs\WorkBuddyAI\WorkBuddyAI.exe",
        r"AnthropicClaude\Claude.exe",
        r"nodejs\npm.cmd",
        r"Git\cmd\git.exe",
        r"Programs\Python\Python312\python.exe",
    ] {
        write_stub(root, relative);
    }
    let result = fixtures(root, &[], "aarch64");
    for tool in [
        Claude,
        ClaudeDesktop,
        Codex,
        Grok,
        AntigravityCli,
        AntigravityDesktop,
        WorkBuddy,
    ] {
        assert_eq!(result.tool(tool), Found, "{tool:?}");
    }
    assert_eq!(result.runtime(Npm), Found);
    assert_eq!(result.runtime(Node), NotDetected);
    assert_eq!(result.runtime(Python), Found);
    assert_eq!(result.runtime(Git), Found);
    assert_eq!(
        result.tool_hint(Claude).unwrap().source(),
        InstallSource::NativeDirectory
    );
    assert!(result.tool_hint(Codex).is_none());
    let unsupported = fixtures(root, &[], "unknown");
    assert_eq!(unsupported.tool(AntigravityCli), Unconfirmed);
    assert_eq!(unsupported.tool(AntigravityDesktop), Unconfirmed);
}

#[test]
fn packaged_app_does_not_count_as_a_standalone_command() {
    let temp = tempdir().unwrap();
    let app = temp
        .path()
        .join(r"WindowsApps\OpenAI.Codex_1.2.3.4_x64__example\app");
    write_stub(&app, "Codex.exe");
    write_stub(&app, r"resources\codex.exe");
    let result = fixtures(temp.path(), &[app.join("resources")], "x86_64");
    assert_eq!(result.tool(CodexDesktop), Found);
    assert_eq!(result.tool(Codex), NotDetected);
}

#[test]
fn path_budget_and_sensitive_locations_are_respected() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    write_stub(root, r".ssh\node.exe");
    write_stub(root, r"outside\git.exe");
    let mut paths = vec![root.join(".ssh"); PATH_LIMIT];
    paths.push(root.join("outside"));
    let snapshot = fixtures(root, &paths, "x86_64");
    assert_eq!(snapshot.runtime(Node), NotDetected);
    assert_eq!(snapshot.runtime(Git), NotDetected);
}

#[test]
fn a_skipped_location_never_masks_a_later_file() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    write_stub(root, r"valid\codex.cmd");
    let snapshot = scan("x86_64", |key| match key {
        "APPDATA" => Some(root.join(".ssh").into()),
        "PATH" => Some(root.join("valid").into()),
        _ => None,
    });
    assert_eq!(snapshot.tool(Claude), Unconfirmed);
    assert_eq!(snapshot.tool(Codex), Found);
}

#[test]
fn a_custom_prefix_is_checked_without_running_npm_or_reusing_previous_results() {
    let temp = tempdir().unwrap();
    let prefix = temp.path().join("custom-prefix");
    let detect = || {
        scan("x86_64", |key| {
            (key == "npm_config_prefix").then(|| prefix.clone().into())
        })
    };
    codex_package(&prefix, "0.177.4");
    assert_eq!(detect().tool(Codex), NotDetected);
    assert!(detect().tool_hint(Codex).is_none());
    write_stub(&prefix, "codex.cmd");
    let first = detect();
    assert_eq!(first.tool(Codex), Found);
    assert_eq!(first.tool_hint(Codex).unwrap().source(), InstallSource::Npm);
    assert_eq!(first.tool_hint(Codex).unwrap().version(), Some("0.177.4"));
    codex_package(&prefix, "0.179.0");
    assert_eq!(
        detect().tool_hint(Codex).unwrap().version(),
        Some("0.179.0")
    );
    fs::remove_file(prefix.join("codex.cmd")).unwrap();
    assert_eq!(detect().tool(Codex), NotDetected);
    assert!(detect().tool_hint(Codex).is_none());
    assert_eq!(first.tool_hint(Codex).unwrap().version(), Some("0.177.4"));
}

#[test]
fn a_managed_copy_and_user_copy_keep_their_own_versions() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let managed = root.join(r"XingMangAI\Cli\npm");
    let user = root.join("npm");
    let detect = || {
        scan("x86_64", |key| match key {
            "ProgramData" | "APPDATA" => Some(root.into()),
            _ => None,
        })
    };
    write_stub(root, r"XingMangAI\Cli\native\grok\grok.exe");
    codex_package(&managed, "1.2.3");
    codex_package(&user, "3.2.1");
    write_stub(&managed, "codex.cmd");
    write_stub(&user, "codex.cmd");
    let first = detect();
    assert_eq!(
        first.tool_hint(Grok).unwrap().source(),
        InstallSource::ManagedNative
    );
    let hint = first.tool_hint(Codex).unwrap();
    assert_eq!(hint.source(), InstallSource::ManagedNpm);
    assert_eq!(hint.version(), Some("1.2.3"));
    fs::remove_file(managed.join("codex.cmd")).unwrap();
    let second = detect();
    let hint = second.tool_hint(Codex).unwrap();
    assert_eq!(hint.source(), InstallSource::Npm);
    assert_eq!(hint.version(), Some("3.2.1"));
}

#[test]
fn resolves_a_package_beside_a_shim_and_a_prefix_bin_without_a_global_npm() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let hermes = root.join(r"hermes\node");
    write_stub(&hermes, "codex.cmd");
    write_stub(&hermes, "npm.cmd");
    codex_package(&hermes, "0.179.0");
    let other = root.join("custom");
    write_stub(&other, r"bin\claude.cmd");
    let package = other.join(r"lib\node_modules\@anthropic-ai\claude-code");
    write_stub(&package, r"bin\claude.exe");
    fs::write(package.join("package.json"),
        br#"{"name":"@anthropic-ai/claude-code","bin":{"claude":"bin/claude.exe"},"version":"2.1.353"}"#,
    ).unwrap();
    let result = fixtures(root, &[hermes, other.join("bin")], "x86_64");
    assert_eq!(result.tool_hint(Codex).unwrap().version(), Some("0.179.0"));
    assert_eq!(result.tool_hint(Claude).unwrap().version(), Some("2.1.353"));
    assert_eq!(result.runtime(Npm), Found);
    assert_eq!(result.runtime(Node), NotDetected);
    assert!(!format!("{result:?}").contains("hermes"));
}

#[test]
fn a_broken_manifest_or_entry_has_no_actionable_hint_and_does_not_poison_other_results() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let bin = root.join("npm");
    let app = root.join(r"WindowsApps\OpenAI.Codex_1.2.3.4_x64__example\app");
    write_stub(&app, "Codex.exe");
    for name in ["node.exe", "npm.cmd", "codex.cmd", "claude.exe"] {
        write_stub(&bin, name);
    }
    let manifest = codex_package(&bin, "1.2.3");
    let check = || {
        let result = fixtures(root, std::slice::from_ref(&app), "x86_64");
        assert_eq!(result.tool(Codex), Unconfirmed);
        assert!(result.tool_hint(Codex).is_none());
        assert_eq!(result.tool(Claude), Found);
        assert_eq!(result.runtime(Node), Found);
        assert_eq!(result.runtime(Npm), Found);
        assert_eq!(result.tool(CodexDesktop), Found);
    };
    for bytes in [
        br#"{"name":"@other/codex","bin":"bin/codex.js"}"#.as_slice(),
        br#"{"name":"@openai/codex","bin":{"codex":"../escaped.js"}}"#,
        b"bad json",
        b"\xff",
    ] {
        fs::write(&manifest, bytes).unwrap();
        check();
    }
    codex_package(&bin, "1.2.3");
    let mut bytes = fs::read(&manifest).unwrap();
    bytes.resize(npm::MANIFEST_LIMIT as usize + 1, b' ');
    fs::write(&manifest, bytes).unwrap();
    check();
    codex_package(&bin, "1.2.3");
    let alias = root.join("alias");
    fs::hard_link(&manifest, &alias).unwrap();
    check();
    fs::remove_file(&alias).unwrap();
    let actual = manifest.with_file_name("bin").join("codex.js");
    fs::hard_link(&actual, &alias).unwrap();
    check();
    fs::remove_file(&actual).unwrap();
    check();
    write_stub(&bin, r"node_modules\@openai\codex\bin\codex.js");
    assert_eq!(fixtures(root, &[], "x86_64").tool(Codex), Found);
}

#[test]
fn no_version_is_inferred_from_an_unrelated_npm_root() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let bin = root.join("isolated");
    write_stub(&bin, "codex.cmd");
    write_stub(root, r"nodejs\npm.cmd");
    codex_package(&root.join("nodejs"), "9.9.9");
    let result = fixtures(root, &[bin], "x86_64");
    assert_eq!(result.tool(Codex), Found);
    assert!(result.tool_hint(Codex).is_none());
}

#[test]
fn a_hardlinked_command_does_not_mask_the_other_codex_setup_results() {
    let temp = tempdir().unwrap();
    let prefix = temp.path().join("bin");
    let app = temp
        .path()
        .join(r"WindowsApps\OpenAI.Codex_1.2.3.4_x64__example\app");
    write_stub(&app, "Codex.exe");
    write_stub(&prefix, "npm.cmd");
    write_stub(&prefix, "node.exe");
    write_stub(&prefix, "codex.cmd");
    codex_package(&prefix, "0.179.0");
    let entries = [
        prefix.join("node.exe"),
        prefix.join("npm.cmd"),
        prefix.join("codex.cmd"),
        app.join("Codex.exe"),
    ];
    let aliases = [prefix, app];
    let extra = temp.path().join("another.exe");
    for (index, entry) in entries.into_iter().enumerate() {
        fs::hard_link(entry, &extra).unwrap();
        let result = fixtures(temp.path(), &aliases, "x86_64");
        let mut expected = [Found; 4];
        expected[index] = Unconfirmed;
        assert_eq!(
            [
                result.runtime(Node),
                result.runtime(Npm),
                result.tool(Codex),
                result.tool(CodexDesktop),
            ],
            expected
        );
        assert_eq!(result.tool_hint(Codex).is_some(), index != 2);
        fs::remove_file(&extra).unwrap();
    }
}

#[test]
fn a_loose_shim_cannot_hide_a_later_package_with_a_matching_entry() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    write_stub(root, r"npm\codex.cmd");
    let prefix = root.join("other");
    write_stub(&prefix, "codex.cmd");
    codex_package(&prefix, "0.179.0");
    let result = fixtures(root, &[prefix], "x86_64");
    assert_eq!(
        result.tool_hint(Codex).and_then(InstallHint::version),
        Some("0.179.0")
    );
}

#[test]
fn links_are_not_followed_even_when_the_target_is_a_regular_local_file() {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    let temp = tempdir().unwrap();
    let root = temp.path();
    write_stub(root, r"target\git.exe");
    let link = root.join("junction-like-link");
    match symlink_dir(root.join("target"), &link) {
        Err(error) if error.raw_os_error() == Some(1314) => {
            eprintln!("未获符号链接创建权限，跳过实际链接检查。");
            return;
        }
        result => result.unwrap(),
    }
    symlink_file(root.join(r"target\git.exe"), root.join("node.exe")).unwrap();
    let directory = local::Directory::open(root).unwrap();
    assert!(matches!(directory.entry("node.exe"), Err(Unconfirmed)));
    assert!(matches!(local::Directory::open(&link), Err(Unconfirmed)));
}
