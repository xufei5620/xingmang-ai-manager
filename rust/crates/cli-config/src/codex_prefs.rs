//! Codex Desktop 偏好预览。纯文本处理不寻找用户目录或控制进程。
//! 仅 isolated 适配器针对调用方指定的工具预览区操作现有配置。

pub mod isolated;
#[cfg(test)]
mod isolated_tests;

use super::{Result, claude::parse_json, clean, codex};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::ops::Range;
use toml_edit::{DocumentMut, ImDocument, Item, Table, TableLike};
use xingmang_tool_planner::Platform;
use zeroize::Zeroizing;

const CONFIG_LIMIT: usize = 2 * 1024 * 1024;
const STATE_LIMIT: usize = 8 * 1024 * 1024;
const CONFIG: &str = "Codex 配置无法解析或结构异常，已保留原配置。";
const STATE: &str = "Codex 桌面端全局状态无法安全识别，已保留原内容。";
const PROJECT: &str = "请选择一个明确的本地项目目录。";
const DESKTOP: &str = "desktop";
const LOCALE: &str = "localeOverride";
const PROJECTS: &str = "projects";
const TRUST: &str = "trust_level";
const ATOMS: &str = "electron-persisted-atom-state";
const VISIBILITY: &str = "composer-permission-mode-visibility";
const MODES: [&str; 2] = ["guardian-approvals", "full-access"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Reopen {
    NotNeeded,
    NextOpen,
    AskToReopen,
    Retry,
    Verified,
}

impl Reopen {
    fn pending(platform: Platform, running: bool) -> Self {
        if platform == Platform::Windows && running {
            Self::AskToReopen
        } else {
            Self::NextOpen
        }
    }

    /// Only a positive observation of the requested effect counts as success.
    /// A launch acknowledgement alone leaves the change retryable.
    pub fn after_attempt(self, effect_verified: bool) -> Self {
        match self {
            Self::NotNeeded | Self::Verified => self,
            _ if effect_verified => Self::Verified,
            _ => Self::Retry,
        }
    }
}

/// Contains private document text. Do not send this to the UI or log it.
pub struct Preview<'a> {
    before: Option<&'a str>,
    next: Option<Zeroizing<String>>,
    reopen: Reopen,
}

impl<'a> Preview<'a> {
    fn unchanged(before: Option<&'a str>, reopen: Reopen) -> Self {
        Self {
            before,
            next: None,
            reopen,
        }
    }

    /// None means skip the write, including backup creation.
    pub fn replacement(&self) -> Option<&str> {
        self.next.as_ref().map(|text| text.as_str())
    }

    pub fn matches_source(&self, current: Option<&str>) -> bool {
        self.before == current
    }

    pub fn verify_readback(&self, current: Option<&str>) -> Result<Reopen> {
        if current != self.replacement().or(self.before) {
            return Err("Codex 偏好复查未通过，请重新读取后再试。");
        }
        Ok(self.reopen)
    }
}

fn config_text(input: Option<&str>) -> Result<&str> {
    if input.is_some_and(|text| text.len() > CONFIG_LIMIT) {
        return Err("Codex 配置超过 2 MiB，已停止处理。");
    }
    Ok(clean(input).unwrap_or_default())
}

fn table<'a>(root: &'a dyn TableLike, name: &str) -> Result<Option<&'a dyn TableLike>> {
    root.get(name)
        .map(|v| v.as_table_like().ok_or(CONFIG))
        .transpose()
}

fn lookup<'a>(root: &'a dyn TableLike, parents: &[&str], field: &str) -> Result<Option<&'a Item>> {
    let mut current = root;
    for name in parents {
        let Some(next) = table(current, name)? else {
            return Ok(None);
        };
        current = next;
    }
    Ok(current.get(field))
}

fn edit_toml<'a>(
    input: Option<&'a str>,
    parents: &[&str],
    field: &str,
    target: &'static str,
    reopen: Reopen,
) -> Result<Preview<'a>> {
    let source = config_text(input)?;
    let doc = ImDocument::parse(source).map_err(|_| CONFIG)?;
    let mut output = Zeroizing::new(String::new());
    if input.is_some_and(|s| s.starts_with('\u{feff}')) {
        output.push('\u{feff}');
    }
    if let Some(previous) = lookup(doc.as_table(), parents, field)? {
        if previous.as_str().ok_or(CONFIG)? == target {
            return Ok(Preview::unchanged(input, reopen));
        }
        // Only the value token changes, even for quoted keys and inline tables.
        let span = previous.span().ok_or(CONFIG)?;
        let token = source.get(span.clone()).ok_or(CONFIG)?;
        let quote = if token.starts_with('\'') { '\'' } else { '"' };
        output.push_str(&source[..span.start]);
        output.push(quote);
        output.push_str(target);
        output.push(quote);
        output.push_str(&source[span.end..]);
    } else {
        // Let the TOML writer quote the *single* project key, including dots.
        let mut doc = source.parse::<DocumentMut>().map_err(|_| CONFIG)?;
        let mut current: &mut dyn TableLike = doc.as_table_mut();
        for name in parents {
            if !current.contains_key(name) {
                let mut nested = Table::new();
                nested.set_implicit(*name == PROJECTS);
                current.insert(name, Item::Table(nested));
            }
            current = current
                .get_mut(name)
                .and_then(Item::as_table_like_mut)
                .ok_or(CONFIG)?;
        }
        codex::set(current, field, target).map_err(|_| CONFIG)?;
        let rendered = Zeroizing::new(doc.to_string());
        if source.contains("\r\n") {
            output.push_str(&rendered.replace("\r\n", "\n").replace('\n', "\r\n"));
        } else {
            output.push_str(&rendered);
        }
    }
    let checked = ImDocument::parse(config_text(Some(&output))?).map_err(|_| CONFIG)?;
    if lookup(checked.as_table(), parents, field)?.and_then(Item::as_str) != Some(target) {
        return Err(CONFIG);
    }
    Ok(Preview {
        before: input,
        next: Some(output),
        reopen,
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Desktop {
    pub platform: Platform,
    pub installed: bool,
    pub running: bool,
    pub chinese_resources: bool,
    pub chinese_enabled: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Locale {
    Chinese,
    System,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ConfiguredLocale {
    Unset,
    Explicit(Locale),
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LocaleStatus {
    pub configured: ConfiguredLocale,
    /// UI suggestion only. Reading a preference never creates an override.
    pub suggest_chinese: bool,
    pub chinese_suspended: bool,
}

fn configured_locale(root: &Table) -> Result<ConfiguredLocale> {
    Ok(match lookup(root, &[DESKTOP], LOCALE)? {
        None => ConfiguredLocale::Unset,
        Some(item) => match item.as_str().ok_or(CONFIG)?.trim() {
            "zh-CN" => ConfiguredLocale::Explicit(Locale::Chinese),
            "system" => ConfiguredLocale::Explicit(Locale::System),
            _ => ConfiguredLocale::Other,
        },
    })
}

pub fn inspect_locale(input: Option<&str>, desktop: Desktop) -> Result<LocaleStatus> {
    let doc = ImDocument::parse(config_text(input)?).map_err(|_| CONFIG)?;
    let configured = configured_locale(doc.as_table())?;
    Ok(LocaleStatus {
        configured,
        suggest_chinese: configured == ConfiguredLocale::Unset
            && desktop.platform == Platform::Windows
            && desktop.installed
            && desktop.chinese_resources
            && desktop.chinese_enabled,
        chinese_suspended: configured == ConfiguredLocale::Explicit(Locale::Chinese)
            && !desktop.chinese_enabled,
    })
}

pub fn preview_locale(
    input: Option<&str>,
    desktop: Desktop,
    choice: Locale,
) -> Result<Preview<'_>> {
    if desktop.platform == Platform::Linux {
        return Err("当前平台暂不支持 Codex 桌面端语言设置。");
    }
    if !desktop.installed {
        return Err("未检测到 Codex 桌面端。");
    }
    if choice == Locale::Chinese && !desktop.chinese_resources {
        return Err("当前安装缺少简体中文资源。");
    }
    // An explicit retry is valid even when the stored locale already matches.
    edit_locale(
        input,
        choice,
        Reopen::pending(desktop.platform, desktop.running),
    )
}

fn edit_locale(input: Option<&str>, choice: Locale, reopen: Reopen) -> Result<Preview<'_>> {
    let target = match choice {
        Locale::Chinese => "zh-CN",
        Locale::System => "system",
    };
    edit_toml(input, &[DESKTOP], LOCALE, target, reopen)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Trust {
    Trusted,
    Untrusted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PermissionControl {
    Unknown,
    Restricted,
    Available,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ProjectStatus {
    pub trust: Option<Trust>,
    pub control: PermissionControl,
}

/// Lexical checks only. The caller must provide the exact directory confirmed
/// by the user after project preflight. Never resolve or follow a path here.
fn project_key(platform: Platform, path: &str) -> Result<String> {
    if path.trim() != path || path.chars().any(char::is_control) {
        return Err(PROJECT);
    }
    let normalized = match platform {
        Platform::Windows => {
            let path = path.replace('\\', "/");
            if !path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                || !path[1..].starts_with(":/")
                || path[3..].contains(['<', '>', ':', '"', '|', '?', '*'])
            {
                return Err(PROJECT);
            }
            path.to_ascii_lowercase()
        }
        Platform::Mac if path.starts_with('/') => path.to_owned(),
        _ => return Err(PROJECT),
    };
    let suffix = if platform == Platform::Windows {
        &normalized[3..]
    } else {
        &normalized[1..]
    };
    let suffix = suffix.strip_suffix('/').unwrap_or(suffix);
    if suffix.split('/').any(|part| {
        matches!(part, "" | "." | "..")
            || (platform == Platform::Windows && part.ends_with([' ', '.']))
    }) {
        return Err(PROJECT);
    }
    Ok(normalized.trim_end_matches('/').to_owned())
}

fn selected_key(root: &Table, platform: Platform, selected: &str) -> Result<String> {
    let wanted = project_key(platform, selected)?;
    let Some(projects) = table(root, PROJECTS)? else {
        return Ok(selected.to_owned());
    };
    let mut matches = projects
        .iter()
        .filter(|(key, _)| project_key(platform, key).is_ok_and(|key| key == wanted));
    let key = matches.next().map_or(selected, |(name, _)| name);
    if matches.next().is_some() {
        return Err("同一项目有多条配置，请核对目录记录后再试。");
    }
    Ok(key.to_owned())
}

fn read_trust(root: &Table, key: &str) -> Result<Option<Trust>> {
    match lookup(root, &[PROJECTS, key], TRUST)? {
        None => Ok(None),
        Some(item) => match item.as_str() {
            Some("trusted") => Ok(Some(Trust::Trusted)),
            Some("untrusted") => Ok(Some(Trust::Untrusted)),
            _ => Err(CONFIG),
        },
    }
}

pub fn inspect_project(
    input: Option<&str>,
    platform: Platform,
    selected: &str,
) -> Result<ProjectStatus> {
    use PermissionControl::{Available, Restricted, Unknown};
    let source = config_text(input)?;
    let doc = ImDocument::parse(source).map_err(|_| CONFIG)?;
    let root = doc.as_table();
    let key = selected_key(root, platform, selected)?;
    let trust = read_trust(root, &key)?;
    let policy = root
        .get("approval_policy")
        .and_then(Item::as_str)
        .map(str::trim);
    let sandbox = root
        .get("sandbox_mode")
        .and_then(Item::as_str)
        .map(str::trim);
    let control = match policy {
        _ if source.trim().is_empty() => Unknown,
        Some("never") if sandbox == Some("danger-full-access") => Available,
        Some("never") => Restricted,
        None if root.contains_key("approval_policy") => Unknown,
        None | Some("" | "unless-trusted") if trust != Some(Trust::Trusted) => Restricted,
        None | Some("" | "unless-trusted" | "on-request" | "on-failure") => Available,
        _ => Unknown,
    };
    Ok(ProjectStatus { trust, control })
}

/// An explicit decision for one validated project. Never fill global approval
/// or sandbox settings, which would change the behavior of other projects.
pub fn preview_project<'a>(
    input: Option<&'a str>,
    desktop: Desktop,
    selected: &str,
    decision: Trust,
) -> Result<Preview<'a>> {
    let doc = ImDocument::parse(config_text(input)?).map_err(|_| CONFIG)?;
    let key = selected_key(doc.as_table(), desktop.platform, selected)?;
    if read_trust(doc.as_table(), &key)? == Some(decision) {
        return Ok(Preview::unchanged(input, Reopen::NotNeeded));
    }
    let target = match decision {
        Trust::Trusted => "trusted",
        Trust::Untrusted => "untrusted",
    };
    edit_toml(
        input,
        &[PROJECTS, &key],
        TRUST,
        target,
        Reopen::pending(desktop.platform, desktop.installed && desktop.running),
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SelectorStatus {
    MissingFile,
    Unchanged,
    NeedsMigration,
}

fn selector(text: &str) -> Result<Option<Value>> {
    if text.len() > STATE_LIMIT {
        return Err("Codex 桌面端全局状态超过 8 MiB，已停止处理。");
    }
    let mut root = parse_json(clean(Some(text)).ok_or(STATE)?).map_err(|_| STATE)?;
    if !root.is_object() {
        return Err(STATE);
    }
    let Some(value) = root
        .get_mut(ATOMS)
        .and_then(|atoms| atoms.get_mut(VISIBILITY))
    else {
        return Ok(None);
    };
    if MODES
        .iter()
        .all(|&name| value.get(name).is_some_and(Value::is_boolean))
    {
        return Ok(None);
    }
    if !value.is_boolean() && !value.is_object() {
        return Err(STATE);
    }
    Ok(Some(value.take()))
}

pub fn inspect_selector(input: Option<&str>) -> Result<SelectorStatus> {
    match input {
        None => Ok(SelectorStatus::MissingFile),
        Some(text) if selector(text)?.is_some() => Ok(SelectorStatus::NeedsMigration),
        Some(_) => Ok(SelectorStatus::Unchanged),
    }
}

// The strict, duplicate-free JSON parse above runs first. Locate only the
// requested member, leaving sibling numbers, escapes and whitespace intact.
fn member(text: &str, field: &str) -> Result<Range<usize>> {
    let mut rest = text.trim_start().strip_prefix('{').ok_or(STATE)?;
    loop {
        let mut keys = serde_json::Deserializer::from_str(rest).into_iter::<String>();
        let key = keys.next().ok_or(STATE)?.map_err(|_| STATE)?;
        rest = rest[keys.byte_offset()..]
            .trim_start()
            .strip_prefix(':')
            .ok_or(STATE)?
            .trim_start();
        let mut values = serde_json::Deserializer::from_str(rest).into_iter::<IgnoredAny>();
        values.next().ok_or(STATE)?.map_err(|_| STATE)?;
        let len = values.byte_offset();
        if key == field {
            let start = text.len() - rest.len();
            return Ok(start..start + len);
        }
        rest = rest[len..].trim_start().strip_prefix(',').ok_or(STATE)?;
    }
}

/// This atom controls which choices are visible. It grants no permissions.
pub fn preview_selector(input: Option<&str>, running: bool) -> Result<Preview<'_>> {
    let Some(original) = input else {
        return Ok(Preview::unchanged(input, Reopen::NotNeeded));
    };
    let Some(value) = selector(original)? else {
        return Ok(Preview::unchanged(input, Reopen::NotNeeded));
    };
    if running {
        return Err("请先退出 Codex 桌面端，再修复权限选择器。");
    }
    let text = clean(input).ok_or(STATE)?;
    let atoms = member(text, ATOMS)?;
    let atom = member(&text[atoms.clone()], VISIBILITY)?;
    let offset = original.len() - text.len() + atoms.start;
    let span = offset + atom.start..offset + atom.end;
    let mut replacement = Zeroizing::new(original[span.clone()].to_owned());
    if let Some(fields) = value.as_object() {
        for name in MODES {
            match fields.get(name) {
                Some(v) if v.is_boolean() => {}
                Some(_) => {
                    let token = member(&replacement, name)?;
                    replacement.replace_range(token, "true");
                }
                None => {
                    let close = replacement.rfind('}').ok_or(STATE)?;
                    let comma = if replacement[..close].trim_end().ends_with('{') {
                        ""
                    } else {
                        ","
                    };
                    replacement.insert_str(close, &format!(r#"{comma}"{name}":true"#));
                }
            }
        }
    } else {
        *replacement = r#"{"guardian-approvals":true,"full-access":true}"#.to_owned();
    }
    let mut next = Zeroizing::new(original.to_owned());
    next.replace_range(span, &replacement);
    if inspect_selector(Some(&next))? != SelectorStatus::Unchanged {
        return Err(STATE);
    }
    Ok(Preview {
        before: input,
        next: Some(next),
        reopen: Reopen::NotNeeded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use Platform::{Linux, Mac, Windows};

    const WIN: Desktop = Desktop {
        platform: Windows,
        installed: true,
        running: true,
        chinese_resources: true,
        chinese_enabled: true,
    };

    #[test]
    fn locale_default_is_only_a_suggestion_for_eligible_windows_installs() {
        assert!(inspect_locale(None, WIN).unwrap().suggest_chinese);
        for desktop in [
            Desktop {
                installed: false,
                ..WIN
            },
            Desktop {
                platform: Mac,
                ..WIN
            },
            Desktop {
                platform: Linux,
                ..WIN
            },
            Desktop {
                chinese_resources: false,
                ..WIN
            },
            Desktop {
                chinese_enabled: false,
                ..WIN
            },
        ] {
            assert!(!inspect_locale(None, desktop).unwrap().suggest_chinese);
        }
        for choice in ["system", "fr-CA", "zh-CN", ""] {
            let source = format!("desktop.localeOverride = '{choice}'");
            assert!(!inspect_locale(Some(&source), WIN).unwrap().suggest_chinese);
        }
        let suspended = Desktop {
            chinese_enabled: false,
            ..WIN
        };
        let source = "desktop.localeOverride = 'zh-CN'";
        assert!(
            inspect_locale(Some(source), suspended)
                .unwrap()
                .chinese_suspended
        );
        let missing = Desktop {
            chinese_resources: false,
            ..WIN
        };
        assert!(preview_locale(None, missing, Locale::Chinese).is_err());
        assert!(preview_locale(None, missing, Locale::System).is_ok());
        assert!(
            preview_locale(
                None,
                Desktop {
                    installed: false,
                    ..WIN
                },
                Locale::System
            )
            .is_err()
        );
        assert!(
            preview_locale(
                None,
                Desktop {
                    platform: Linux,
                    ..WIN
                },
                Locale::System
            )
            .is_err()
        );
    }

    #[test]
    fn locale_edit_is_checked_without_losing_newlines_comments_or_other_tables() {
        let source = concat!(
            "\u{feff}# custom\r\nmodel = 'demo'\r\n",
            "['desktop']\r\ntheme = 'dark'\r\n'localeOverride'  = 'fr#CA' # keep\r\n",
            "[custom]\r\nlocaleOverride='fr#CA'\r\nvalue='synthetic-only'"
        );
        let plan = preview_locale(Some(source), WIN, Locale::Chinese).unwrap();
        let expected = source.replacen("'fr#CA'", "'zh-CN'", 1);
        assert_eq!(plan.replacement(), Some(expected.as_str()));
        assert!(plan.matches_source(Some(source)));
        assert!(!plan.matches_source(Some(&expected)));
        assert!(plan.verify_readback(Some(source)).is_err());
        let hint = plan.verify_readback(Some(&expected)).unwrap();
        assert_eq!(hint, Reopen::AskToReopen);
        assert_eq!(hint.after_attempt(false), Reopen::Retry);
        let retry = preview_locale(Some(&expected), WIN, Locale::Chinese).unwrap();
        assert!(retry.replacement().is_none());
        let hint = retry.verify_readback(Some(&expected)).unwrap();
        assert_eq!(hint, Reopen::AskToReopen);
        assert_eq!(hint.after_attempt(true), Reopen::Verified);
    }

    #[test]
    fn system_is_explicit_and_mac_or_closed_desktop_waits_for_next_open() {
        for desktop in [
            Desktop {
                running: false,
                ..WIN
            },
            Desktop {
                platform: Mac,
                ..WIN
            },
        ] {
            for source in [
                None,
                Some("desktop = { theme = 'dark' }\n"),
                Some("desktop.theme = 'dark'\n"),
            ] {
                let plan = preview_locale(source, desktop, Locale::System).unwrap();
                let text = plan.replacement().unwrap();
                assert_eq!(plan.verify_readback(Some(text)), Ok(Reopen::NextOpen));
                assert_eq!(
                    inspect_locale(Some(text), WIN).unwrap().configured,
                    ConfiguredLocale::Explicit(Locale::System)
                );
                if source.is_some() {
                    let doc = text.parse::<DocumentMut>().unwrap();
                    assert_eq!(doc["desktop"]["theme"].as_str(), Some("dark"));
                }
            }
        }
    }

    #[test]
    fn malformed_or_oversized_configuration_is_never_treated_as_fresh() {
        for source in [
            "[desktop",
            "desktop=9",
            "[[desktop]]",
            "desktop.localeOverride=true",
            "name='synthetic'\nname=3",
        ] {
            assert!(inspect_locale(Some(source), WIN).is_err());
            assert_eq!(
                preview_locale(Some(source), WIN, Locale::System).err(),
                Some(CONFIG)
            );
        }
        let huge = " ".repeat(CONFIG_LIMIT + 1);
        assert!(preview_locale(Some(&huge), WIN, Locale::Chinese).is_err());
    }

    #[test]
    fn only_the_selected_windows_project_changes_and_existing_policy_wins() {
        let source = concat!(
            "approval_policy = 'unless-trusted'\nsandbox_mode = 'read-only'\n",
            "[projects.'D:\\Work.one']\ntrust_level='untrusted' # keep\nother = 7\n",
            "[projects.'D:\\Work.one\\sub']\ntrust_level='untrusted'\n"
        );
        let path = "d:/WORK.one/";
        let initial = inspect_project(Some(source), Windows, path).unwrap();
        assert_eq!(initial.trust, Some(Trust::Untrusted));
        assert_eq!(initial.control, PermissionControl::Restricted);
        let plan = preview_project(Some(source), WIN, path, Trust::Trusted).unwrap();
        let changed = source.replacen("'untrusted'", "'trusted'", 1);
        assert_eq!(plan.replacement(), Some(changed.as_str()));
        assert_eq!(
            plan.verify_readback(Some(&changed)),
            Ok(Reopen::AskToReopen)
        );
        assert_eq!(
            inspect_project(Some(&changed), Windows, path)
                .unwrap()
                .control,
            PermissionControl::Available
        );
        let same = preview_project(Some(&changed), WIN, path, Trust::Trusted).unwrap();
        assert!(same.replacement().is_none());
        assert_eq!(same.verify_readback(Some(&changed)), Ok(Reopen::NotNeeded));
        let undo = preview_project(Some(&changed), WIN, path, Trust::Untrusted).unwrap();
        assert_eq!(undo.replacement(), Some(source));
    }

    #[test]
    fn mac_paths_are_case_sensitive_and_quoted_as_one_key_without_global_defaults() {
        let mac = Desktop {
            platform: Mac,
            ..WIN
        };
        let path = "/work/One.a\"b";
        let other = "/work/one.a\"b";
        let source = "[projects.'/work/one.a\"b']\ntrust_level='untrusted'\n";
        let plan = preview_project(Some(source), mac, path, Trust::Trusted).unwrap();
        let text = plan.replacement().unwrap();
        assert_eq!(plan.verify_readback(Some(text)), Ok(Reopen::NextOpen));
        assert_eq!(
            inspect_project(Some(text), Mac, path).unwrap().trust,
            Some(Trust::Trusted)
        );
        assert_eq!(
            inspect_project(Some(text), Mac, other).unwrap().trust,
            Some(Trust::Untrusted)
        );
        assert!(!text.contains("approval_policy"));
        assert!(!text.contains("sandbox_mode"));
        let fresh = preview_project(None, WIN, "D:/demo", Trust::Untrusted).unwrap();
        assert_eq!(
            inspect_project(fresh.replacement(), Windows, "D:/demo")
                .unwrap()
                .trust,
            Some(Trust::Untrusted)
        );
    }

    #[test]
    fn invalid_or_ambiguous_selections_and_unknown_records_are_not_overwritten() {
        for path in [
            "",
            "C:/",
            "C:foo",
            "../demo",
            r"\\server\share",
            "D:/demo/..",
            "D:/a:stream",
            "D:/a\nb",
            "D:/a./b",
        ] {
            assert!(preview_project(None, WIN, path, Trust::Trusted).is_err());
        }
        for source in [
            "projects = []",
            "projects.'D:/foo' = 2",
            "projects.'D:/foo'.trust_level = 'future'",
            "[projects.'D:/foo']\n[projects.'d:\\FOO']",
        ] {
            assert!(preview_project(Some(source), WIN, "D:/foo", Trust::Trusted).is_err());
        }
        assert!(inspect_project(None, Mac, "/").is_err());
        assert_eq!(
            inspect_project(None, Windows, "C:/work").unwrap().control,
            PermissionControl::Unknown
        );
        for (mode, expected) in [
            ("read-only", PermissionControl::Restricted),
            ("workspace-write", PermissionControl::Restricted),
            ("danger-full-access", PermissionControl::Available),
        ] {
            let source = format!("approval_policy='never'\nsandbox_mode='{mode}'");
            assert_eq!(
                inspect_project(Some(&source), Windows, "C:/work")
                    .unwrap()
                    .control,
                expected
            );
        }
    }

    fn state(atom: &str) -> String {
        format!(
            concat!(
                "\u{feff}{{ \"keep\":12345678901234567890123456789, \"message\": \"false\",",
                "\"electron-persisted-atom-state\" : {{\"another\": [3, {{\"test\":false}}],",
                "\"composer-permission-mode-visibility\" : {} }} }}\r\n"
            ),
            atom
        )
    }

    #[test]
    fn legacy_boolean_changes_visibility_only_and_repair_is_idempotent() {
        let expected = state(r#"{"guardian-approvals":true,"full-access":true}"#);
        for atom in ["true", "false", "{}"] {
            let source = state(atom);
            assert_eq!(
                inspect_selector(Some(&source)),
                Ok(SelectorStatus::NeedsMigration)
            );
            assert!(preview_selector(Some(&source), true).is_err());
            let plan = preview_selector(Some(&source), false).unwrap();
            assert_eq!(plan.replacement(), Some(expected.as_str()));
            assert_eq!(plan.verify_readback(Some(&expected)), Ok(Reopen::NotNeeded));
            assert!(
                preview_selector(Some(&expected), false)
                    .unwrap()
                    .replacement()
                    .is_none()
            );
        }
    }

    #[test]
    fn partial_state_preserves_explicit_false_future_members_and_numeric_lexemes() {
        let source = state(r#"{"full-access":false,"future":1.2300e+22}"#);
        let expected =
            state(r#"{"full-access":false,"future":1.2300e+22,"guardian-approvals":true}"#);
        let plan = preview_selector(Some(&source), false).unwrap();
        assert_eq!(plan.replacement(), Some(expected.as_str()));
        let escaped = state(r#"{"guardian-approvals":false,"full\u002daccess":null}"#);
        let fixed = escaped.replace("null", "true");
        assert_eq!(
            preview_selector(Some(&escaped), false)
                .unwrap()
                .replacement(),
            Some(fixed.as_str())
        );
    }

    #[test]
    fn state_absence_is_a_noop_and_corruption_never_produces_a_replacement() {
        assert_eq!(inspect_selector(None), Ok(SelectorStatus::MissingFile));
        assert!(
            preview_selector(None, false)
                .unwrap()
                .replacement()
                .is_none()
        );
        for source in ["{}", r#"{"electron-persisted-atom-state":{}}"#] {
            assert_eq!(
                inspect_selector(Some(source)),
                Ok(SelectorStatus::Unchanged)
            );
            assert!(
                preview_selector(Some(source), false)
                    .unwrap()
                    .replacement()
                    .is_none()
            );
        }
        for source in ["[]", "{", r#"{"x":1,"\u0078":2}"#] {
            assert_eq!(preview_selector(Some(source), false).err(), Some(STATE));
        }
        let huge = " ".repeat(STATE_LIMIT + 1);
        assert!(preview_selector(Some(&huge), false).is_err());
    }
}
