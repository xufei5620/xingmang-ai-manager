//! Review freezes the selection and the login. Only the verifier identifies
//! which source actually supplied the file. Installation must reuse that one.
use super::*;
use distribution::desktop_sources::{Source, Target as PackageTarget};
use std::sync::Weak;
use xingmang_account_service::installation::Installation;

pub(super) const CHANGED: &str = "账号、工具或下载来源已变化，请重新核对安装包。";
pub(super) const STALE_WARNING: &str =
    "首次读取的星芒清单已过期，官网未能提供可用安装包。此版本可能落后于官网。";

pub(super) fn production_enabled() -> bool {
    cfg!(all(
        feature = "online-account",
        not(any(feature = "ui-tests", test))
    ))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Selection {
    order: Order,
    bucket: bool,
    stale_retry: bool,
}

impl Selection {
    fn for_account(tool: Tool, order: Order, supported: bool, live: bool) -> Self {
        let bucket = supported && live && order != Order::OfficialFirst;
        Self {
            order,
            bucket,
            stale_retry: bucket && matches!(tool, Tool::CodexDesktop | Tool::AntigravityDesktop),
        }
    }

    pub(super) fn bucket_first(self) -> bool {
        self.bucket
    }

    pub(super) fn label(self) -> &'static str {
        if self.bucket {
            "星芒下载源优先，官网备用"
        } else {
            "仅官方直连"
        }
    }

    pub(super) fn detail(self) -> &'static str {
        if self.stale_retry {
            "有下载资格时优先使用星芒下载源。清单过期会先试官网，官网不可用时可能核验较早的包。"
        } else if self.bucket {
            "有下载资格时优先使用星芒下载源，无法取包时可改用官网。"
        } else if self.order == Order::OfficialFirst {
            "已选择官方源，本次只向厂商获取安装包。"
        } else {
            "星芒下载源需登录并支持当前应用和系统。本次只向厂商获取安装包。"
        }
    }

    fn accepts(self, source: Source) -> bool {
        match source {
            Source::Official => true,
            Source::Bucket => self.bucket,
            Source::StaleBucket => self.stale_retry,
            Source::Winget(_) => false,
        }
    }
}

pub(super) fn source_label(source: Source) -> &'static str {
    match source {
        Source::Bucket => "星芒下载源",
        Source::StaleBucket => "星芒下载源（备用清单）",
        Source::Official => "官方直连",
        Source::Winget(_) => "不支持的来源",
    }
}

#[derive(Clone)]
pub(super) struct Review {
    pub tool: Tool,
    pub selection: Selection,
    pub owner: Weak<()>,
}

impl Review {
    fn matches(&self, tool: Tool, selection: Selection, owner: &Weak<()>) -> bool {
        self.tool == tool
            && self.selection == selection
            && self.owner.strong_count() != 0
            && self.owner.ptr_eq(owner)
    }

    pub(super) fn accepts(&self, verified: &official::Receipt) -> bool {
        self.accepts_for(verified, std::env::consts::OS)
    }

    fn accepts_for(&self, verified: &official::PackageEvidence, os: &str) -> bool {
        self.selection.accepts(verified.source)
            && verified.bytes > 0
            && !verified.version.trim().is_empty()
            && PackageTarget::new(self.tool, os, verified.target.architecture())
                == Some(verified.target)
    }

    pub(super) fn current(&self, desk: &Desk) -> bool {
        self.matches(
            desk.manager.tool,
            desk.desktop_selection(),
            &desk.account.profile_stamp(),
        )
    }
}

impl Active {
    pub(super) fn cancel_desktop(&self) {
        match self.status {
            Activity::Package => self.cancel.store(true, Ordering::Release),
            Activity::AddDesktop => {
                self.handoff.cancel(&self.cancel);
            }
            _ => {}
        }
    }
}

impl Desk {
    pub(super) fn cancel_stale_desktop(&mut self) {
        if let Some(job) = self.manager.active.as_ref()
            && matches!(job.status, Activity::Package | Activity::AddDesktop)
            && !job.stamp.ptr_eq(&self.account.profile_stamp())
        {
            // Account expiry can also occur without a page transition.
            // A sealed native handoff deliberately cannot be cancelled.
            job.cancel_desktop();
            self.manager.verified = None;
        }
    }

    pub(super) fn desktop_selection(&self) -> Selection {
        let tool = self.manager.tool;
        Selection::for_account(
            tool,
            self.manager.order,
            desktop::bucket_supported(tool),
            production_enabled() && self.account.connected() && self.account.profile().is_some(),
        )
    }

    pub(super) fn package_review(&self) -> Review {
        Review {
            tool: self.manager.tool,
            selection: self.desktop_selection(),
            owner: self.account.profile_stamp(),
        }
    }

    pub(super) fn prepare_package(&self, review: Review, cx: &App) -> Option<Work> {
        self.desktop_action(cx)?;
        if !review.current(self) {
            return None;
        }
        let session = if review.selection.bucket_first() {
            let (session, _, true) = self.account.installation()? else {
                return None;
            };
            Some(session)
        } else {
            None
        };
        Some(Work::Package(Box::new(Job { review, session })))
    }
}

pub(super) struct Job {
    pub review: Review,
    session: Option<Installation>,
}

fn bucket_authorized(eligibility: Eligibility) -> Result<bool> {
    match eligibility {
        Eligibility::Allowed => Ok(true),
        Eligibility::Empty | Eligibility::Unknown => Ok(false),
        Eligibility::Restoring | Eligibility::SignedOut => Err(CHANGED),
    }
}

impl Job {
    pub(super) fn run(
        self,
        root: &Path,
        tool: Tool,
        stop: &AtomicBool,
        package: &Mutex<official::Stage>,
    ) -> Result<Receipt> {
        if cfg!(any(test, feature = "ui-tests")) {
            return Err("界面测试不会下载桌面安装包。");
        }
        let live = || {
            !stop.load(Ordering::Acquire)
                && self.review.owner.strong_count() != 0
                && self.session.as_ref().is_none_or(Installation::current)
        };
        if !live() || tool != self.review.tool {
            return Err(official::CANCELLED);
        }
        let progress = |next| {
            if let Ok(mut current) = package.lock() {
                *current = next;
            }
        };
        // Eligibility may perform account I/O. Never evaluate it in render or
        // on the review click. Public vendor downloads need no account broker.
        let verified = match (&self.session, self.review.selection.bucket_first()) {
            (Some(session), true) if production_enabled() && desktop::bucket_supported(tool) => {
                let eligible = session.eligibility();
                if !live() {
                    return Err(official::CANCELLED);
                }
                if bucket_authorized(eligible)? {
                    official::verify_with_bucket(
                        tool,
                        root,
                        stop,
                        &install::Broker(session),
                        || live() && session.eligibility() == Eligibility::Allowed && live(),
                        progress,
                    )
                } else {
                    official::verify(tool, root, stop, progress)
                }
            }
            (None, false) => official::verify(tool, root, stop, progress),
            _ => Err(CHANGED),
        }?;
        if !live() {
            return Err(official::CANCELLED);
        }
        if !self.review.accepts(&verified) {
            return Err(CHANGED);
        }
        Ok(Receipt::Package(Box::new(desktop_add::Confirmation {
            review: self.review,
            verified,
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Tool::{AntigravityDesktop, ClaudeDesktop, CodexDesktop};
    use distribution::desktop_sources::Winget;

    #[test]
    fn the_selected_order_only_enables_supported_sources_for_a_live_account() {
        assert!(!production_enabled());
        for tool in [CodexDesktop, ClaudeDesktop, AntigravityDesktop] {
            for os in ["windows", "macos"] {
                for order in [Order::Auto, Order::MirrorFirst, Order::OfficialFirst] {
                    for live in [false, true] {
                        let supported = desktop::bucket_supported_for(tool, os, "arm64");
                        let selected = Selection::for_account(tool, order, supported, live);
                        let bucket = live
                            && order != Order::OfficialFirst
                            && !(tool == ClaudeDesktop && os == "macos");
                        assert_eq!(selected.bucket_first(), bucket);
                        assert_eq!(selected.accepts(Source::Bucket), bucket);
                        assert_eq!(
                            selected.accepts(Source::StaleBucket),
                            bucket && tool != ClaudeDesktop
                        );
                        assert!(selected.accepts(Source::Official));
                        for kind in [Winget::MicrosoftStore, Winget::UserRepository] {
                            assert!(!selected.accepts(Source::Winget(kind)));
                        }
                        assert_eq!(selected.label().contains("星芒下载源"), bucket);
                        assert_eq!(
                            selected.detail().contains("清单过期"),
                            bucket && tool != ClaudeDesktop
                        );
                    }
                }
            }
        }
        assert_ne!(
            source_label(Source::Bucket),
            source_label(Source::StaleBucket)
        );
        assert_ne!(source_label(Source::Official), source_label(Source::Bucket));
    }

    #[test]
    fn only_positive_eligibility_allows_tickets_and_lost_sessions_stop_the_review() {
        assert_eq!(bucket_authorized(Eligibility::Allowed), Ok(true));
        for status in [Eligibility::Unknown, Eligibility::Empty] {
            assert_eq!(bucket_authorized(status), Ok(false));
        }
        for status in [Eligibility::SignedOut, Eligibility::Restoring] {
            assert_eq!(bucket_authorized(status), Err(CHANGED));
        }
    }

    #[test]
    fn a_review_is_bound_to_one_login_tool_and_preference_even_if_routes_look_equal() {
        let owner = Arc::new(());
        let next = Arc::new(());
        let selection = Selection::for_account(CodexDesktop, Order::Auto, true, true);
        let review = Review {
            tool: CodexDesktop,
            selection,
            owner: Arc::downgrade(&owner),
        };
        assert!(review.matches(CodexDesktop, selection, &review.owner));
        assert!(!review.matches(ClaudeDesktop, selection, &review.owner));
        assert!(!review.matches(CodexDesktop, selection, &Arc::downgrade(&next)));
        let changed = Selection::for_account(CodexDesktop, Order::MirrorFirst, true, true);
        assert_eq!(selection.label(), changed.label());
        assert!(!review.matches(CodexDesktop, changed, &review.owner));
        drop(owner);
        assert!(!review.matches(CodexDesktop, selection, &review.owner));
    }

    #[test]
    fn a_receipt_must_match_the_reviewed_application_platform_and_source() {
        let review = Review {
            tool: CodexDesktop,
            selection: Selection::for_account(CodexDesktop, Order::Auto, true, false),
            owner: Weak::new(),
        };
        let fixture = |tool, source, bytes| official::PackageEvidence {
            target: PackageTarget::new(tool, "windows", "x64").unwrap(),
            version: "1.2.3.4".into(),
            bytes,
            sha256: [42; 32],
            source,
        };
        let receipt = fixture(CodexDesktop, Source::Official, 123);
        let other = fixture(ClaudeDesktop, Source::Official, 123);
        let bucket = fixture(CodexDesktop, Source::Bucket, 123);
        let empty = fixture(CodexDesktop, Source::Official, 0);
        assert!(review.accepts_for(&receipt, "windows"));
        assert!(!review.accepts_for(&receipt, "macos"));
        assert!(!review.accepts_for(&other, "windows"));
        assert!(!review.accepts_for(&bucket, "windows"));
        assert!(!review.accepts_for(&empty, "windows"));
    }

    #[test]
    fn a_test_check_stops_before_any_directory_or_network_work() {
        let owner = Arc::new(());
        for cancelled in [true, false] {
            let work = Work::Package(Box::new(Job {
                review: Review {
                    tool: CodexDesktop,
                    selection: Selection::for_account(CodexDesktop, Order::Auto, true, false),
                    owner: Arc::downgrade(&owner),
                },
                session: None,
            }));
            assert_eq!(work.activity(), Activity::Package);
            let result = work.perform(
                Path::new(""),
                CodexDesktop,
                false,
                &Arc::new(AtomicBool::new(cancelled)),
                &Mutex::new(Stage::Preparing),
                &Mutex::new(official::Stage::CheckingVersion),
            );
            assert_eq!(
                result.err(),
                Some(if cancelled {
                    official::CANCELLED
                } else {
                    "界面测试不会下载桌面安装包。"
                })
            );
        }
    }
}
