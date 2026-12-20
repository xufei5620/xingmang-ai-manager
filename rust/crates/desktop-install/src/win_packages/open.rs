//! Activate the registered application only on an explicit, version-bound click.
//! Use the OS app entry, never a command line, process scan, or window scan.
use super::{
    Tool,
    policy::{self, Registration},
};
use std::{sync::mpsc, time::Duration};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Accepted,
    TimedOut,
    Unconfirmed,
    Failed,
    Cancelled,
    VersionChanged,
    IdentityRejected,
    Elevated,
    BetaOnly,
    Unsupported,
    Missing,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Report {
    pub outcome: Outcome,
    /// True only when Windows returned a positive activation result.
    /// Neither a visible window nor a new process is implied.
    pub accepted: bool,
}

impl Report {
    fn of(outcome: Outcome) -> Self {
        Self {
            outcome,
            accepted: outcome == Outcome::Accepted,
        }
    }

    pub fn message(self) -> &'static str {
        match self.outcome {
            Outcome::Accepted => "Windows 已受理打开请求。",
            Outcome::TimedOut => "等待 Windows 响应超时，应用可能已在打开，请勿重复操作。",
            Outcome::Unconfirmed => "暂时无法确认打开结果，请先检查应用窗口。",
            Outcome::Failed => "Windows 未能打开该应用。",
            Outcome::Cancelled => "已取消打开。",
            Outcome::VersionChanged => "应用版本已变化，请重新检测后再打开。",
            Outcome::IdentityRejected => "无法确认当前用户的应用身份，未打开。",
            Outcome::Elevated => "请以普通用户身份运行星芒后再打开。",
            Outcome::BetaOnly => "仅检测到 Codex 测试版，请从 Windows 开始菜单打开。",
            Outcome::Unsupported => "当前工具或系统不支持此打开方式。",
            Outcome::Missing => "当前用户尚未安装该应用。",
        }
    }
}

struct Entry<A> {
    application: A,
    registration: Registration,
    app_id: String,
}

trait Host {
    type Package;
    type Application;

    fn standard_user(&self) -> bool;
    fn arch(&self) -> Result<&'static str, ()>;
    fn query(&mut self, family: &str) -> Result<Vec<(Registration, Self::Package)>, ()>;
    fn entry(&mut self, package: Self::Package) -> Result<Entry<Self::Application>, ()>;
    fn launch(&mut self, application: Self::Application) -> Outcome;
}

fn authorize<H: Host>(
    host: &mut H,
    tool: Tool,
    confirmed: &str,
    cancel: &dyn Fn() -> bool,
) -> Result<H::Application, Outcome> {
    let expected_id = match tool {
        Tool::CodexDesktop => "OpenAI.Codex_2p2nqsd0c76g0!App",
        Tool::ClaudeDesktop => "Claude_pzs8sxrjxfjjc!Claude",
        _ => return Err(Outcome::Unsupported),
    };
    if cancel() {
        return Err(Outcome::Cancelled);
    }
    if !host.standard_user() {
        return Err(Outcome::Elevated);
    }
    let arch = host.arch().map_err(|_| Outcome::Unsupported)?;
    let mut selected = None;
    let version = policy::select(tool, arch, |family| {
        let mut rows = host.query(family).map_err(|_| policy::UNKNOWN)?;
        // Inventory may show the newest version. Activation must be unambiguous.
        if rows.len() > 1 {
            return Err(policy::UNKNOWN);
        }
        let Some((registration, package)) = rows.pop() else {
            return Ok(vec![]);
        };
        selected = Some((registration.clone(), package));
        Ok(vec![registration])
    })
    .map_err(|_| Outcome::IdentityRejected)?
    .ok_or(Outcome::Missing)?;

    if version != confirmed {
        return Err(Outcome::VersionChanged);
    }
    let (verified, package) = selected.ok_or(Outcome::IdentityRejected)?;
    // Inventory supports beta-only machines, but a confirmed version alone
    // cannot authorize switching channels when two builds have the same version.
    if tool == Tool::CodexDesktop && verified.name == "OpenAI.CodexBeta" {
        return Err(Outcome::BetaOnly);
    }
    let entry = host.entry(package).map_err(|_| Outcome::IdentityRejected)?;
    // The selected entry must still belong to that exact signed registration.
    // A helper in the right family is not the product's main application.
    if entry.registration != verified || entry.app_id != expected_id {
        return Err(Outcome::IdentityRejected);
    }
    Ok(entry.application)
}

fn drive(host: &mut impl Host, tool: Tool, confirmed: &str, cancel: &dyn Fn() -> bool) -> Report {
    Report::of(match authorize(host, tool, confirmed, cancel) {
        Err(outcome) => outcome,
        Ok(_) if cancel() => Outcome::Cancelled,
        Ok(application) => host.launch(application),
    })
}

fn only_entry<T, E>(count: Result<u32, E>, first: impl FnOnce() -> Result<T, E>) -> Result<T, ()> {
    if !matches!(count, Ok(1)) {
        return Err(());
    }
    first().map_err(|_| ())
}

fn await_activation(receive: mpsc::Receiver<Option<bool>>, timeout: Duration) -> Outcome {
    match receive.recv_timeout(timeout) {
        Ok(Some(true)) => Outcome::Accepted,
        Ok(Some(false)) => Outcome::Failed,
        Err(mpsc::RecvTimeoutError::Timeout) => Outcome::TimedOut,
        _ => Outcome::Unconfirmed,
    }
}

/// Run off the UI thread in the tool's installation queue. Pass the version
/// from the confirmed inventory row and invalidate the click via cancel if
/// the request goes stale. Never retry a submitted activation automatically.
#[cfg(windows)]
pub fn open(
    tool: Tool,
    confirmed_version: &str,
    cancel: impl Fn() -> bool + Send + 'static,
) -> Report {
    if confirmed_version.is_empty() || confirmed_version.len() > 23 {
        return Report::of(Outcome::VersionChanged);
    }
    let confirmed = confirmed_version.to_owned();
    let worker = std::thread::Builder::new()
        .name("desktop-open".into())
        .spawn(move || {
            super::native::in_apartment(|| drive(&mut platform::Native, tool, &confirmed, &cancel))
                .unwrap_or_else(|_| Report::of(Outcome::Failed))
        });
    match worker {
        Ok(worker) => worker
            .join()
            .unwrap_or_else(|_| Report::of(Outcome::Unconfirmed)),
        Err(_) => Report::of(Outcome::Failed),
    }
}

#[cfg(windows)]
mod platform {
    use super::super::{hardware_arch, msix_add, native};
    use super::*;
    use windows::ApplicationModel::{Core::AppListEntry, Package};

    pub(super) struct Native;

    impl Host for Native {
        type Package = Package;
        type Application = AppListEntry;

        fn standard_user(&self) -> bool {
            msix_add::standard_user().is_ok()
        }

        fn arch(&self) -> Result<&'static str, ()> {
            hardware_arch().map_err(|_| ())
        }

        fn query(&mut self, family: &str) -> Result<Vec<(Registration, Package)>, ()> {
            native::query_with(family, |registration, package| (registration, package))
                .map_err(|_| ())
        }

        fn entry(&mut self, package: Package) -> Result<Entry<AppListEntry>, ()> {
            let entries = package.GetAppListEntries().map_err(|_| ())?;
            let application = only_entry(entries.Size(), || entries.GetAt(0))?;
            let app_id = application.AppUserModelId().map_err(|_| ())?;
            let owner = application
                .AppInfo()
                .and_then(|info| info.Package())
                .map_err(|_| ())?;
            Ok(Entry {
                application,
                registration: native::registration(&owner).map_err(|_| ())?,
                app_id: String::try_from(app_id).map_err(|_| ())?,
            })
        }

        fn launch(&mut self, application: AppListEntry) -> Outcome {
            let Ok(operation) = application.LaunchAsync() else {
                return Outcome::Failed;
            };
            let (send, receive) = mpsc::sync_channel(1);
            // Failure to observe completion after submission is not a refusal.
            // Leave activation to Windows and never issue a second request.
            if operation
                .when(move |result| {
                    let _ = send.send(result.ok());
                })
                .is_err()
            {
                return Outcome::Unconfirmed;
            }
            await_activation(receive, Duration::from_secs(8))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{BETA, CLAUDE, STABLE, app};
    use super::*;
    use Tool::{ClaudeDesktop, CodexDesktop};
    use std::cell::Cell;

    const VERSION: &str = "26.9.4.0";

    struct Fake {
        family: &'static str,
        standard: bool,
        registered: bool,
        duplicate: bool,
        fail_query: bool,
        corrupt: fn(&mut Registration),
        changed_entry: fn(&mut Entry<u8>),
        queries: Vec<String>,
        launched: Vec<u8>,
        result: Outcome,
    }

    impl Fake {
        fn new(family: &'static str) -> Self {
            Self {
                family,
                standard: true,
                registered: true,
                duplicate: false,
                fail_query: false,
                corrupt: |_| {},
                changed_entry: |_| {},
                queries: Vec::new(),
                launched: Vec::new(),
                result: Outcome::Accepted,
            }
        }
        fn run(&mut self, tool: Tool) -> Report {
            drive(self, tool, VERSION, &|| false)
        }
    }

    impl Host for Fake {
        type Package = Registration;
        type Application = u8;

        fn standard_user(&self) -> bool {
            self.standard
        }
        fn arch(&self) -> Result<&'static str, ()> {
            Ok("x64")
        }
        fn query(&mut self, family: &str) -> Result<Vec<(Registration, Registration)>, ()> {
            self.queries.push(family.into());
            if self.fail_query {
                return Err(());
            }
            if !self.registered || family != self.family {
                return Ok(vec![]);
            }
            let mut item = app(family, "x64", 4);
            (self.corrupt)(&mut item);
            Ok(vec![
                (item.clone(), item);
                if self.duplicate { 2 } else { 1 }
            ])
        }
        fn entry(&mut self, package: Registration) -> Result<Entry<u8>, ()> {
            let suffix = if self.family == CLAUDE {
                "Claude"
            } else {
                "App"
            };
            let mut entry = Entry {
                application: 7,
                registration: package,
                app_id: format!("{}!{suffix}", self.family),
            };
            (self.changed_entry)(&mut entry);
            Ok(entry)
        }
        fn launch(&mut self, application: u8) -> Outcome {
            self.launched.push(application);
            self.result
        }
    }

    #[test]
    fn activates_only_the_verified_entry_once_and_never_claims_a_window() {
        for (tool, family, queried) in [
            (CodexDesktop, STABLE, vec![STABLE]),
            (ClaudeDesktop, CLAUDE, vec![CLAUDE]),
        ] {
            let mut host = Fake::new(family);
            let result = host.run(tool);
            assert_eq!(result.outcome, Outcome::Accepted);
            assert!(result.accepted);
            assert_eq!(result.message(), "Windows 已受理打开请求。");
            assert_eq!(host.queries, queried);
            assert_eq!(host.launched, [7]);
        }
    }

    #[test]
    fn beta_inventory_is_not_consent_to_switch_channels_at_the_same_version() {
        let mut host = Fake::new(BETA);
        assert_eq!(host.run(CodexDesktop).outcome, Outcome::BetaOnly);
        assert_eq!(host.queries, [STABLE, BETA]);
        assert!(host.launched.is_empty());
    }

    #[test]
    fn fails_closed_on_unverified_stable_or_ambiguous_registrations() {
        let corruptions: [fn(&mut Registration); 6] = [
            |r| r.signed = false,
            |r| r.ready = false,
            |r| r.publisher.clear(),
            |r| r.family = BETA.into(),
            |r| r.architecture = "arm64",
            |r| r.installed_path.clear(),
        ];
        for corrupt in corruptions {
            let mut host = Fake::new(STABLE);
            host.corrupt = corrupt;
            assert_eq!(host.run(CodexDesktop).outcome, Outcome::IdentityRejected);
            assert_eq!(host.queries, [STABLE]);
            assert!(host.launched.is_empty());
        }
        let mut host = Fake::new(STABLE);
        host.duplicate = true;
        assert_eq!(host.run(CodexDesktop).outcome, Outcome::IdentityRejected);
        host.fail_query = true;
        assert_eq!(host.run(CodexDesktop).outcome, Outcome::IdentityRejected);
        host.fail_query = false;
        host.registered = false;
        assert_eq!(host.run(CodexDesktop).outcome, Outcome::Missing);
        assert!(host.launched.is_empty());
    }

    #[test]
    fn rejects_sibling_entry_wrong_family_or_a_changed_package_even_at_the_same_version() {
        let changes: [fn(&mut Entry<u8>); 9] = [
            |e| e.app_id = format!("{STABLE}!"),
            |e| e.app_id = format!("{STABLE}!Helper"),
            |e| e.app_id = format!("{STABLE}!app"),
            |e| e.app_id = format!("{STABLE}!App "),
            |e| e.app_id = format!("{BETA}!App"),
            |e| e.app_id.push_str("\0other"),
            |e| e.registration.ready = false,
            |e| e.registration.signed = false,
            |e| e.registration = app(BETA, "x64", 4),
        ];
        for change in changes {
            let mut host = Fake::new(STABLE);
            host.changed_entry = change;
            assert_eq!(host.run(CodexDesktop).outcome, Outcome::IdentityRejected);
            assert!(host.launched.is_empty());
        }
        let mut host = Fake::new(CLAUDE);
        host.changed_entry = |e| e.app_id = format!("{CLAUDE}!App");
        assert_eq!(host.run(ClaudeDesktop).outcome, Outcome::IdentityRejected);
        assert!(host.launched.is_empty());
    }

    #[test]
    fn cancellation_permissions_wrong_version_and_other_tools_never_submit() {
        let mut host = Fake::new(STABLE);
        for tool in xingmang_tool_planner::TOOLS {
            if !matches!(tool, CodexDesktop | ClaudeDesktop) {
                assert_eq!(host.run(tool).outcome, Outcome::Unsupported);
            }
        }
        host.standard = false;
        assert_eq!(host.run(CodexDesktop).outcome, Outcome::Elevated);
        host.standard = true;
        assert_eq!(
            drive(&mut host, CodexDesktop, VERSION, &|| true).outcome,
            Outcome::Cancelled
        );
        assert!(host.queries.is_empty());
        assert_eq!(
            drive(&mut host, CodexDesktop, "26.9.5.0", &|| false).outcome,
            Outcome::VersionChanged
        );
        let checked = Cell::new(false);
        assert_eq!(
            drive(&mut host, CodexDesktop, VERSION, &|| checked.replace(true)).outcome,
            Outcome::Cancelled
        );
        assert!(host.launched.is_empty());
    }

    #[test]
    fn ambiguous_or_unreadable_lists_never_even_fetch_the_first_entry() {
        for count in [Ok(0), Ok(2), Ok(u32::MAX), Err(())] {
            assert!(only_entry::<u8, _>(count, || panic!("read ambiguous entry")).is_err());
        }
        assert_eq!(only_entry(Ok(1), || Ok::<_, ()>(7)), Ok(7));
        assert_eq!(only_entry(Ok(1), || Err::<u8, _>(())), Err(()));
    }

    #[test]
    fn only_a_positive_os_completion_confirms_the_request() {
        for (value, expected) in [
            (Some(true), Outcome::Accepted),
            (Some(false), Outcome::Failed),
            (None, Outcome::Unconfirmed),
        ] {
            let (send, receive) = mpsc::sync_channel(1);
            send.send(value).unwrap();
            assert_eq!(await_activation(receive, Duration::ZERO), expected);
        }
        let (_send, receive) = mpsc::sync_channel(1);
        assert_eq!(await_activation(receive, Duration::ZERO), Outcome::TimedOut);
        let (send, receive) = mpsc::sync_channel(1);
        drop(send);
        assert_eq!(
            await_activation(receive, Duration::ZERO),
            Outcome::Unconfirmed
        );
    }

    #[test]
    fn uncertain_or_failed_handoff_is_never_retried_or_reported_as_accepted() {
        for outcome in [Outcome::TimedOut, Outcome::Unconfirmed, Outcome::Failed] {
            let mut host = Fake::new(STABLE);
            host.result = outcome;
            let result = host.run(CodexDesktop);
            assert_eq!(result.outcome, outcome);
            assert!(!result.accepted);
            assert_eq!(host.launched, [7]);
        }
    }
}
