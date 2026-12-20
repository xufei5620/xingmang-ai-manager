use super::*;
use crate::{Error, Failure, JobId, Notice};

/// Match the two resources returned by Target::downloads. Resolve the order
/// once the download route is in place, independently of the direct region
/// used for winget. Each slot starts with its own manifest and staging area.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Slot {
    First,
    Fallback,
}

impl Slot {
    pub fn select<T>(self, [first, fallback]: [T; 2]) -> T {
        match self {
            Self::First => first,
            Self::Fallback => fallback,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Method {
    Winget,
    Msi(Slot),
    Archive(Slot),
}

/// The host validates the signature with the OS before reporting the signer.
/// PinnedArchive requires the digest from the application, not a sidecar file.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Publisher<'a> {
    Authenticode(&'a str),
    DeveloperId(&'a str),
    PinnedArchive,
}

impl Publisher<'_> {
    fn valid(self, platform: Platform) -> bool {
        match (self, platform) {
            (Self::Authenticode(cn), Platform::Windows) => WINDOWS_PUBLISHERS.contains(&cn),
            (Self::DeveloperId(team), Platform::Mac) => team == MAC_TEAM,
            (Self::PinnedArchive, Platform::Linux) => true,
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Location<'a> {
    /// Canonical absolute paths from the host's machine path resolver and
    /// trusted file handle. protected also requires the ACL and link checks.
    Windows {
        program_files: &'a str,
        executable: &'a str,
        protected: bool,
    },
    /// The verified regular file at Target::layout().node under the host's
    /// managed root. An entry discovered on PATH alone does not qualify.
    Managed,
}

impl Location<'_> {
    fn valid(self, platform: Platform) -> bool {
        match self {
            Self::Windows {
                program_files,
                executable,
                protected,
            } => {
                let root = program_files.trim_end_matches('\\');
                let bytes = root.as_bytes();
                platform == Platform::Windows
                    && protected
                    && bytes.len() > 3
                    && bytes[0].is_ascii_alphabetic()
                    && &bytes[1..3] == b":\\"
                    && !root.contains(['\0', '/'])
                    && root[3..].split('\\').all(|s| !matches!(s, "" | "." | ".."))
                    && executable.eq_ignore_ascii_case(&format!(r"{root}\nodejs\node.exe"))
            }
            Self::Managed => platform != Platform::Windows,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Completion {
    Ready {
        node: Node,
        /// None if the host kept a working copy, including after a failed refresh.
        installed_by: Option<Method>,
        /// Only a confirmed certificate repair with a fresh successful scan.
        retry_original: bool,
    },
    RestartRequired,
    Cancelled,
    Failed(Failure),
    ProbeFailed,
    Certificate(CertificateHint),
    Shadowed,
    RecoveryRequired,
}

impl Completion {
    pub fn message(self) -> &'static str {
        match self {
            Self::Ready {
                installed_by: None, ..
            } => "Node.js 和 npm 已可用，无需重复安装。",
            Self::Ready { .. } => "Node.js 和 npm 已准备好。",
            Self::RestartRequired => {
                "Node.js 已安装，重启电脑后生效。请在重启后再次点击工具的「安装」。"
            }
            Self::Cancelled => "已取消准备 Node.js。",
            Self::ProbeFailed => "Node.js 或 npm 检测失败，请重新检测后再试。",
            Self::Certificate(hint) => hint.message(),
            Self::Shadowed => {
                "新版 Node.js 已安装，但本机另有一份旧版 Node.js 优先级更高，工具仍会先使用旧版，因此仍无法识别本机的证书。请联系客服协助处理。"
            }
            Self::RecoveryRequired => "未能恢复原来的 Node.js，请保留备份并联系支持人员。",
            Self::Failed(_) => "Node.js 运行环境安装失败，工具尚未开始安装。",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    ConfirmReplacement,
    ResolveSystemWinget,
    /// Validate the downloaded package with Package::verify_digest and check
    /// the publisher before use. For archives verify the staged executable.
    Stage(Slot),
    /// Reopen the same protected MSI and revalidate its size, digest and
    /// Authenticode immediately before handing it to the system installer.
    RecheckMsi(Slot),
    Install(Method),
    /// Recheck the installed file and independently resolve the active Node
    /// and npm after invalidating both preferred paths and global npm roots.
    Recheck(Method),
    /// The atomic Unix swap retains the previous tree through verification.
    Restore(Slot, Failure),
    RecheckPrevious,
    Done(Completion),
}

pub enum Event<'a> {
    Confirm(bool),
    /// Only after resolving the protected system App Installer. A missing
    /// or unusable winget is reported with SourceFailed(NoSource).
    SystemWingetVerified,
    /// Only after path, size and digest verification against the same package.
    /// On Unix the version is probed from the staged binary, on Windows from
    /// the verified release. A failed signature is never reported as checked.
    Checked {
        publisher: Publisher<'a>,
        version: &'a str,
    },
    /// A nonzero archive exit must mean the old installation is intact.
    Exit(i32),
    Inspected {
        location: Location<'a>,
        publisher: Publisher<'a>,
        installed_version: &'a str,
        active: Local<'a>,
    },
    Restored,
    Previous(Local<'a>),
    SourceFailed(Failure),
    Cancelled,
}

pub struct Workflow {
    pub(crate) platform: Platform,
    pub(crate) purpose: Purpose,
    refresh: bool,
    try_winget: bool,
    step: Step,
    revision: u64,
    staged: Option<Version>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Preparation {
    /// Empty after success. Dispatch again to recheck the current policy.
    Finished(Vec<Notice>),
    /// No tool has started. The UI can offer a restart and release the jobs.
    RestartRequired(Vec<JobId>),
}

impl Workflow {
    /// Prefer node_sources::Target::workflow, which applies the region policy.
    pub fn start(
        platform: Platform,
        local: Local<'_>,
        purpose: Purpose,
        trusted_only: bool,
        try_winget: bool,
    ) -> Self {
        let action = local.action(platform, purpose);
        let mut this = Self {
            platform,
            purpose,
            refresh: action == Ok(Action::RefreshIfPossible),
            try_winget: platform == Platform::Windows && try_winget,
            step: Step::Stage(Slot::First),
            revision: 0,
            staged: None,
        };
        this.step = match action {
            Err(_) => Step::Done(Completion::ProbeFailed),
            Ok(_) if purpose == Purpose::UpdateForCertificates => {
                match local.certificate_hint(platform, trusted_only) {
                    Some(CertificateHint::OfferReplacement) => Step::ConfirmReplacement,
                    Some(hint) => Step::Done(Completion::Certificate(hint)),
                    None if local.node().ready() => this.ready(local, None),
                    None => Step::Done(Completion::ProbeFailed),
                }
            }
            Ok(Action::Keep) => this.ready(local, None),
            Ok(_) => this.first(),
        };
        this
    }

    fn first(&self) -> Step {
        if self.try_winget {
            Step::ResolveSystemWinget
        } else {
            Step::Stage(Slot::First)
        }
    }

    pub fn current(&self) -> (u64, Step) {
        (self.revision, self.step)
    }

    pub(crate) fn kept_previous(&self) -> bool {
        self.refresh
            && matches!(
                self.step,
                Step::Done(Completion::Ready {
                    installed_by: None,
                    ..
                })
            )
    }

    fn ready(&self, local: Local<'_>, installed_by: Option<Method>) -> Step {
        Step::Done(Completion::Ready {
            node: local.node(),
            installed_by,
            retry_original: self.purpose == Purpose::UpdateForCertificates
                && installed_by.is_some(),
        })
    }

    fn fallback(&self, method: Method, reason: Failure) -> Step {
        let retry = matches!(
            reason,
            Failure::Network
                | Failure::Stalled
                | Failure::TimedOut
                | Failure::PackageInvalid
                | Failure::NoSource
                | Failure::WrongVersion
                | Failure::MissingEntry
                | Failure::NodeUnusable
        );
        if retry {
            match method {
                Method::Winget => return Step::Stage(Slot::First),
                Method::Msi(Slot::First) | Method::Archive(Slot::First) => {
                    return Step::Stage(Slot::Fallback);
                }
                _ => {}
            }
        }
        if self.refresh {
            Step::RecheckPrevious
        } else {
            Step::Done(Completion::Failed(reason))
        }
    }

    fn package(&self, slot: Slot) -> Method {
        if self.platform == Platform::Windows {
            Method::Msi(slot)
        } else {
            Method::Archive(slot)
        }
    }

    fn invalid(&self, method: Method, reason: Failure) -> Step {
        match method {
            Method::Archive(slot) => Step::Restore(slot, reason),
            _ => self.fallback(method, reason),
        }
    }

    fn inspect(
        &self,
        method: Method,
        location: Location<'_>,
        publisher: Publisher<'_>,
        version: &str,
        active: Local<'_>,
    ) -> Step {
        if !location.valid(self.platform) || !publisher.valid(self.platform) {
            return self.invalid(method, Failure::PackageInvalid);
        }
        let installed = Local {
            node_version: Some(version),
            npm_usable: true,
            ..Local::default()
        };
        if !installed.node().ready()
            || (matches!(method, Method::Archive(_))
                && installed.version() != release_version(PINNED_VERSION))
        {
            return self.invalid(method, Failure::WrongVersion);
        }
        if active.detection_failed {
            // The on-disk copy passed verification. Only retry the final scan.
            return Step::Done(Completion::ProbeFailed);
        }
        if self.purpose == Purpose::UpdateForCertificates {
            match active.reads_system_certificates() {
                Some(false) => return Step::Done(Completion::Shadowed),
                Some(true) if active.node().ready() => {}
                _ => return Step::Done(Completion::ProbeFailed),
            }
        }
        if self.platform != Platform::Windows
            && active.using_managed_node
            && active.version() != installed.version()
        {
            return self.invalid(method, Failure::WrongVersion);
        }
        if !active.node().ready() {
            return self.invalid(method, Failure::NodeUnusable);
        }
        self.ready(active, Some(method))
    }

    /// Reports are accepted only for the current revision. The host finishes
    /// or restores an in-progress write before acknowledging cancellation.
    pub fn report(&mut self, revision: u64, event: Event<'_>) -> Result<Step, Error> {
        use Event::*;
        use Step::*;
        if revision != self.revision || matches!(self.step, Done(_)) {
            return Err(Error::Stale);
        }
        self.step = match (self.step, event) {
            (ConfirmReplacement, Confirm(true)) => self.first(),
            (ConfirmReplacement, Confirm(false))
            | (ResolveSystemWinget | Stage(_) | RecheckMsi(_), Cancelled) => {
                Done(Completion::Cancelled)
            }
            (ResolveSystemWinget, SystemWingetVerified) => Install(Method::Winget),
            (ResolveSystemWinget, SourceFailed(_)) => Stage(Slot::First),
            (Stage(slot) | RecheckMsi(slot), Checked { publisher, version }) => {
                let valid = publisher.valid(self.platform);
                let version = local_version(version);
                if !valid || version.is_none() {
                    self.fallback(self.package(slot), Failure::PackageInvalid)
                } else if self.platform != Platform::Windows {
                    if version == release_version(PINNED_VERSION) {
                        Install(Method::Archive(slot))
                    } else {
                        self.fallback(self.package(slot), Failure::WrongVersion)
                    }
                } else if matches!(self.step, Stage(_)) {
                    self.staged = version;
                    RecheckMsi(slot)
                } else if self.staged == version {
                    Install(Method::Msi(slot))
                } else {
                    self.fallback(self.package(slot), Failure::PackageInvalid)
                }
            }
            (Stage(slot) | RecheckMsi(slot), SourceFailed(reason)) => {
                self.fallback(self.package(slot), reason)
            }
            (Install(method), Exit(0)) => Recheck(method),
            (Install(Method::Msi(_)), Exit(3010)) => Done(Completion::RestartRequired),
            (Install(Method::Msi(_) | Method::Winget), Exit(1602 | 1223)) => {
                Done(Completion::Cancelled)
            }
            (Install(Method::Msi(_) | Method::Winget), Exit(1618)) => {
                Done(Completion::Failed(Failure::ActiveBusy))
            }
            (Install(method), Exit(_)) => self.fallback(method, Failure::NoSource),
            (Install(method), SourceFailed(reason)) => self.fallback(method, reason),
            (
                Recheck(method),
                Inspected {
                    location,
                    publisher,
                    installed_version,
                    active,
                },
            ) => self.inspect(method, location, publisher, installed_version, active),
            (Recheck(method), SourceFailed(reason)) => self.invalid(method, reason),
            (Restore(slot, reason), Restored) => self.fallback(Method::Archive(slot), reason),
            (Restore(_, _), SourceFailed(_)) => Done(Completion::RecoveryRequired),
            (RecheckPrevious, Previous(local)) if local.node().ready() => self.ready(local, None),
            (RecheckPrevious, Previous(_) | SourceFailed(_)) => {
                Done(Completion::Failed(Failure::NodeUnusable))
            }
            _ => return Err(Error::UnexpectedEvent),
        };
        self.revision += 1;
        Ok(self.step)
    }
}
