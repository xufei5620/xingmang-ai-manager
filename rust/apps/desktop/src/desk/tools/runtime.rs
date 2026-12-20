//! An explicit, single-source Node.js package check. No installation,
//! activation, npm command, account request or system configuration change.
use super::*;
use distribution::node_sources::{Local, NodeProgress, Platform, Purpose, Target as NodeTarget};
use xingmang_install_core::runtime::{Method, Slot, Step};
use xingmang_storage::tools::Lock;

pub(super) const CANCELLED: &str = "已取消 Node.js 安装包核验，未安装运行环境。";
pub(super) const OFFLINE: &str = "界面演练不会下载或运行 Node.js，也不会写入本机文件。";
const CLEANUP: &str = "未能确认 Node.js 暂存文件已清理。请关闭占用文件的程序后重试。";
const SOURCE_FAILED: &str = "所选来源下载或校验失败，未切换其他来源。可重新选择后再核验。";
const CHANGED: &str = "运行环境核验条件已变化，请重新确认。";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Source {
    Official,
    Mirror,
}

impl Source {
    fn order(self) -> Order {
        match self {
            Self::Official => Order::OfficialFirst,
            Self::Mirror => Order::MirrorFirst,
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Official => "Node.js 官网",
            Self::Mirror => "国内镜像",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Review {
    pub(super) platform: Platform,
    pub(super) target: NodeTarget,
    pub(super) source: Source,
}

impl Review {
    fn for_host(platform: Platform, arch: &str, order: Order) -> Option<Self> {
        if !matches!(platform, Platform::Windows | Platform::Mac) {
            return None;
        }
        Some(Self {
            platform,
            target: NodeTarget::new(platform, arch).ok()?,
            source: if order == Order::MirrorFirst {
                Source::Mirror
            } else {
                Source::Official
            },
        })
    }

    pub(super) fn current(order: Order) -> Option<Self> {
        Self::for_host(planner::current_platform()?, std::env::consts::ARCH, order)
    }

    fn matches_host(self) -> bool {
        Self::current(self.source.order()) == Some(self)
    }

    fn accepts(self, step: Step) -> bool {
        matches!(
            (self.platform, step),
            (Platform::Windows, Step::Install(Method::Msi(Slot::First)))
                | (Platform::Mac, Step::Install(Method::Archive(Slot::First)))
        )
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Report {
    pub(super) review: Review,
    pub(super) version: String,
    pub(super) bytes: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Phase {
    Preparing(NodeProgress),
    Rechecking,
    Cleaning,
}

// Both Order variants normally retry the other host. The backend announces
// each attempt before its first read and checks cancellation before every GET.
#[derive(Default)]
struct SourceGuard {
    started: bool,
    blocked: bool,
}

impl SourceGuard {
    fn accepts(&mut self, stage: NodeProgress, stop: &AtomicBool) -> bool {
        if stage == NodeProgress::Resolving && std::mem::replace(&mut self.started, true) {
            self.blocked = !stop.swap(true, Ordering::AcqRel);
        }
        !stop.load(Ordering::Acquire)
    }
}

#[derive(Clone)]
pub(super) struct Job {
    pub(super) review: Review,
    phase: Arc<Mutex<Phase>>,
}

impl Job {
    pub(super) fn new(review: Review) -> Self {
        Self {
            review,
            phase: Arc::new(Mutex::new(Phase::Preparing(NodeProgress::Resolving))),
        }
    }

    pub(super) fn phase(&self) -> Phase {
        *self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn publish(&self, phase: Phase) {
        *self.phase.lock().unwrap_or_else(|e| e.into_inner()) = phase;
    }

    pub(super) fn run(self, root: &Path, stop: &AtomicBool) -> Result<Report> {
        if cfg!(any(test, feature = "ui-tests")) {
            return Err(OFFLINE);
        }
        if !self.review.matches_host() {
            return Err(CHANGED);
        }
        if stop.load(Ordering::Acquire) {
            return Err(CANCELLED);
        }
        xingmang_storage::tools::ensure_private(root)?;
        self.with_staging(root, |dir| self.verify(dir, stop))
    }

    // Trial owns only its fresh directory. It also cleans failed or cancelled
    // preparations (including retries for files briefly locked by Windows).
    fn with_staging<T>(&self, base: &Path, check: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
        // Serialize with other processes using the same preview root. Keep
        // the claim through cleanup, even after cancellation or a bad digest.
        let claim = Lock::acquire(base)?;
        let trial =
            distribution::Trial::new(base).map_err(|_| "无法创建 Node.js 核验暂存目录。")?;
        let dir = trial.path();
        let result = xingmang_storage::tools::ensure_private(&dir).and_then(|_| check(&dir));
        self.publish(Phase::Cleaning);
        trial.close().map_err(|_| CLEANUP)?;
        claim.check(base)?;
        result
    }

    fn verify(&self, dir: &Path, stop: &AtomicBool) -> Result<Report> {
        let target = self.review.target;
        // File hints are not proof that the local runtime works. This
        // independent check never enters winget or dispatches an install.
        let mut flow = target.workflow(Local::default(), Purpose::Prepare, false, None);
        let mut guard = SourceGuard::default();
        let node = target
            .prepare_node(&mut flow, self.review.source.order(), dir, stop, |stage| {
                if guard.accepts(stage, stop) {
                    self.publish(Phase::Preparing(stage));
                }
            })
            .map_err(|error| {
                if guard.blocked {
                    SOURCE_FAILED
                } else if stop.load(Ordering::Acquire) {
                    CANCELLED
                } else {
                    error
                }
            })?;
        self.publish(Phase::Rechecking);
        let result = if node.target() != target || !self.review.accepts(flow.current().1) {
            Err(CHANGED)
        } else {
            node.recheck(stop).map(|()| Report {
                review: self.review,
                version: node.version().to_owned(),
                bytes: node.bytes(),
            })
        };
        self.publish(Phase::Cleaning);
        node.close().map_err(|_| CLEANUP)?;
        if stop.load(Ordering::Acquire) {
            Err(CANCELLED)
        } else {
            result
        }
    }
}

impl Desk {
    fn can_check_runtime(&self, cx: &App) -> bool {
        self.nav.page() == Page::Manage && !self.manager.busy() && !self.manager.composing(cx)
    }

    pub(super) fn request_runtime(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.can_check_runtime(cx) || self.manager.confirming() {
            return;
        }
        let Some(review) = Review::current(self.manager.order) else {
            return;
        };
        self.manager.pending = Some(Pending::Runtime(review));
        self.scrolls[Page::Manage as usize].scroll_to_item(0);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn runtime_source(&mut self, source: Source, cx: &mut Context<Self>) {
        if self.can_check_runtime(cx)
            && let Some(Pending::Runtime(review)) = &mut self.manager.pending
        {
            review.source = source;
            cx.notify();
        }
    }

    pub(super) fn approve_runtime(
        &mut self,
        review: Review,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_check_runtime(cx)
            || !matches!(self.manager.pending, Some(Pending::Runtime(now)) if now == review)
        {
            return;
        }
        if !review.matches_host() {
            self.manager.pending = None;
            self.manager.mark(CHANGED, true);
            cx.notify();
            return;
        }
        self.manager.pending = None;
        self.work_on_tool(Work::Runtime(Job::new(review)), w, cx);
    }

    pub(super) fn cancel_runtime(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(active) = &self.manager.active
            && active.status == Activity::Runtime
            && let Some(job) = &active.runtime
            && job.phase() != Phase::Cleaning
        {
            active.cancel.store(true, Ordering::Release);
            cx.notify();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows() -> Review {
        Review::for_host(Platform::Windows, "x86_64", Order::Auto).unwrap()
    }

    #[test]
    fn runtime_support_matches_the_host_and_does_not_offer_linux_installation() {
        for platform in [Platform::Windows, Platform::Mac] {
            for (arch, expected) in [("x86_64", "x64"), ("aarch64", "arm64")] {
                let review = Review::for_host(platform, arch, Order::Auto).unwrap();
                assert_eq!(review.target.architecture(), expected);
                assert_eq!(review.source, Source::Official);
                let mirror = Review::for_host(platform, arch, Order::MirrorFirst).unwrap();
                assert_eq!(mirror.source.order(), Order::MirrorFirst);
                assert_eq!(review.source.order(), Order::OfficialFirst);
                let flow = review
                    .target
                    .workflow(Local::default(), Purpose::Prepare, false, None);
                assert_eq!(flow.current().1, Step::Stage(Slot::First));
            }
            assert_eq!(Review::for_host(platform, "i686", Order::Auto), None);
        }
        assert_eq!(
            Review::for_host(Platform::Linux, "x86_64", Order::Auto),
            None
        );
        assert!(!Activity::Runtime.changes_inventory());
    }

    #[test]
    fn verified_package_is_bound_to_the_reviewed_platform_and_single_source() {
        let win = windows();
        let mac = Review::for_host(Platform::Mac, "aarch64", Order::OfficialFirst).unwrap();
        for (review, allowed, wrong) in [
            (win, Method::Msi(Slot::First), Method::Archive(Slot::First)),
            (mac, Method::Archive(Slot::First), Method::Msi(Slot::First)),
        ] {
            assert!(review.accepts(Step::Install(allowed)));
            assert!(!review.accepts(Step::Install(wrong)));
            assert!(!review.accepts(Step::Install(Method::Winget)));
            assert!(!review.accepts(Step::Install(Method::Archive(Slot::Fallback))));
            assert!(!review.accepts(Step::Install(Method::Msi(Slot::Fallback))));
            assert!(!review.accepts(Step::RecheckMsi(Slot::First)));
        }
    }

    #[test]
    fn second_source_is_blocked_before_the_first_read_and_cancellation_is_distinct() {
        for user_cancelled in [false, true] {
            let stop = AtomicBool::new(false);
            let mut guard = SourceGuard::default();
            assert!(guard.accepts(NodeProgress::Resolving, &stop));
            assert!(guard.accepts(NodeProgress::Verifying, &stop));
            assert!(!stop.load(Ordering::Acquire));
            stop.store(user_cancelled, Ordering::Release);
            assert!(!guard.accepts(NodeProgress::Resolving, &stop));
            assert!(stop.load(Ordering::Acquire));
            assert_eq!(guard.blocked, !user_cancelled);
        }
    }

    #[test]
    fn another_tools_process_blocks_preparation_before_staging() {
        let temp = tempfile::tempdir().unwrap();
        let claim = Lock::acquire(temp.path()).unwrap();
        let job = Job::new(windows());
        let result: Result<()> = job.with_staging(temp.path(), |_| panic!("unexpected staging"));
        assert!(result.is_err());
        claim.check(temp.path()).unwrap();
        drop(claim);
        job.with_staging(temp.path(), |_| Ok(())).unwrap();
    }

    #[test]
    fn runtime_staging_is_cleaned_on_failure_cancellation_and_success() {
        let temp = tempfile::tempdir().unwrap();
        let keep = temp.path().join("existing");
        std::fs::write(&keep, b"unchanged").unwrap();
        drop(Lock::acquire(temp.path()).unwrap());
        let original_count = std::fs::read_dir(temp.path()).unwrap().count();
        for expected in [Ok(()), Err(CANCELLED), Err("复检失败")] {
            let job = Job::new(windows());
            let result = job.with_staging(temp.path(), |dir| {
                assert!(dir.starts_with(temp.path()) && dir != temp.path());
                assert!(Lock::acquire(temp.path()).is_err());
                std::fs::write(dir.join("temporary"), b"fixture").unwrap();
                expected
            });
            assert_eq!(result, expected);
            assert_eq!(job.phase(), Phase::Cleaning);
            assert_eq!(std::fs::read(&keep).unwrap(), b"unchanged");
            assert_eq!(
                std::fs::read_dir(temp.path()).unwrap().count(),
                original_count
            );
        }
    }

    #[test]
    fn offline_runtime_worker_stops_before_creating_the_preview_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("preview");
        let job = Job::new(windows());
        let cancel = Arc::new(AtomicBool::new(false));
        let run = || {
            Work::Runtime(job.clone()).perform(
                &root,
                Tool::Codex,
                false,
                &cancel,
                &Mutex::new(Stage::Preparing),
                &Mutex::new(official::Stage::CheckingVersion),
            )
        };
        assert!(matches!(run(), Err(OFFLINE)));
        cancel.store(true, Ordering::Release);
        assert!(matches!(run(), Err(CANCELLED)));
        assert!(!root.exists());
    }
}
