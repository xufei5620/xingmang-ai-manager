//! Download a desktop installer, verify it on its target OS, and
//! discard the isolated staging directory. Never execute or install the app.
use crate::preview::{self, Context};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use xingmang_distribution::{
    BucketAccess, DesktopArchive, DesktopBucket, DesktopBucketError,
    desktop_sources::{Failure, Plan, Source, Target},
    download_desktop_checked,
};
use xingmang_tool_planner::Tool;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    CheckingVersion,
    Downloading(u64, u64),
    Extracting,
    Verifying,
    Outdated { version: [u64; 4], floor: [u64; 4] },
    Cleaning,
}

/// The UI can read these values, but cannot replace any of them on a receipt.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PackageEvidence {
    pub sha256: [u8; 32],
    pub version: String,
    pub bytes: u64,
    pub source: Source,
    pub target: Target,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub(crate) package: PackageEvidence,
    // A stale retry is legitimate only when the actual verification plan
    // reached it. Never rebuild such a plan by simulating failed downloads.
    pub(crate) plan: Option<Plan>,
    pub(crate) advertised: Option<String>,
}

impl std::ops::Deref for Receipt {
    type Target = PackageEvidence;
    fn deref(&self) -> &Self::Target {
        &self.package
    }
}

impl Receipt {
    /// Display-only sample for the offline UI. Without a completed verification
    /// plan this cannot be submitted to the first-install worker.
    pub fn from_official(target: Target, version: String, bytes: u64, sha256: [u8; 32]) -> Self {
        Self {
            package: PackageEvidence {
                sha256,
                version,
                bytes,
                source: Source::Official,
                target,
            },
            plan: None,
            advertised: None,
        }
    }
}

type Result<T> = std::result::Result<T, &'static str>;
type Attempt<T> = std::result::Result<T, DesktopBucketError>;
pub const CANCELLED: &str = "已取消安装包验证。";
const MISMATCH: &str = "安装包与所选工具、系统架构或官方版本不一致。";
const DENIED: &str = "当前账号无法使用星芒下载源，请重新验证安装包。";
fn failed(failure: Failure, message: &'static str) -> DesktopBucketError {
    DesktopBucketError { failure, message }
}

fn active(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Acquire) {
        Err(CANCELLED)
    } else {
        Ok(())
    }
}

pub fn verify(
    tool: Tool,
    staging: &Path,
    cancel: &AtomicBool,
    progress: impl FnMut(Stage),
) -> Result<Receipt> {
    verify_from(tool, staging, cancel, None, &|| false, progress)
}

/// The same account must still be eligible for each bucket operation. A
/// signed-out caller can always use verify() without an account or a broker.
pub fn verify_with_bucket(
    tool: Tool,
    staging: &Path,
    cancel: &AtomicBool,
    broker: &dyn BucketAccess,
    authorized: impl Fn() -> bool,
    progress: impl FnMut(Stage),
) -> Result<Receipt> {
    verify_from(tool, staging, cancel, Some(broker), &authorized, progress)
}

fn choose<T>(
    target: Target,
    cancel: &AtomicBool,
    authorized: &dyn Fn() -> bool,
    mut attempt: impl FnMut(&Plan) -> Attempt<T>,
) -> Result<(Plan, T)> {
    active(cancel)?;
    let eligible = || -> Result<bool> {
        let allowed = authorized();
        active(cancel)?;
        Ok(allowed)
    };
    // Verification never accepts agreements or starts a system installer.
    let mut plan = target.plan(preview::accepts_bucket(target) && eligible()?, false);
    while let Some(source) = plan.current() {
        active(cancel)?;
        if source == Source::StaleBucket && !eligible()? {
            return Err(DENIED);
        }
        let result = attempt(&plan);
        active(cancel)?;
        match result {
            Ok(item) => {
                if source != Source::Official && !eligible()? {
                    return Err(DENIED);
                }
                return Ok((plan, item));
            }
            Err(e) if e.failure == Failure::Cancelled => return Err(CANCELLED),
            Err(e) => {
                if plan.failed(e.failure).is_none() {
                    return Err(e.message);
                }
            }
        }
    }
    Err(MISMATCH)
}

/// One acquisition only. The install worker deliberately never calls choose:
/// a failed redownload cannot change the source named in the confirmation.
pub(crate) fn download(
    ctx: &Context,
    plan: &Plan,
    staging: &Path,
    cancel: &AtomicBool,
    bucket: Option<&DesktopBucket<'_>>,
    progress: &mut impl FnMut(Stage),
) -> Attempt<DesktopArchive> {
    let tick = |done, total| progress(Stage::Downloading(done, total));
    if plan.target() != ctx.target {
        return Err(failed(Failure::PermissionDenied, MISMATCH));
    }
    match plan.current() {
        Some(Source::Official) => download_desktop_checked(
            ctx.target,
            ctx.version.as_deref(),
            ctx.request_id.as_deref(),
            staging,
            cancel,
            tick,
        ),
        Some(Source::Bucket | Source::StaleBucket) if preview::accepts_bucket(ctx.target) => bucket
            .filter(|access| access.target == ctx.target)
            .ok_or_else(|| failed(Failure::PermissionDenied, DENIED))?
            .download(plan, None, staging, tick),
        _ => Err(failed(Failure::PermissionDenied, MISMATCH)),
    }
}

fn verify_from(
    tool: Tool,
    staging: &Path,
    cancel: &AtomicBool,
    broker: Option<&dyn BucketAccess>,
    authorized: &dyn Fn() -> bool,
    mut progress: impl FnMut(Stage),
) -> Result<Receipt> {
    active(cancel)?;
    progress(Stage::CheckingVersion);
    active(cancel)?;
    let ctx = preview::context(tool)?;
    let bucket = broker.map(|broker| DesktopBucket {
        target: ctx.target,
        broker,
        authorized,
        cancel,
    });
    let mut first = true;
    let (plan, (version, advertised, bytes, sha256)) =
        choose(ctx.target, cancel, authorized, |plan| {
            if !first {
                progress(Stage::CheckingVersion);
            }
            first = false;
            let file = download(&ctx, plan, staging, cancel, bucket.as_ref(), &mut progress)?;
            let result = if cancel.load(Ordering::Acquire) {
                Err(failed(Failure::Cancelled, CANCELLED))
            } else if file.target() != ctx.target
                || plan.current() != Some(file.source())
                || file.bytes == 0
            {
                Err(failed(Failure::PermissionDenied, MISMATCH))
            } else {
                inspect(tool, &ctx, &file, cancel, &mut progress)
                    .map(|version| (version, file.version.clone(), file.bytes, file.sha256))
            };
            progress(Stage::Cleaning);
            file.close()
                .map_err(|message| failed(Failure::PermissionDenied, message))?;
            result
        })?;
    Ok(Receipt {
        package: PackageEvidence {
            version,
            bytes,
            sha256,
            source: plan.current().ok_or(MISMATCH)?,
            target: ctx.target,
        },
        advertised,
        plan: Some(plan),
    })
}

#[cfg(windows)]
fn inspect(
    _: Tool,
    ctx: &Context,
    file: &DesktopArchive,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(Stage),
) -> Attempt<String> {
    use crate::desktop_windows::{self, Evidence, Nsis};
    use xingmang_distribution::{WindowsPayload, inspect_windows_package};
    let mismatch = || failed(Failure::InvalidSignature, MISMATCH);
    progress(Stage::Verifying);
    let (payload, hash) = inspect_windows_package(ctx.target, file.path(), file.bytes, cancel)
        .map_err(|reason| failed(reason, "Windows 无法核实安装包签名或主清单。"))?;
    if hash != file.sha256 {
        return Err(mismatch());
    }
    let evidence = match payload {
        WindowsPayload::Msix(info) => {
            use xingmang_distribution::desktop_sources::MsixMatch;
            return match ctx.target.msix_match(
                file.source(),
                file.version.as_deref(),
                &info.evidence(),
            ) {
                MsixMatch::Accepted => Ok(info.version),
                MsixMatch::Outdated { version, floor } => {
                    progress(Stage::Outdated { version, floor });
                    Err(failed(
                        Failure::NotNewer,
                        "官方安装包的版本低于更新清单的要求。已停止验证，请稍后重新下载。",
                    ))
                }
                MsixMatch::Invalid => Err(mismatch()),
            };
        }
        WindowsPayload::Google { subject, issuer } => {
            // The NSIS stub is not the application executable. The exact build
            // and arch are bound by the vendor feed and its matched SHA-512.
            if file.sha512().is_none_or(|hex| hex.len() != 128) {
                return Err(mismatch());
            }
            let arch = ctx.target.architecture();
            Evidence::Nsis(Nsis {
                auth: true,
                subject,
                issuer,
                version: file.version.clone().ok_or_else(mismatch)?,
                arch: arch.into(),
            })
        }
    };
    if !desktop_windows::accepts(
        ctx.target,
        ctx.target.architecture(),
        &evidence,
        Some(file.source()),
        file.version.as_deref(),
    ) {
        return Err(mismatch());
    }
    Ok(evidence.version().to_owned())
}

#[cfg(target_os = "macos")]
fn inspect(
    tool: Tool,
    ctx: &Context,
    file: &DesktopArchive,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(Stage),
) -> Attempt<String> {
    use xingmang_distribution::desktop_sources::Identity;
    let mismatch = || failed(Failure::InvalidSignature, MISMATCH);
    let Identity::MacBundle { bundle, .. } = ctx.target.identity() else {
        return Err(mismatch());
    };
    let dest = file.directory().join(bundle);
    let system = ctx.version.as_deref().ok_or_else(mismatch)?;
    let version = file.version.as_deref().ok_or_else(mismatch)?;
    progress(Stage::Extracting);
    crate::mac_zip::extract_zip(file.path(), &dest, cancel)
        .map_err(|e| failed(e, "未能在临时目录完整展开桌面应用。"))?;
    active(cancel).map_err(|msg| failed(Failure::Cancelled, msg))?;
    progress(Stage::Verifying);
    let evidence = crate::mac_bundle::inspect(tool, &dest, system)
        .map_err(|e| failed(e, "无法核实应用的标识、开发者签名或 Gatekeeper 结果。"))?;
    crate::desktop_macos::verify_evidence(
        ctx.target,
        ctx.target.architecture(),
        &evidence,
        version,
    )
    .map_err(|e| failed(e, MISMATCH))?;
    Ok(evidence.version)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn inspect(
    _: Tool,
    _: &Context,
    _: &DesktopArchive,
    _: &AtomicBool,
    _: &mut impl FnMut(Stage),
) -> Attempt<String> {
    Err(failed(
        Failure::InstallRejected,
        "当前系统不支持桌面安装包。",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use Tool::{AntigravityDesktop, ClaudeDesktop, CodexDesktop};
    use std::cell::Cell;

    fn target(tool: Tool, os: &str) -> Target {
        Target::new(tool, os, "arm64").unwrap()
    }

    #[test]
    fn only_eligible_clients_can_try_the_bucket_and_none_use_system_installers() {
        let stop = AtomicBool::new(false);
        for os in ["windows", "macos"] {
            for tool in [CodexDesktop, ClaudeDesktop, AntigravityDesktop] {
                let t = target(tool, os);
                for allowed in [false, true] {
                    let mut attempts = Vec::new();
                    let (plan, ()) = choose(t, &stop, &|| allowed, |plan| {
                        attempts.push(plan.current().unwrap());
                        Ok(())
                    })
                    .unwrap();
                    let first = if allowed && !(tool == ClaudeDesktop && os == "macos") {
                        Source::Bucket
                    } else {
                        Source::Official
                    };
                    assert_eq!(attempts, [first]);
                    assert_eq!(plan.current(), Some(first));
                    assert_eq!(plan.target(), t);
                }
            }
        }
    }

    #[test]
    fn deferred_retry_requires_a_stale_index_and_an_eligible_official_failure() {
        use Failure::*;
        use Source::*;
        let stop = AtomicBool::new(false);
        for os in ["windows", "macos"] {
            for tool in [CodexDesktop, ClaudeDesktop, AntigravityDesktop] {
                let t = target(tool, os);
                for initial in [StaleIndex, InvalidSignature, Unavailable] {
                    for official in [
                        InvalidSignature,
                        Unavailable,
                        PermissionDenied,
                        DiskFull,
                        Cancelled,
                    ] {
                        let mut order = Vec::new();
                        let result = choose(t, &stop, &|| true, |plan| {
                            let source = plan.current().unwrap();
                            order.push(source);
                            match source {
                                Bucket => Err(failed(initial, "bucket")),
                                Official => Err(failed(official, "vendor")),
                                StaleBucket => Ok(()),
                                Winget(_) => panic!("must not invoke a system installer"),
                            }
                        });
                        let retry = initial == StaleIndex
                            && tool != ClaudeDesktop
                            && (official == Unavailable
                                || (official == InvalidSignature
                                    && !(tool == AntigravityDesktop && os == "windows")));
                        if retry {
                            assert_eq!(order, [Bucket, Official, StaleBucket]);
                            assert_eq!(result.unwrap().0.current(), Some(StaleBucket));
                        } else {
                            assert!(result.is_err());
                            if tool == ClaudeDesktop && os == "macos" {
                                assert_eq!(order, [Official]);
                            } else {
                                assert_eq!(order, [Bucket, Official]);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn cancellation_and_local_storage_failures_never_switch_sources() {
        let t = target(CodexDesktop, "windows");
        let stop = AtomicBool::new(false);
        for reason in [
            Failure::Cancelled,
            Failure::PermissionDenied,
            Failure::DiskFull,
        ] {
            let result = choose::<()>(t, &stop, &|| true, |plan| {
                assert_eq!(plan.current(), Some(Source::Bucket));
                Err(failed(reason, "blocked"))
            });
            assert_eq!(
                result.unwrap_err(),
                if reason == Failure::Cancelled {
                    CANCELLED
                } else {
                    "blocked"
                }
            );
        }
        let result = choose::<()>(t, &stop, &|| true, |_| {
            assert!(!stop.swap(true, Ordering::AcqRel));
            Err(failed(Failure::Unavailable, "late"))
        });
        assert_eq!(result.unwrap_err(), CANCELLED);
        assert_eq!(
            choose::<()>(t, &stop, &|| panic!(), |_| panic!()).unwrap_err(),
            CANCELLED
        );
    }

    #[test]
    fn account_loss_does_not_authorize_old_evidence_or_the_deferred_object() {
        let t = target(CodexDesktop, "windows");
        let stop = AtomicBool::new(false);
        let live = Cell::new(true);
        let result = choose(t, &stop, &|| live.get(), |_| {
            live.set(false);
            Ok(())
        });
        assert!(result.is_err());
        live.set(true);
        let result = choose::<()>(t, &stop, &|| live.get(), |plan| match plan.current() {
            Some(Source::Bucket) => Err(failed(Failure::StaleIndex, "deferred")),
            Some(Source::Official) => {
                live.set(false);
                Err(failed(Failure::Unavailable, "unavailable"))
            }
            _ => panic!("must not use a deferred package without a live account"),
        });
        assert!(result.is_err());
    }

    #[test]
    fn cancellation_during_authorization_discards_the_verified_result() {
        let stop = AtomicBool::new(false);
        let t = target(CodexDesktop, "windows");
        let done = Cell::new(false);
        let allowed = || {
            if done.get() {
                stop.store(true, Ordering::Release);
                return false;
            }
            true
        };
        let result = choose(t, &stop, &allowed, |_| {
            done.set(true);
            Ok(())
        });
        assert_eq!(result.unwrap_err(), CANCELLED);
    }

    #[test]
    fn cancelled_or_ineligible_requests_never_start_a_download() {
        let temp = tempfile::tempdir().unwrap();
        let cancel = AtomicBool::new(true);
        assert_eq!(
            verify(Tool::CodexDesktop, temp.path(), &cancel, |_| panic!()),
            Err(CANCELLED)
        );
        cancel.store(false, Ordering::Release);
        assert_eq!(
            verify(Tool::Grok, temp.path(), &cancel, |_| cancel
                .store(true, Ordering::Release)),
            Err(CANCELLED)
        );
        cancel.store(false, Ordering::Release);
        for t in [Tool::Grok, Tool::WorkBuddy, Tool::Claude] {
            assert!(
                verify(t, temp.path(), &cancel, |p| assert_eq!(
                    p,
                    Stage::CheckingVersion
                ))
                .is_err()
            );
        }
        assert_eq!(temp.path().read_dir().unwrap().count(), 0);
    }
}
