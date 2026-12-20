//! Only the display facts have a wire representation. There is deliberately
//! no Serialize implementation on Detection, and no paths, operations, app
//! recommendations, account data or arbitrary diagnostic strings on disk.
use super::{Detection, Evidence, InstallHint, InstallSource, RUNTIMES, Runtime, TOOLS, Tool, npm};
use crate::{Platform, current_platform};
use serde::{Deserialize, Serialize};

pub const DETECTION_CACHE_LIMIT: usize = 512 * 1024;
const SCHEMA: u8 = 1;
const MAX_DATE_MS: u64 = 8_640_000_000_000_000;

// Include stable names as well as fixed cardinalities: a change to the tool
// order must not silently give one tool the previous tool's cached evidence.
type ToolRow<'a> = (&'a str, &'a str, Option<&'a str>, Option<&'a str>);
type RuntimeRow<'a> = (&'a str, &'a str);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document<'a> {
    schema: u8,
    os: &'a str,
    arch: &'a str,
    saved_at_ms: u64,
    tools: [ToolRow<'a>; TOOLS.len()],
    runtimes: [RuntimeRow<'a>; RUNTIMES.len()],
}

fn tool_id(tool: Tool) -> &'static str {
    match tool {
        Tool::Claude => "claude",
        Tool::ClaudeDesktop => "claude-desktop",
        Tool::Codex => "codex",
        Tool::CodexDesktop => "codex-desktop",
        Tool::AntigravityCli => "agy",
        Tool::AntigravityDesktop => "antigravity",
        Tool::Grok => "grok",
        Tool::WorkBuddy => "workbuddy",
    }
}

fn runtime_id(runtime: Runtime) -> &'static str {
    match runtime {
        Runtime::Node => "node",
        Runtime::Npm => "npm",
        Runtime::Git => "git",
        Runtime::Python => "python",
    }
}

fn evidence_id(status: Evidence) -> &'static str {
    match status {
        Evidence::Found => "found",
        Evidence::NotDetected => "not-detected",
        Evidence::Unconfirmed => "unconfirmed",
    }
}

fn evidence(id: &str) -> Option<Evidence> {
    [
        Evidence::Found,
        Evidence::NotDetected,
        Evidence::Unconfirmed,
    ]
    .into_iter()
    .find(|&e| evidence_id(e) == id)
}

fn source_id(source: InstallSource) -> &'static str {
    use InstallSource::*;
    match source {
        ManagedNpm => "managed-npm",
        Npm => "npm",
        ManagedNative => "managed-native",
        NativeDirectory => "native-directory",
        SearchPath => "search-path",
    }
}

fn source(id: &str) -> Option<InstallSource> {
    use InstallSource::*;
    [ManagedNpm, Npm, ManagedNative, NativeDirectory, SearchPath]
        .into_iter()
        .find(|&s| source_id(s) == id)
}

fn valid_tool(tool: Tool, state: Evidence, hint: Option<&InstallHint>, platform: Platform) -> bool {
    use InstallSource::*;
    if !tool.visible(platform, std::env::consts::ARCH) {
        return state == Evidence::Unconfirmed && hint.is_none();
    }
    let Some(hint) = hint else { return true };
    if state != Evidence::Found {
        return false;
    }
    match hint.source {
        ManagedNpm | Npm => {
            (matches!(tool, Tool::Claude | Tool::Codex)
                || tool == Tool::Grok && platform != Platform::Windows)
                && hint.version().is_none_or(npm::display_version)
        }
        ManagedNative => {
            tool == Tool::Grok && platform == Platform::Windows && hint.version.is_none()
        }
        NativeDirectory | SearchPath => {
            matches!(
                tool,
                Tool::Claude | Tool::Codex | Tool::Grok | Tool::AntigravityCli
            ) && hint.version.is_none()
        }
    }
}

/// 上次检测的展示副本。消费包装后仍保留旧结果标记。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CachedDetection {
    snapshot: Detection,
    saved_at_ms: u64,
}

impl CachedDetection {
    pub fn snapshot(&self) -> &Detection {
        &self.snapshot
    }

    pub fn saved_at_ms(&self) -> u64 {
        self.saved_at_ms
    }

    pub fn into_snapshot(self) -> Detection {
        self.snapshot
    }
}

impl Detection {
    pub fn is_cached(&self) -> bool {
        self.cached
    }

    /// 由宿主按完成顺序保存本轮结果。时间使用 Unix 毫秒。
    pub fn encode_cache(&self, saved_at_ms: u64) -> Option<Vec<u8>> {
        let platform = current_platform()?;
        if self.cached
            || !(1..=MAX_DATE_MS).contains(&saved_at_ms)
            || !TOOLS
                .into_iter()
                .all(|t| valid_tool(t, self.tool(t), self.tool_hint(t), platform))
        {
            return None;
        }
        let doc = Document {
            schema: SCHEMA,
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            saved_at_ms,
            tools: TOOLS.map(|tool| {
                let hint = self.tool_hint(tool);
                (
                    tool_id(tool),
                    evidence_id(self.tool(tool)),
                    hint.map(|h| source_id(h.source)),
                    hint.and_then(InstallHint::version),
                )
            }),
            runtimes: RUNTIMES.map(|r| (runtime_id(r), evidence_id(self.runtime(r)))),
        };
        let bytes = serde_json::to_vec(&doc).ok()?;
        (bytes.len() <= DETECTION_CACHE_LIMIT).then_some(bytes)
    }

    /// 与原版相同，跨应用版本和长时间未使用后仍可展示旧事实。磁盘内容永不进入
    /// 本次运行的复用窗口。读取时先由宿主按 DETECTION_CACHE_LIMIT 限制文件大小。
    pub fn decode_cache(bytes: &[u8], now_ms: u64) -> Option<CachedDetection> {
        let platform = current_platform()?;
        if bytes.len() > DETECTION_CACHE_LIMIT || !bytes.trim_ascii_start().starts_with(b"{") {
            return None;
        }
        let doc: Document<'_> = serde_json::from_slice(bytes).ok()?;
        if doc.schema != SCHEMA
            || doc.os != std::env::consts::OS
            || doc.arch != std::env::consts::ARCH
            || !(1..=MAX_DATE_MS).contains(&doc.saved_at_ms)
            || doc.saved_at_ms > now_ms
        {
            return None;
        }
        let mut snapshot = Detection {
            cached: true,
            ..Detection::default()
        };
        for (tool, (id, state, origin, version)) in TOOLS.into_iter().zip(doc.tools) {
            if id != tool_id(tool) {
                return None;
            }
            let status = evidence(state)?;
            let hint = match origin {
                Some(id) => Some(InstallHint {
                    source: source(id)?,
                    version: version.map(str::to_owned),
                }),
                None if version.is_none() => None,
                None => return None,
            };
            if !valid_tool(tool, status, hint.as_ref(), platform) {
                return None;
            }
            snapshot.tools[tool as usize] = status;
            snapshot.tool_hints[tool as usize] = hint;
        }
        for (runtime, (id, state)) in RUNTIMES.into_iter().zip(doc.runtimes) {
            if id != runtime_id(runtime) {
                return None;
            }
            snapshot.runtimes[runtime as usize] = evidence(state)?;
        }
        Some(CachedDetection {
            snapshot,
            saved_at_ms: doc.saved_at_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const NOW: u64 = 1_800_000_000_000;

    fn live() -> Detection {
        let mut scan = Detection::default();
        scan.runtimes[Runtime::Node as usize] = Evidence::Found;
        scan.runtimes[Runtime::Npm as usize] = Evidence::NotDetected;
        scan.tools[Tool::Claude as usize] = Evidence::Found;
        scan.tool_hints[Tool::Claude as usize] =
            Some(InstallHint::location(InstallSource::NativeDirectory));
        scan.tools[Tool::Codex as usize] = Evidence::Found;
        scan.tool_hints[Tool::Codex as usize] = Some(InstallHint {
            source: InstallSource::ManagedNpm,
            version: Some("0.179.0-beta.1".into()),
        });
        scan
    }

    fn document() -> Value {
        serde_json::from_slice(&live().encode_cache(NOW).unwrap()).unwrap()
    }

    fn rejected(value: Value) {
        assert!(Detection::decode_cache(&serde_json::to_vec(&value).unwrap(), NOW).is_none());
    }

    #[test]
    fn even_a_just_saved_copy_is_display_only_and_cannot_be_saved_as_new() {
        let scan = live();
        assert!(!scan.is_cached());
        let saved = scan.encode_cache(NOW).unwrap();
        for now in [NOW, NOW + 365 * 86_400_000] {
            let decoded = Detection::decode_cache(&saved, now).unwrap();
            assert_eq!(decoded.saved_at_ms(), NOW);
            assert!(decoded.snapshot().is_cached());
            let copy = decoded.into_snapshot();
            for tool in TOOLS {
                assert_eq!(copy.tool(tool), scan.tool(tool));
                assert_eq!(copy.tool_hint(tool), scan.tool_hint(tool));
            }
            for runtime in RUNTIMES {
                assert_eq!(copy.runtime(runtime), scan.runtime(runtime));
            }
            assert!(copy.is_cached());
            assert!(copy.encode_cache(now).is_none());
        }
    }

    #[test]
    fn document_is_bounded_and_rejects_other_platforms_and_unrecognized_fields() {
        let saved = live().encode_cache(NOW).unwrap();
        let mut padded = saved.clone();
        padded.resize(DETECTION_CACHE_LIMIT, b' ');
        assert!(Detection::decode_cache(&padded, NOW).is_some());
        padded.push(b' ');
        assert!(Detection::decode_cache(&padded, NOW).is_none());
        assert!(Detection::decode_cache(&saved[..saved.len() - 1], NOW).is_none());
        assert!(Detection::decode_cache(b"\xff", NOW).is_none());
        assert!(Detection::decode_cache(&saved, NOW - 1).is_none());
        assert!(live().encode_cache(0).is_none());
        assert!(live().encode_cache(MAX_DATE_MS + 1).is_none());
        let duplicate = String::from_utf8(saved)
            .unwrap()
            .replacen('{', r#"{"schema":1,"#, 1);
        assert!(Detection::decode_cache(duplicate.as_bytes(), NOW).is_none());
        for (key, value) in [
            ("schema", json!(2)),
            ("os", json!("other-os")),
            ("arch", json!("other-arch")),
            ("saved_at_ms", json!(0)),
            ("saved_at_ms", json!(NOW + 1)),
            ("saved_at_ms", json!(1.5)),
            ("recommended", json!("1.0.0")),
            ("account", json!({"email":"private@example.invalid"})),
            ("path", json!(r"C:\private")),
            ("canLaunch", json!(true)),
        ] {
            let mut doc = document();
            doc[key] = value;
            rejected(doc);
        }
        let doc = document();
        rejected(json!([
            doc["schema"],
            doc["os"],
            doc["arch"],
            doc["saved_at_ms"],
            doc["tools"],
            doc["runtimes"]
        ]));
    }

    #[test]
    fn rejects_duplicate_or_missing_tools_and_invalid_source_version_pairs() {
        let mut missing = document();
        missing["tools"].as_array_mut().unwrap().pop();
        rejected(missing);
        let mut extra = document();
        extra["runtimes"]
            .as_array_mut()
            .unwrap()
            .push(json!(["extra", "found"]));
        rejected(extra);
        for row in [
            json!(["claude", "found", null, null]),
            json!(["codex", "unknown", null, null]),
            json!(["codex", "not-detected", "npm", null]),
            json!(["codex", "found", "managed-native", null]),
            json!(["codex", "found", "unknown", null]),
            json!(["codex", "found", "npm", "0.1.2 /private"]),
            json!(["codex", "found", "npm", "1.2.3\n"]),
            json!(["codex", "found", "search-path", "1.2.3"]),
            json!(["codex", "found", null, "1.2.3"]),
            json!(["codex","found","npm","1.2.3",{"path":"/private"}]),
        ] {
            let mut doc = document();
            doc["tools"][Tool::Codex as usize] = row;
            rejected(doc);
        }
        let mut desktop = document();
        desktop["tools"][Tool::CodexDesktop as usize] =
            json!(["codex-desktop", "found", "npm", "1.2.3"]);
        rejected(desktop);
        let mut runtime = document();
        runtime["runtimes"][Runtime::Git as usize] = json!(["npm", "found"]);
        rejected(runtime);
        let mut unsafe_hint = live();
        unsafe_hint.tool_hints[Tool::Codex as usize]
            .as_mut()
            .unwrap()
            .version = Some("private@example.invalid".into());
        assert!(unsafe_hint.encode_cache(NOW).is_none());
    }
}
