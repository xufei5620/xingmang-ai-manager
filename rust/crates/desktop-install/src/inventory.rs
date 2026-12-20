//! Inventory for one explicitly selected desktop application. This is not
//! a launch or replacement capability. Never cache a failed query as absence.
use std::sync::atomic::{AtomicBool, Ordering};
use xingmang_tool_planner::Tool;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Installed {
    Registered(String),
    Verified(String),
    Bundle(crate::mac_inventory::App),
    Unsigned(String),
    Missing,
}

type Result<T> = std::result::Result<T, &'static str>;
pub const CANCELLED: &str = "已取消本机应用检测。";
const UNSUPPORTED: &str = "当前系统不支持检测该桌面应用。";

pub use crate::buddy_mac::Edition;

/// Display evidence only. Does not grant permission to run or modify a copy.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BuddyApp {
    pub edition: Edition,
    pub version: String,
    pub running: Option<bool>,
}

pub fn workbuddy(cancel: &AtomicBool) -> Result<Vec<BuddyApp>> {
    with_cancel(cancel, buddy_copies)
}

#[cfg(windows)]
fn buddy_copies() -> Result<Vec<BuddyApp>> {
    use xingmang_distribution::{WorkBuddyEdition as Kind, probe_workbuddy_windows};
    let apps = probe_workbuddy_windows(crate::win_packages::hardware_arch()?)?;
    Ok(apps
        .into_iter()
        .map(|app| BuddyApp {
            edition: match app.edition {
                Kind::Domestic => Edition::Domestic,
                Kind::International => Edition::International,
            },
            version: app.version,
            running: app.running,
        })
        .collect())
}

#[cfg(target_os = "macos")]
fn buddy_copies() -> Result<Vec<BuddyApp>> {
    Ok(crate::buddy_mac::detect()?
        .into_iter()
        .map(|app| BuddyApp {
            edition: app.edition,
            version: app.version,
            running: app.running,
        })
        .collect())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn buddy_copies() -> Result<Vec<BuddyApp>> {
    Err(UNSUPPORTED)
}

fn with_cancel<T>(cancel: &AtomicBool, f: impl FnOnce() -> Result<T>) -> Result<T> {
    if cancel.load(Ordering::Acquire) {
        return Err(CANCELLED);
    }
    let result = f();
    if cancel.load(Ordering::Acquire) {
        return Err(CANCELLED);
    }
    result
}

pub fn probe(tool: Tool, cancel: &AtomicBool) -> Result<Installed> {
    run(tool, cancel, platform)
}

fn run(
    tool: Tool,
    cancel: &AtomicBool,
    detect: impl FnOnce(Tool) -> Result<Installed>,
) -> Result<Installed> {
    with_cancel(cancel, || {
        if !matches!(
            tool,
            Tool::CodexDesktop | Tool::ClaudeDesktop | Tool::AntigravityDesktop
        ) {
            return Err(UNSUPPORTED);
        }
        detect(tool)
    })
}

#[cfg(windows)]
fn platform(tool: Tool) -> Result<Installed> {
    if tool == Tool::AntigravityDesktop {
        let arch = crate::win_packages::hardware_arch()?;
        return Ok(match xingmang_distribution::probe_google_desktop(arch)? {
            Some(item) if item.signed => Installed::Verified(item.version),
            Some(item) => Installed::Unsigned(item.version),
            None => Installed::Missing,
        });
    }
    Ok(crate::win_packages::probe(tool)?.map_or(Installed::Missing, Installed::Registered))
}

#[cfg(target_os = "macos")]
fn platform(tool: Tool) -> Result<Installed> {
    Ok(crate::mac_inventory::detect(tool)?.map_or(Installed::Missing, Installed::Bundle))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn platform(_: Tool) -> Result<Installed> {
    Err(UNSUPPORTED)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn buddy_cancellation_discards_late_result_without_real_probes() {
        let stop = AtomicBool::new(true);
        assert_eq!(workbuddy(&stop), Err(CANCELLED));
        stop.store(false, Ordering::Release);
        let late = with_cancel(&stop, || {
            stop.store(true, Ordering::Release);
            Ok(vec![BuddyApp {
                edition: Edition::Domestic,
                version: "1.2".into(),
                running: None,
            }])
        });
        assert_eq!(late, Err(CANCELLED));
    }
    #[test]
    fn cancel_and_unknown_tools_never_request_inventory() {
        let stop = AtomicBool::new(true);
        let t = Tool::ClaudeDesktop;
        assert_eq!(run(t, &stop, |_| panic!()), Err(CANCELLED));
        stop.store(false, Ordering::Release);
        for other in [Tool::AntigravityCli, Tool::Codex, Tool::WorkBuddy] {
            assert_eq!(run(other, &stop, |_| panic!()), Err(UNSUPPORTED));
        }
        assert_eq!(run(t, &stop, |_| Err("unknown")), Err("unknown"));
        assert_eq!(
            run(t, &stop, |_| {
                stop.store(true, Ordering::Release);
                Ok(Installed::Missing)
            }),
            Err(CANCELLED)
        );
    }
}
