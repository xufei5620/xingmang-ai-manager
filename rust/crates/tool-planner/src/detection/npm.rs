//! 不借用用户的 npm 查根目录，也不把清单里的字符串拼进文件路径。
use super::{InstallHint, InstallSource, Tool};
use serde::Deserialize;

pub(super) const MANIFEST_LIMIT: u64 = 256 * 1024;

pub(super) fn package(tool: Tool) -> Option<&'static str> {
    match tool {
        Tool::Codex => Some("@openai/codex"),
        Tool::Claude => Some("@anthropic-ai/claude-code"),
        Tool::Grok => Some("@xai-official/grok"),
        _ => None,
    }
}

// Deserialize the recognized fields directly. A duplicate name, bin, version
// or command is ambiguous and must not silently replace a previous value.
#[derive(Deserialize)]
struct Manifest {
    name: String,
    version: Option<String>,
    bin: Bin,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Bin {
    Single(String),
    Commands {
        codex: Option<String>,
        claude: Option<String>,
        grok: Option<String>,
    },
}

pub(super) struct Entry {
    pub relative: &'static str,
    pub hint: InstallHint,
}

// A manifest is untrusted text. Only retain a short, recognizable release
// number, never arbitrary build labels, paths or terminal escape sequences.
pub(super) fn display_version(value: &str) -> bool {
    fn number(s: &str) -> bool {
        (1..=9).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
    }
    let core = match value.split_once('-') {
        Some((core, suffix)) => {
            let Some(("alpha" | "beta" | "rc" | "next", revision)) = suffix.split_once('.') else {
                return false;
            };
            if !number(revision) {
                return false;
            }
            core
        }
        None => value,
    };
    core.split('.').count() == 3 && core.split('.').all(number)
}

pub(super) fn parse(tool: Tool, data: &[u8], managed: bool) -> Option<Entry> {
    if data.len() as u64 > MANIFEST_LIMIT {
        return None;
    }
    // A derived struct also accepts positional JSON arrays. npm requires an object.
    let text = std::str::from_utf8(data).ok()?;
    if !text.trim_ascii_start().starts_with('{') {
        return None;
    }
    let manifest: Manifest = serde_json::from_str(text).ok()?;
    if manifest.name != package(tool)? {
        return None;
    }
    let entry = match manifest.bin {
        Bin::Single(path) => path,
        Bin::Commands {
            codex,
            claude,
            grok,
        } => match tool {
            Tool::Codex => codex?,
            Tool::Claude => claude?,
            Tool::Grok => grok?,
            _ => return None,
        },
    };
    let candidates: &[&'static str] = match tool {
        Tool::Codex => &["bin/codex.js"],
        Tool::Claude => &[
            "cli.js",
            "bin/claude.exe",
            "bin/claude",
            "bin/claude.js",
            "cli-wrapper.cjs",
        ],
        Tool::Grok => &["bin/grok", "bin/grok.js"],
        _ => return None,
    };
    let name = entry.strip_prefix("./").unwrap_or(&entry);
    let relative = candidates
        .iter()
        .copied()
        .find(|candidate| *candidate == name)?;
    let source = if managed {
        InstallSource::ManagedNpm
    } else {
        InstallSource::Npm
    };
    Some(Entry {
        relative,
        hint: InstallHint {
            source,
            version: manifest.version.filter(|s| display_version(s)),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_the_expected_package_command_and_fixed_entry() {
        for input in [
            r#"{"name":"@openai/codex","bin":"../bin/codex.js"}"#,
            r#"{"name":"@openai/codex","bin":"C:\\bin\\codex.js"}"#,
            r#"{"name":"@openai/codex","bin":{"other":"bin/codex.js"}}"#,
            r#"{"name":"@openai/codex","bin":{"codex":"bin/other.js"}}"#,
            r#"{"name":"@openai/codex","bin":{"codex":"bin/other.js","codex":"bin/codex.js"}}"#,
            r#"{"name":"@other/codex","name":"@openai/codex","bin":"bin/codex.js"}"#,
            r#"{"name":"@other/codex","bin":"bin/codex.js"}"#,
            r#"{"name":"@openai/codex","bin":"bin/codex.js\u0000"}"#,
            r#"{"name":"@openai/codex","bin":"bin/codex.js"} trailing"#,
        ] {
            assert!(parse(Tool::Codex, input.as_bytes(), false).is_none());
        }
        let raw =
            br#"{"name":"@anthropic-ai/claude-code","version":"2.1.353","bin":"./bin/claude.exe"}"#;
        let entry = parse(Tool::Claude, raw, true).unwrap();
        assert_eq!(entry.relative, "bin/claude.exe");
        assert_eq!(entry.hint.version(), Some("2.1.353"));
        assert_eq!(entry.hint.source(), InstallSource::ManagedNpm);
    }

    #[test]
    fn rejects_arrays_even_if_their_positions_match_a_rust_struct() {
        let attempts = [
            r#"["@openai/codex","1.2.3","bin/codex.js"]"#,
            r#"{"name":"@openai/codex","bin":["bin/codex.js",null,null]}"#,
        ];
        assert_eq!(
            attempts.map(|raw| parse(Tool::Codex, raw.as_bytes(), false).is_some()),
            [false, false]
        );
    }

    #[test]
    fn only_release_numbers_can_leave_the_reader() {
        assert!(display_version("0.177.0-beta.1"));
        for text in [
            "latest",
            "1..2",
            "v1.0",
            "1.2.3\n",
            "1.2.3+local",
            "1.2.3-private.0",
            "1.2.3 /private",
            "1234567890.1.2",
        ] {
            assert!(!display_version(text));
        }
        let raw = br#"{"name":"@openai/codex","version":"private-sentinel","bin":"bin/codex.js"}"#;
        let hint = parse(Tool::Codex, raw, false).unwrap().hint;
        assert!(hint.version().is_none());
        assert!(!format!("{hint:?}").contains("private-sentinel"));
    }
}
