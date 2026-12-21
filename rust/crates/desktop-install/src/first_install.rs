//! First install only, behind a separate, explicit user confirmation.
//! Verification never authorizes an update, launch, shutdown or configuration change.
use crate::{
    inventory::{self, Installed},
    official::{self, Receipt, Stage},
    preview,
};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, AtomicU8, Ordering},
};
use xingmang_distribution::{
    BucketAccess, DesktopArchive, DesktopBucket,
    desktop_sources::{Plan, Source, Target},
};
use xingmang_storage::tools::Lock;
use xingmang_tool_planner::Tool;

type Result<T> = std::result::Result<T, &'static str>;
pub const CANCELLED: &str = "已取消桌面应用安装。";
const BUSY: &str = "这次安装请求已经处理，请重新检测。";
const UNAVAILABLE: &str = "此工具暂不支持在当前系统首次安装。";
const OCCUPIED: &str = "已检测到本机应用，首次安装不会覆盖它。";
const CHANGED: &str = "安装包已变化，请重新验证并确认。";
const UNCONFIRMED: &str = "无法确认系统安装结果，请重新检测，暂勿重复安装。";
const OPEN: u8 = 0;
const RUNNING: u8 = 1;
const STOPPED: u8 = 2;
const SEALED: u8 = 3;

/// One freshly allocated gate per confirmation. A cancellation and a native
/// commit can race, but only one can win the transition out of RUNNING.
#[derive(Default)]
pub struct Gate(AtomicU8);
impl Gate {
    pub fn sealed(&self) -> bool {
        self.0.load(Ordering::Acquire) == SEALED
    }
    pub fn cancel(&self, stop: &AtomicBool) -> bool {
        if self
            .0
            .try_update(Ordering::AcqRel, Ordering::Acquire, |s| match s {
                OPEN | RUNNING => Some(STOPPED),
                _ => None,
            })
            .is_ok()
        {
            stop.store(true, Ordering::Release);
            true
        } else {
            false
        }
    }
    fn begin(&self) -> Result<()> {
        self.0
            .compare_exchange(OPEN, RUNNING, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|v| if v == STOPPED { CANCELLED } else { BUSY })
    }
    fn check(&self, stop: &AtomicBool) -> Result<()> {
        if self.0.load(Ordering::Acquire) != RUNNING || stop.load(Ordering::Acquire) {
            return Err(CANCELLED);
        }
        Ok(())
    }
    fn seal(&self, stop: &AtomicBool) -> Result<()> {
        self.check(stop)?;
        self.0
            .compare_exchange(RUNNING, SEALED, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| CANCELLED)
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct Outcome {
    pub installed: Installed,
    pub cleanup_pending: bool,
}

#[cfg(windows)]
enum WindowsResult {
    Exe(std::result::Result<String, crate::win_packages::google_add::Failure>),
    Msix(std::result::Result<String, crate::win_packages::msix_add::Failure>),
}

#[cfg(windows)]
impl WindowsResult {
    // Both native workers report InstalledNeedsCleanup only after reading the
    // verified version back from the OS. A retry at that point would reinstall.
    fn outcome(self, expected: &str, seal_error: Option<&'static str>) -> Result<Outcome> {
        use crate::win_packages::{google_add::Failure as Exe, msix_add::Failure as Msix};
        if let Some(reason) = seal_error {
            return Err(reason);
        }
        let (installed, cleanup_pending) = match self {
            Self::Exe(Ok(v)) if v == expected => (Installed::Verified(v), false),
            Self::Msix(Ok(v)) if v == expected => (Installed::Registered(v), false),
            Self::Exe(Ok(_)) | Self::Msix(Ok(_)) => return Err(UNCONFIRMED),
            Self::Exe(Err(Exe::InstalledNeedsCleanup)) => {
                (Installed::Verified(expected.to_owned()), true)
            }
            Self::Msix(Err(Msix::InstalledNeedsCleanup)) => {
                (Installed::Registered(expected.to_owned()), true)
            }
            Self::Exe(Err(Exe::Cancelled)) | Self::Msix(Err(Msix::Cancelled)) => {
                return Err(CANCELLED);
            }
            Self::Exe(Err(err)) => return Err(err.message()),
            Self::Msix(Err(err)) => return Err(err.message()),
        };
        Ok(Outcome {
            installed,
            cleanup_pending,
        })
    }
}

pub fn supported(tool: Tool) -> bool {
    cfg!(any(windows, target_os = "macos"))
        && matches!(
            tool,
            Tool::CodexDesktop | Tool::ClaudeDesktop | Tool::AntigravityDesktop
        )
        && preview::current(tool).is_some()
}

pub struct Request<'a> {
    pub tool: Tool,
    pub root: &'a Path,
    pub verified: &'a Receipt,
    pub stop: &'a AtomicBool,
    pub gate: &'a Gate,
}

fn approved_plan(expected: &Receipt, target: Target, has_broker: bool) -> Result<&Plan> {
    let plan = expected.plan.as_ref().ok_or(CHANGED)?;
    if expected.target != target
        || plan.target() != target
        || plan.current() != Some(expected.source)
        || expected.version.is_empty()
        || expected.bytes == 0
    {
        return Err(CHANGED);
    }
    match expected.source {
        Source::Official => Ok(plan),
        Source::Bucket | Source::StaleBucket
            if has_broker
                && preview::accepts_bucket(target)
                && expected.advertised.as_deref() == Some(expected.version.as_str()) =>
        {
            Ok(plan)
        }
        _ => Err(CHANGED),
    }
}

fn exact(
    expected: &Receipt,
    target: Target,
    source: Source,
    advertised: Option<&str>,
    bytes: u64,
    sha256: [u8; 32],
) -> Result<()> {
    if expected.version.is_empty()
        || expected.target != target
        || expected.source != source
        || expected.advertised.as_deref() != advertised
        || expected.bytes == 0
        || expected.bytes != bytes
        || expected.sha256 != sha256
    {
        Err(CHANGED)
    } else {
        Ok(())
    }
}

fn vacant(state: Installed) -> Result<()> {
    if state != Installed::Missing {
        return Err(OCCUPIED);
    }
    Ok(())
}

impl Request<'_> {
    /// Caller supplies a live login/eligibility check for the **same** session
    /// that confirmed the package. All calls run off the UI thread.
    pub fn run(
        &self,
        authorize: impl Fn() -> Result<()>,
        progress: impl FnMut(Stage),
    ) -> Result<Outcome> {
        self.run_from(None, authorize, progress)
    }

    /// Having a broker does not enable fallback. Reuse exactly the plan that
    /// produced the receipt and reauthorize it against the confirming session.
    pub fn run_with_bucket(
        &self,
        broker: &dyn BucketAccess,
        authorize: impl Fn() -> Result<()>,
        progress: impl FnMut(Stage),
    ) -> Result<Outcome> {
        self.run_from(Some(broker), authorize, progress)
    }

    fn run_from(
        &self,
        broker: Option<&dyn BucketAccess>,
        authorize: impl Fn() -> Result<()>,
        mut progress: impl FnMut(Stage),
    ) -> Result<Outcome> {
        self.gate.begin()?;
        self.gate.check(self.stop)?;
        if !supported(self.tool) {
            return Err(UNAVAILABLE);
        }
        authorize()?;
        self.gate.check(self.stop)?;
        let plan = approved_plan(self.verified, self.verified.target, broker.is_some())?;
        preflight()?;
        let lock = Lock::acquire(self.root)?;
        let check = || {
            self.gate.check(self.stop)?;
            lock.check(self.root)?;
            authorize()?;
            self.gate.check(self.stop)
        };
        check()?;
        progress(Stage::CheckingVersion);
        vacant(inventory::probe(self.tool, self.stop)?)?;
        let ctx = preview::context(self.tool)?;
        if ctx.target != plan.target() {
            return Err(CHANGED);
        }
        check()?;
        let authorized = || check().is_ok();
        let bucket = broker.map(|broker| DesktopBucket {
            target: ctx.target,
            broker,
            authorized: &authorized,
            cancel: self.stop,
        });
        let download = official::download(
            &ctx,
            plan,
            self.root,
            self.stop,
            bucket.as_ref(),
            &mut progress,
        );
        let file = match download {
            Ok(file) => file,
            Err(error) => {
                self.gate.check(self.stop)?;
                return Err(error.message);
            }
        };
        let ready = self.gate.check(self.stop).and_then(|()| {
            progress(Stage::Verifying);
            self.gate.check(self.stop)?;
            exact(
                self.verified,
                file.target(),
                file.source(),
                file.version.as_deref(),
                file.bytes,
                file.sha256,
            )?;
            check()?;
            preflight()?;
            vacant(inventory::probe(self.tool, self.stop)?)
        });
        if let Err(error) = ready {
            progress(Stage::Cleaning);
            file.close()?;
            return Err(error);
        }
        let approve = || {
            check()?;
            self.gate.seal(self.stop)
        };
        let result = self.commit(file, approve, || lock.check(self.root), &mut progress);
        progress(Stage::Cleaning);
        if !self.gate.sealed() {
            return Err(result.err().unwrap_or(UNCONFIRMED));
        }
        result
    }

    #[cfg(windows)]
    fn commit(
        &self,
        file: DesktopArchive,
        approve: impl FnOnce() -> Result<()>,
        _: impl Fn() -> Result<()>,
        _: &mut impl FnMut(Stage),
    ) -> Result<Outcome> {
        use crate::win_packages::{google_add, msix_add};
        let mut reason = None;
        let seal = || match approve() {
            Ok(()) => true,
            Err(e) => {
                reason = Some(e);
                false
            }
        };
        let expected = &self.verified.version;
        let result = if self.tool == Tool::AntigravityDesktop {
            WindowsResult::Exe(google_add::add(self.tool, file, expected, self.stop, seal))
        } else {
            WindowsResult::Msix(msix_add::add(self.tool, file, expected, self.stop, seal))
        };
        result.outcome(expected, reason)
    }

    #[cfg(target_os = "macos")]
    fn commit(
        &self,
        file: DesktopArchive,
        approve: impl FnOnce() -> Result<()>,
        lock: impl Fn() -> Result<()>,
        progress: &mut impl FnMut(Stage),
    ) -> Result<Outcome> {
        use crate::{
            desktop_macos::Report,
            mac_add::{self, Checkpoint},
        };
        use xingmang_distribution::desktop_sources::{Failure, Identity};
        let Identity::MacBundle {
            bundle, identifier, ..
        } = file.target().identity()
        else {
            return Err(UNAVAILABLE);
        };
        if file.version.as_deref() != Some(self.verified.version.as_str()) {
            return Err(CHANGED);
        }
        let mut confirm = Some(approve);
        let mut reason = None;
        let mut before_unpack = true;
        let result = mac_add::install(self.tool, &file, self.stop, |phase, destination| {
            lock().map_err(|_| Failure::InstallRejected)?;
            if phase == Checkpoint::Check {
                progress(if before_unpack {
                    Stage::Extracting
                } else {
                    Stage::Verifying
                });
                before_unpack = false;
            }
            let finishing = phase == Checkpoint::Finish;
            let allowed = finishing.then_some(destination);
            mac_idle(identifier, allowed)?;
            if phase == Checkpoint::Seal {
                let seal = confirm.take().ok_or(Failure::InstallRejected)?;
                if let Err(error) = seal() {
                    reason = Some(error);
                    return Err(Failure::Cancelled);
                }
            }
            Ok(())
        });
        let cleanup_pending = file.close().is_err();
        let (app, marker_pending) = result.map_err(|install| {
            let report = Report {
                tool: self.tool,
                install,
                app: None,
                association: None,
                reopen_failed: false,
            };
            reason.unwrap_or_else(|| report.message())
        })?;
        if app.version != self.verified.version {
            return Err(UNCONFIRMED);
        }
        Ok(Outcome {
            installed: Installed::Bundle(crate::mac_inventory::App {
                version: app.version,
                name: bundle,
                personal: true,
            }),
            cleanup_pending: cleanup_pending || marker_pending,
        })
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    fn commit(
        &self,
        _: DesktopArchive,
        _: impl FnOnce() -> Result<()>,
        _: impl Fn() -> Result<()>,
        _: &mut impl FnMut(Stage),
    ) -> Result<Outcome> {
        Err(UNAVAILABLE)
    }
}

#[cfg(windows)]
fn preflight() -> Result<()> {
    crate::win_packages::msix_add::standard_user().map_err(|err| err.message())
}

#[cfg(target_os = "macos")]
fn preflight() -> Result<()> {
    use rustix::process::{getegid, geteuid, getgid, getuid};
    if geteuid().is_root() || getuid() != geteuid() || getgid() != getegid() {
        return Err("请用普通用户身份安装。");
    }
    let (_, version) = crate::mac_bundle::machine().map_err(|_| UNAVAILABLE)?;
    if !version
        .split('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .is_some_and(|n| n >= 12)
    {
        return Err(UNAVAILABLE);
    }
    Ok(())
}
#[cfg(not(any(windows, target_os = "macos")))]
fn preflight() -> Result<()> {
    Err(UNAVAILABLE)
}

#[cfg(target_os = "macos")]
fn mac_idle(identifier: &str, allowed: Option<&Path>) -> crate::desktop_macos::Result<()> {
    use objc2_app_kit::{NSRunningApplication, NSWorkspace};
    use objc2_foundation::NSString;
    use xingmang_distribution::desktop_sources::Failure;
    let id = NSString::from_str(identifier);
    let urls = NSWorkspace::sharedWorkspace().URLsForApplicationsWithBundleIdentifier(&id);
    for url in urls.iter() {
        if !url.isFileURL() || allowed.is_none() || url.to_file_path().as_deref() != allowed {
            return Err(Failure::NotNewer);
        }
    }
    if !NSRunningApplication::runningApplicationsWithBundleIdentifier(&id).is_empty() {
        return Err(Failure::InstallRejected);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Receipt {
        Receipt::from_official(
            Target::new(Tool::ClaudeDesktop, "windows", "x64").unwrap(),
            "1.2.3".into(),
            127,
            [17; 32],
        )
    }

    #[test]
    fn only_the_completed_target_and_source_can_be_reused_for_installation() {
        let mut r = sample();
        let t = Target::new(Tool::CodexDesktop, "windows", "arm64").unwrap();
        let other = r.target;
        assert_eq!(approved_plan(&r, other, true), Err(CHANGED));
        r.package.target = t;
        r.package.version = "1.2.3.0".into();
        r.advertised = Some(r.version.clone());
        let mut plan = t.plan(true, false);
        for source in [Source::Bucket, Source::Official, Source::StaleBucket] {
            assert_eq!(plan.current(), Some(source));
            r.package.source = source;
            r.plan = Some(plan.clone());
            assert_eq!(approved_plan(&r, t, true).unwrap(), &plan);
            assert_eq!(
                approved_plan(&r, t, false).is_ok(),
                source == Source::Official
            );
            assert_eq!(approved_plan(&r, other, true), Err(CHANGED));
            let check =
                |target, source, advertised| exact(&r, target, source, advertised, 127, [17; 32]);
            assert_eq!(check(t, source, Some("1.2.3.0")), Ok(()));
            assert_eq!(check(other, source, Some("1.2.3.0")), Err(CHANGED));
            assert_eq!(check(t, source, Some("1.2.4.0")), Err(CHANGED));
            assert_eq!(check(t, source, None), Err(CHANGED));
            let different = if source == Source::Bucket {
                Source::Official
            } else {
                Source::Bucket
            };
            assert_eq!(check(t, different, Some("1.2.3.0")), Err(CHANGED));
            r.package.source = different;
            assert_eq!(approved_plan(&r, t, true), Err(CHANGED));
            plan.failed(if source == Source::Bucket {
                xingmang_distribution::desktop_sources::Failure::StaleIndex
            } else {
                xingmang_distribution::desktop_sources::Failure::Unavailable
            });
        }
    }

    #[test]
    fn confirmation_cannot_enable_a_system_installer_or_unhandled_mac_pkg() {
        let mut r = sample();
        let w = r.target;
        r.plan = Some(w.plan(false, true));
        r.package.source = Source::Winget(w.winget().unwrap());
        assert_eq!(approved_plan(&r, w, true), Err(CHANGED));
        let mac = Target::new(Tool::ClaudeDesktop, "macos", "arm64").unwrap();
        r.package.target = mac;
        r.plan = Some(mac.plan(true, false));
        r.package.source = Source::Bucket;
        assert_eq!(approved_plan(&r, mac, true), Err(CHANGED));
    }

    #[cfg(windows)]
    #[test]
    fn cleanup_warning_never_offers_a_second_install_or_overrules_the_gate() {
        use crate::win_packages::{google_add::Failure as Exe, msix_add::Failure as Msix};
        for (result, installed) in [
            (
                WindowsResult::Exe(Err(Exe::InstalledNeedsCleanup)),
                Installed::Verified("2".into()),
            ),
            (
                WindowsResult::Msix(Err(Msix::InstalledNeedsCleanup)),
                Installed::Registered("2".into()),
            ),
        ] {
            assert_eq!(
                result.outcome("2", None),
                Ok(Outcome {
                    installed,
                    cleanup_pending: true
                })
            );
        }
        assert_eq!(
            WindowsResult::Msix(Err(Msix::InstalledNeedsCleanup)).outcome("2", Some(CHANGED)),
            Err(CHANGED)
        );
        for result in [
            WindowsResult::Exe(Ok("1".into())),
            WindowsResult::Msix(Ok("1".into())),
        ] {
            assert_eq!(result.outcome("2", None), Err(UNCONFIRMED));
        }
        for result in [
            WindowsResult::Exe(Err(Exe::Cancelled)),
            WindowsResult::Msix(Err(Msix::Cancelled)),
        ] {
            assert_eq!(result.outcome("2", None), Err(CANCELLED));
        }
        assert_eq!(
            WindowsResult::Msix(Ok("2".into())).outcome("2", None),
            Ok(Outcome {
                installed: Installed::Registered("2".into()),
                cleanup_pending: false
            })
        );
        assert_eq!(
            WindowsResult::Exe(Ok("2".into())).outcome("2", None),
            Ok(Outcome {
                installed: Installed::Verified("2".into()),
                cleanup_pending: false
            })
        );
    }

    #[test]
    fn confirmation_rejects_changed_downloads_and_occupied_destinations() {
        let r = sample();
        let check = |n, hash| exact(&r, r.target, r.source, None, n, hash);
        assert_eq!(check(127, [17; 32]), Ok(()));
        assert_eq!(check(128, [17; 32]), Err(CHANGED));
        assert_eq!(check(127, [18; 32]), Err(CHANGED));
        assert_eq!(vacant(Installed::Missing), Ok(()));
        for state in [
            Installed::Unsigned("1".into()),
            Installed::Registered("2".into()),
            Installed::Verified("3".into()),
        ] {
            assert_eq!(vacant(state), Err(OCCUPIED));
        }
    }
    #[test]
    fn cancelling_before_a_request_never_contacts_the_os_or_account() {
        let gate = Gate::default();
        let stop = AtomicBool::new(false);
        assert!(gate.cancel(&stop));
        let r = sample();
        let req = Request {
            tool: Tool::ClaudeDesktop,
            root: Path::new("not-a-profile"),
            verified: &r,
            stop: &stop,
            gate: &gate,
        };
        assert_eq!(req.run(|| panic!(), |_| panic!()), Err(CANCELLED));
        assert!(!gate.sealed());
    }
    #[test]
    fn unsupported_or_expired_confirmation_cannot_start_inventory_or_download() {
        let temp = tempfile::tempdir().unwrap();
        for tool in [Tool::Claude, Tool::WorkBuddy, Tool::ClaudeDesktop] {
            let gate = Gate::default();
            let stop = AtomicBool::new(false);
            let r = sample();
            let req = Request {
                tool,
                root: temp.path(),
                verified: &r,
                stop: &stop,
                gate: &gate,
            };
            let expected = if supported(tool) {
                "expired"
            } else {
                UNAVAILABLE
            };
            assert_eq!(req.run(|| Err("expired"), |_| panic!()), Err(expected));
            assert_eq!(req.run(|| panic!(), |_| panic!()), Err(BUSY));
        }
        assert_eq!(temp.path().read_dir().unwrap().count(), 0);
    }
    #[test]
    fn exactly_one_of_cancel_and_commit_can_win() {
        for _ in 0..16 {
            let gate = Gate::default();
            let stop = AtomicBool::new(false);
            gate.begin().unwrap();
            let committed = std::thread::scope(|s| {
                let other = s.spawn(|| gate.cancel(&stop));
                let committed = gate.seal(&stop).is_ok();
                assert_ne!(committed, other.join().unwrap());
                committed
            });
            assert_eq!(committed, gate.sealed());
            assert_ne!(committed, stop.load(Ordering::Acquire));
            assert!(!gate.cancel(&stop));
            assert!(gate.seal(&stop).is_err());
            assert!(gate.begin().is_err());
        }
    }
}
