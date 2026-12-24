#![deny(unsafe_code)]

use std::{ffi::OsString, io::Write, process::ExitCode};

#[cfg(any(windows, test))]
mod policy;
#[cfg(windows)]
mod win_packages;

#[cfg(windows)]
use win_packages::probe;

type Version = [u16; 4];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Tool {
    Codex,
    Claude,
}

fn parse_tool(mut args: impl Iterator<Item = OsString>) -> Option<Tool> {
    let name = args.next()?;
    match (name.to_str(), args.next()) {
        (Some("codex"), None) => Some(Tool::Codex),
        (Some("claude"), None) => Some(Tool::Claude),
        _ => None,
    }
}

#[cfg(not(windows))]
fn probe(_tool: Tool) -> Result<Option<Version>, &'static str> {
    Err("仅 Windows 支持查询当前用户的应用包。")
}

fn dotted([major, minor, build, revision]: Version) -> String {
    format!("{major}.{minor}.{build}.{revision}")
}

fn snapshot(tool: Tool, version: Option<Version>) -> String {
    // The only interpolated values are fixed names and four unsigned numbers.
    // No package strings or command-line input can become part of the JSON.
    let name = match tool {
        Tool::Codex => "codex",
        Tool::Claude => "claude",
    };
    let value = match version {
        Some(numbers) => format!("\"{}\"", dotted(numbers)),
        None => "null".to_owned(),
    };
    format!("{{\"schema\":1,\"tool\":\"{name}\",\"version\":{value}}}")
}

fn main() -> ExitCode {
    let Some(tool) = parse_tool(std::env::args_os().skip(1)) else {
        eprintln!("请只指定一个检测目标 codex 或 claude。");
        return ExitCode::from(64);
    };
    match probe(tool) {
        Ok(version) => {
            let mut out = std::io::stdout().lock();
            if writeln!(out, "{}", snapshot(tool, version))
                .and_then(|_| out.flush())
                .is_err()
            {
                return ExitCode::from(2);
            }
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("{message}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_one_exact_tool_name() {
        let parse = |args: &[&str]| parse_tool(args.iter().map(OsString::from));
        assert_eq!(parse(&["codex"]), Some(Tool::Codex));
        assert_eq!(parse(&["claude"]), Some(Tool::Claude));
        for invalid in [
            &[][..],
            &[""],
            &["Codex"],
            &["claude "],
            &["--help"],
            &["codex", "claude"],
            &["claude", ""],
        ] {
            assert_eq!(parse(invalid), None);
        }
    }

    #[test]
    fn schema_has_exactly_the_required_fields() {
        assert_eq!(
            snapshot(Tool::Codex, Some([1, 2, 3, 4])),
            r#"{"schema":1,"tool":"codex","version":"1.2.3.4"}"#
        );
        assert_eq!(
            snapshot(Tool::Claude, Some([65535, 0, 1, 99])),
            r#"{"schema":1,"tool":"claude","version":"65535.0.1.99"}"#
        );
        assert_eq!(
            snapshot(Tool::Claude, None),
            r#"{"schema":1,"tool":"claude","version":null}"#
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn unsupported_system_does_not_claim_absence() {
        assert!(probe(Tool::Codex).is_err());
        assert!(probe(Tool::Claude).is_err());
    }
}
