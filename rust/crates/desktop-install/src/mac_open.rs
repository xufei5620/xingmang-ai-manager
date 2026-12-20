//! One explicit, version-bound click under the installation lock. An inventory
//! result is only display evidence. Never accept an app path or launch arguments.
use crate::{
    desktop_macos::{BundleEvidence, mac_target, verify_evidence},
    mac_inventory::{Root, personal},
};
use std::path::{Path, PathBuf};
use xingmang_distribution::desktop_sources::Identity;
use xingmang_tool_planner::Tool;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Accepted,
    Front,
    Failed,
    Cancelled,
    VersionChanged,
    IdentityRejected,
    Ambiguous,
    Elevated,
    Unsupported,
    Missing,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Report {
    pub outcome: Outcome,
    /// The system accepted the request. The window may not be visible yet.
    pub accepted: bool,
}

impl Report {
    pub fn message(self) -> &'static str {
        match self.outcome {
            Outcome::Accepted => "macOS 已受理打开请求。",
            Outcome::Front => "已请求 macOS 将正在运行的应用移到前台。",
            Outcome::Failed => "macOS 未能受理打开请求，请检查应用窗口。",
            Outcome::Cancelled => "已取消打开。",
            Outcome::VersionChanged => "应用版本已变化，请重新检测后再打开。",
            Outcome::IdentityRejected => "无法确认应用路径、签名或兼容性，未打开。",
            Outcome::Ambiguous => "检测到多个应用副本或不同的运行位置，未打开。",
            Outcome::Elevated => "请以普通用户身份运行星芒后再打开。",
            Outcome::Unsupported => "当前工具或系统不支持此打开方式。",
            Outcome::Missing => "未找到已安装的应用，请重新检测。",
        }
    }
}

// Keep the original directory open until after handoff, so even a replacement
// with the same release and publisher cannot reuse its inode during validation.
struct Candidate<P> {
    path: PathBuf,
    stamp: (u64, u64, i64, i64),
    _pin: P,
}

struct Verified<P> {
    selected: Candidate<P>,
    identifier: &'static str,
    names: [Option<&'static str>; 2],
    home: String,
    uid: u32,
}

type Recheck<'a> = &'a dyn Fn() -> Result<(), Outcome>;

trait Host {
    type Pin;

    fn user(&self) -> Result<u32, Outcome>;
    fn machine(&self) -> Result<(&'static str, String, String), Outcome>;
    fn locate(
        &self,
        root: Root<'_>,
        name: &'static str,
        uid: u32,
    ) -> Result<Option<Candidate<Self::Pin>>, Outcome>;
    fn inspect(&mut self, tool: Tool, path: &Path, os: &str) -> Result<BundleEvidence, Outcome>;
    fn submit(&self, path: &Path, identifier: &str, recheck: Recheck<'_>) -> Outcome;
}

// Inventory can prefer a healthy copy. Opening requires every competing
// location to be absent, including the other historical Codex name.
fn unique<H: Host>(
    host: &H,
    uid: u32,
    home: &str,
    names: [Option<&'static str>; 2],
) -> Result<Candidate<H::Pin>, Outcome> {
    let personal = personal(Some(home)).map_err(|_| Outcome::IdentityRejected)?;
    let mut found = None;
    for root in [Root::System, personal] {
        let parent = match root {
            Root::System => PathBuf::from("/Applications"),
            Root::Personal(_) => PathBuf::from(home).join("Applications"),
        };
        for name in names.into_iter().flatten() {
            if let Some(candidate) = host.locate(root, name, uid)? {
                if candidate.path.as_os_str() != parent.join(name).as_os_str() {
                    return Err(Outcome::IdentityRejected);
                }
                if found.replace(candidate).is_some() {
                    return Err(Outcome::Ambiguous);
                }
            }
        }
    }
    found.ok_or(Outcome::Missing)
}

fn valid_version(version: &str) -> bool {
    version.len() <= 29
        && version.split('.').count() == 3
        && version
            .split('.')
            .all(|part| (1..=9).contains(&part.len()) && part.bytes().all(|c| c.is_ascii_digit()))
        && version.bytes().any(|c| matches!(c, b'1'..=b'9'))
}

fn authorize<H: Host>(
    host: &mut H,
    tool: Tool,
    confirmed: &str,
    cancel: &dyn Fn() -> bool,
) -> Result<Verified<H::Pin>, Outcome> {
    if !matches!(tool, Tool::CodexDesktop | Tool::ClaudeDesktop) {
        return Err(Outcome::Unsupported);
    }
    if !valid_version(confirmed) {
        return Err(Outcome::VersionChanged);
    }
    if cancel() {
        return Err(Outcome::Cancelled);
    }
    let uid = host.user()?;
    let (arch, os, home) = host.machine()?;
    let target = mac_target(tool, "macos", arch).ok_or(Outcome::Unsupported)?;
    let Identity::MacBundle {
        bundle, identifier, ..
    } = target.identity()
    else {
        return Err(Outcome::Unsupported);
    };
    let names = [
        (tool == Tool::CodexDesktop).then_some("Codex.app"),
        Some(bundle),
    ];
    let selected = unique(host, uid, &home, names)?;
    let proof = host.inspect(tool, &selected.path, &os)?;
    if proof.version != confirmed {
        return Err(Outcome::VersionChanged);
    }
    verify_evidence(target, arch, &proof, confirmed).map_err(|_| Outcome::IdentityRejected)?;
    Ok(Verified {
        selected,
        identifier,
        names,
        home,
        uid,
    })
}

fn drive(host: &mut impl Host, tool: Tool, confirmed: &str, cancel: &dyn Fn() -> bool) -> Report {
    let outcome = match authorize(host, tool, confirmed, cancel) {
        Err(reason) => reason,
        Ok(_) if cancel() => Outcome::Cancelled,
        Ok(app) => host.submit(&app.selected.path, app.identifier, &|| {
            // Rewalk both roots after Gatekeeper and the Launch Services
            // queries, retaining the original directory up to submission.
            if host.user()? != app.uid {
                return Err(Outcome::Elevated);
            }
            let current = unique(host, app.uid, &app.home, app.names)?;
            if current.path != app.selected.path || current.stamp != app.selected.stamp {
                return Err(Outcome::IdentityRejected);
            }
            if cancel() {
                return Err(Outcome::Cancelled);
            }
            Ok(())
        }),
    };
    Report {
        outcome,
        accepted: matches!(outcome, Outcome::Accepted | Outcome::Front),
    }
}

// Keep the exact NSRunningApplication object. Do not resolve by name, reopen
// if it exits, or retry a rejected foreground request as a new launch.
fn dispatch<A>(
    path: &Path,
    mut registrations: impl Iterator<Item = Option<PathBuf>>,
    mut running: impl Iterator<Item = (Option<PathBuf>, A)>,
    recheck: Recheck<'_>,
    launch: impl FnOnce() -> bool,
    activate: impl FnOnce(A) -> bool,
) -> Outcome {
    if registrations
        .next()
        .is_some_and(|url| url.as_deref() != Some(path))
        || registrations.next().is_some()
    {
        return Outcome::Ambiguous;
    }
    let app = match running.next() {
        None => None,
        Some((url, app)) if url.as_deref() == Some(path) && running.next().is_none() => Some(app),
        _ => return Outcome::Ambiguous,
    };
    if let Err(reason) = recheck() {
        return reason;
    }
    match app {
        Some(app) => {
            if activate(app) {
                Outcome::Front
            } else {
                Outcome::Failed
            }
        }
        None => {
            if launch() {
                Outcome::Accepted
            } else {
                Outcome::Failed
            }
        }
    }
}

/// Only call on a worker for a confirmed click, with the installation lock
/// held. The callback must reject stale or revoked authorization as well as
/// cancellation. No automatic post-install launch or fallback is performed.
#[cfg(target_os = "macos")]
pub fn open(tool: Tool, confirmed_version: &str, cancel: impl Fn() -> bool) -> Report {
    drive(&mut native::Native, tool, confirmed_version, &cancel)
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use crate::{mac_bundle, mac_inventory};
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
    use objc2_foundation::{NSString, NSURL};
    use rustix::process::{getegid, geteuid, getgid, getuid};
    use std::fs::File;
    use std::os::unix::fs::MetadataExt;

    pub(super) struct Native;

    fn local_path(url: &NSURL) -> Option<PathBuf> {
        if !url.isFileURL()
            || url.host().is_some_and(|host| {
                let host = host.to_string();
                !host.is_empty() && !host.eq_ignore_ascii_case("localhost")
            })
        {
            return None;
        }
        url.to_file_path()
    }

    impl Host for Native {
        type Pin = File;

        fn user(&self) -> Result<u32, Outcome> {
            let uid = geteuid();
            if uid.is_root() || getuid() != uid || getgid() != getegid() {
                return Err(Outcome::Elevated);
            }
            Ok(uid.as_raw())
        }

        fn machine(&self) -> Result<(&'static str, String, String), Outcome> {
            let (arch, os) = mac_bundle::machine().map_err(|_| Outcome::Unsupported)?;
            let home = std::env::var("HOME").map_err(|_| Outcome::IdentityRejected)?;
            Ok((arch, os, home))
        }

        fn locate(
            &self,
            root: Root<'_>,
            name: &'static str,
            uid: u32,
        ) -> Result<Option<Candidate<File>>, Outcome> {
            let Some((path, dir)) =
                mac_inventory::locate(root, name, uid).map_err(|_| Outcome::IdentityRejected)?
            else {
                return Ok(None);
            };
            let meta = dir.metadata().map_err(|_| Outcome::IdentityRejected)?;
            Ok(Some(Candidate {
                path,
                stamp: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
                _pin: dir,
            }))
        }

        fn inspect(
            &mut self,
            tool: Tool,
            path: &Path,
            os: &str,
        ) -> Result<BundleEvidence, Outcome> {
            mac_bundle::inspect_installed(tool, path, os).map_err(|_| Outcome::IdentityRejected)
        }

        fn submit(&self, path: &Path, identifier: &str, recheck: Recheck<'_>) -> Outcome {
            let id = NSString::from_str(identifier);
            let workspace = NSWorkspace::sharedWorkspace();
            let urls = workspace.URLsForApplicationsWithBundleIdentifier(&id);
            let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&id);
            let running = apps.iter().map(|app| {
                // A process that exited during lookup must not turn this
                // foreground request into a new launch.
                let url = if app.isTerminated() {
                    None
                } else {
                    app.bundleURL().as_deref().and_then(local_path)
                };
                (url, app)
            });
            dispatch(
                path,
                urls.iter().map(|url| local_path(&url)),
                running,
                recheck,
                || {
                    let Some(text) = path.to_str() else {
                        return false;
                    };
                    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(text), true);
                    local_path(&url).as_deref() == Some(path) && workspace.openURL(&url)
                },
                |app| {
                    !app.isTerminated()
                        && app
                            .activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows)
                },
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Tool::{ClaudeDesktop, CodexDesktop};
    use std::cell::Cell;

    const VERSION: &str = "26.9.4";
    const HOME: &str = "/Users/阿明";

    struct Fake {
        tool: Tool,
        user: bool,
        candidates: Vec<(bool, &'static str)>,
        inspected: bool,
        replace: bool,
        duplicate_late: bool,
        bad_path: bool,
        proof: BundleEvidence,
        registered: Vec<Option<PathBuf>>,
        running: Vec<Option<PathBuf>>,
        accepted: bool,
        launches: Cell<u8>,
        activations: Cell<u8>,
    }

    impl Fake {
        fn new(tool: Tool, personal: bool, name: &'static str) -> Self {
            let Identity::MacBundle {
                bundle,
                team,
                identifier,
                ..
            } = mac_target(tool, "macos", "arm64").unwrap().identity()
            else {
                unreachable!()
            };
            Self {
                tool,
                user: true,
                candidates: vec![(personal, name)],
                inspected: false,
                replace: false,
                duplicate_late: false,
                bad_path: false,
                proof: BundleEvidence {
                    bundle: bundle.into(),
                    identifier: identifier.into(),
                    team: team.into(),
                    version: VERSION.into(),
                    arch: "arm64".into(),
                    codesign_ok: true,
                    gatekeeper_ok: true,
                    plain_bundle: true,
                    minimum_os_met: true,
                },
                registered: vec![],
                running: vec![],
                accepted: true,
                launches: Cell::new(0),
                activations: Cell::new(0),
            }
        }

        fn codex() -> Self {
            Self::new(CodexDesktop, false, "Codex.app")
        }

        fn run(&mut self) -> Report {
            let tool = self.tool;
            drive(self, tool, VERSION, &|| false)
        }

        fn calls(&self) -> (u8, u8) {
            (self.launches.get(), self.activations.get())
        }
    }

    impl Host for Fake {
        type Pin = ();

        fn user(&self) -> Result<u32, Outcome> {
            self.user.then_some(501).ok_or(Outcome::Elevated)
        }

        fn machine(&self) -> Result<(&'static str, String, String), Outcome> {
            Ok(("arm64", "15.1".into(), HOME.into()))
        }

        fn locate(
            &self,
            root: Root<'_>,
            name: &'static str,
            uid: u32,
        ) -> Result<Option<Candidate<()>>, Outcome> {
            assert_eq!(uid, 501);
            let personal = matches!(root, Root::Personal("阿明"));
            if !self.candidates.contains(&(personal, name)) {
                return Ok(None);
            }
            let path = if self.bad_path {
                PathBuf::from("/tmp").join(name)
            } else if personal {
                PathBuf::from(HOME).join("Applications").join(name)
            } else {
                PathBuf::from("/Applications").join(name)
            };
            Ok(Some(Candidate {
                path,
                stamp: (1, 2 + u64::from(self.replace && self.inspected), 3, 4),
                _pin: (),
            }))
        }

        fn inspect(&mut self, tool: Tool, _: &Path, os: &str) -> Result<BundleEvidence, Outcome> {
            assert_eq!((tool, os), (self.tool, "15.1"));
            self.inspected = true;
            if self.duplicate_late {
                self.candidates.push((true, "Codex.app"));
            }
            Ok(self.proof.clone())
        }

        fn submit(&self, path: &Path, identifier: &str, recheck: Recheck<'_>) -> Outcome {
            assert_eq!(identifier, self.proof.identifier);
            dispatch(
                path,
                self.registered.iter().cloned(),
                self.running.iter().cloned().map(|url| (url, ())),
                recheck,
                || {
                    self.launches.set(self.launches.get() + 1);
                    self.accepted
                },
                |()| {
                    self.activations.set(self.activations.get() + 1);
                    self.accepted
                },
            )
        }
    }

    #[test]
    fn opens_only_a_unique_verified_copy_or_activates_its_existing_instance() {
        for (tool, name) in [
            (CodexDesktop, "Codex.app"),
            (CodexDesktop, "ChatGPT.app"),
            (ClaudeDesktop, "Claude.app"),
        ] {
            let mut idle = Fake::new(tool, false, name);
            let report = idle.run();
            assert!(report.accepted);
            assert_eq!(report.outcome, Outcome::Accepted);
            assert_eq!(report.message(), "macOS 已受理打开请求。");
            assert_eq!(idle.calls(), (1, 0));

            let mut running = Fake::new(tool, true, name);
            let path = PathBuf::from(HOME).join("Applications").join(name);
            running.registered.push(Some(path.clone()));
            running.running.push(Some(path));
            let report = running.run();
            assert!(report.accepted);
            assert_eq!(report.outcome, Outcome::Front);
            assert_eq!(running.calls(), (0, 1));
        }
    }

    #[test]
    fn rejects_bad_signatures_other_apps_and_incompatible_or_changed_versions() {
        let corruptions: [fn(&mut BundleEvidence); 8] = [
            |p| p.codesign_ok = false,
            |p| p.gatekeeper_ok = false,
            |p| p.team.clear(),
            |p| p.identifier = "com.openai.chat".into(),
            |p| p.bundle = "Claude.app".into(),
            |p| p.arch = "x64".into(),
            |p| p.minimum_os_met = false,
            |p| p.plain_bundle = false,
        ];
        for corrupt in corruptions {
            let mut host = Fake::codex();
            corrupt(&mut host.proof);
            assert_eq!(host.run().outcome, Outcome::IdentityRejected);
            assert_eq!(host.calls(), (0, 0));
        }
        let mut host = Fake::codex();
        host.proof.version.push('1');
        assert_eq!(host.run().outcome, Outcome::VersionChanged);
        assert_eq!(host.calls(), (0, 0));
    }

    #[test]
    fn rejects_multiple_paths_replacement_and_new_copies_during_verification() {
        let mut host = Fake::codex();
        host.candidates.clear();
        assert_eq!(host.run().outcome, Outcome::Missing);
        host.candidates
            .extend([(false, "Codex.app"), (false, "ChatGPT.app")]);
        assert_eq!(host.run().outcome, Outcome::Ambiguous);
        assert!(!host.inspected);
        host.candidates.pop();
        host.bad_path = true;
        assert_eq!(host.run().outcome, Outcome::IdentityRejected);
        host.bad_path = false;
        host.replace = true;
        assert_eq!(host.run().outcome, Outcome::IdentityRejected);
        host.replace = false;
        host.duplicate_late = true;
        assert_eq!(host.run().outcome, Outcome::Ambiguous);
        assert_eq!(host.calls(), (0, 0));
    }

    #[test]
    fn rejects_non_file_foreign_or_ambiguous_registrations_and_instances() {
        let good = Some(PathBuf::from("/Applications").join("Codex.app"));
        for bad in [
            vec![None],
            vec![Some(PathBuf::from("/Volumes/Other/Codex.app"))],
            vec![good.clone(), good.clone()],
            vec![good.clone(), None],
        ] {
            let mut host = Fake::codex();
            host.registered = bad.clone();
            assert!(!host.run().accepted);
            host.registered.clear();
            host.running = bad;
            assert!(!host.run().accepted);
            assert_eq!(host.calls(), (0, 0));
        }
    }

    #[test]
    fn invalid_tools_permissions_and_stale_clicks_do_not_submit() {
        let mut host = Fake::codex();
        for tool in xingmang_tool_planner::TOOLS {
            if !matches!(tool, CodexDesktop | ClaudeDesktop) {
                assert_eq!(
                    drive(&mut host, tool, VERSION, &|| false).outcome,
                    Outcome::Unsupported
                );
            }
        }
        for invalid in [
            "",
            "0.0.0",
            "1.2",
            "1.2.3.4",
            "1.2.3 ",
            "1.2.x",
            "1234567890.2.3",
        ] {
            assert_eq!(
                drive(&mut host, CodexDesktop, invalid, &|| false).outcome,
                Outcome::VersionChanged
            );
        }
        host.user = false;
        assert_eq!(host.run().outcome, Outcome::Elevated);
        host.user = true;
        assert_eq!(
            drive(&mut host, CodexDesktop, VERSION, &|| true).outcome,
            Outcome::Cancelled
        );
        assert!(!host.inspected);
        let checked = Cell::new(false);
        let report = drive(&mut host, CodexDesktop, VERSION, &|| checked.replace(true));
        assert_eq!(report.outcome, Outcome::Cancelled);
        let checks = Cell::new(0);
        let report = drive(&mut host, CodexDesktop, VERSION, &|| {
            checks.set(checks.get() + 1);
            checks.get() == 3
        });
        assert_eq!(report.outcome, Outcome::Cancelled);
        assert_eq!(checks.get(), 3);
        assert_eq!(host.calls(), (0, 0));
    }

    #[test]
    fn a_failed_activation_never_falls_back_to_launch_or_retries() {
        for active in [false, true] {
            let mut host = Fake::codex();
            host.accepted = false;
            if active {
                host.running
                    .push(Some(PathBuf::from("/Applications").join("Codex.app")));
            }
            let report = host.run();
            assert!(!report.accepted);
            assert_eq!(report.outcome, Outcome::Failed);
            assert_eq!(host.calls(), if active { (0, 1) } else { (1, 0) });
        }
    }
}
