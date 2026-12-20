//! 宿主持有展示数据和后台任务。这里只决定何时开新一轮、哪个结果可以发布。
use std::sync::Arc;

const REUSE_MS: u64 = 15_000;

// A live token remains unique even if a window closes and a new coordinator
// replaces it while the old worker is still running.
#[derive(Clone, Debug)]
pub struct ScanTicket(Arc<()>);

impl PartialEq for ScanTicket {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ScanTicket {}

#[derive(Clone, Debug, Eq, PartialEq)]
#[must_use]
pub enum ScanDecision {
    /// 仅此分支新建后台任务。完成或失败时交回同一张票。
    Start(ScanTicket),
    /// 等待当前任务，沿用其回调。
    Join,
    /// 继续展示刚完成的本轮结果，无需再发布或落盘。
    Reuse,
    /// 静默启动尚未结束，结束后由宿主再次调用 begin。
    Defer,
}

#[derive(Debug, Default)]
enum Phase {
    #[default]
    Initial,
    Cached,
    Waiting,
    Live(u64),
}

#[derive(Debug, Default)]
pub struct ScanTracker {
    phase: Phase,
    active: Option<ScanTicket>,
}

impl ScanTracker {
    /// 只在成功解码旧快照后调用。读取期间实测已经返回、强制刷新或进入安装时丢弃。
    #[must_use]
    pub fn accept_cache(&mut self) -> bool {
        if !matches!(self.phase, Phase::Initial) {
            return false;
        }
        self.phase = Phase::Cached;
        true
    }

    pub fn showing_cache(&self) -> bool {
        matches!(self.phase, Phase::Cached)
    }

    pub fn is_scanning(&self) -> bool {
        self.active.is_some()
    }

    /// 只表示当前代次有实测结果。安装、启动等操作仍需各自独立验证。
    pub fn has_current_result(&self) -> bool {
        matches!(self.phase, Phase::Live(_))
    }

    /// now_ms 使用同一时钟的毫秒读数。倒退时重查，避免陈旧结果长时间命中。
    pub fn begin(&mut self, now_ms: u64, force: bool, quiet: bool) -> ScanDecision {
        if force {
            self.invalidate();
        }
        if quiet {
            return ScanDecision::Defer;
        }
        if self.is_scanning() {
            return ScanDecision::Join;
        }
        if let Phase::Live(then) = self.phase {
            if now_ms.checked_sub(then).is_some_and(|age| age <= REUSE_MS) {
                return ScanDecision::Reuse;
            }
            self.phase = Phase::Waiting;
        }
        let ticket = ScanTicket(Arc::new(()));
        self.active = Some(ticket.clone());
        ScanDecision::Start(ticket)
    }

    /// 返回 true 才能发布、替换展示或保存。本次任务失败应调用 fail。
    #[must_use]
    pub fn finish(&mut self, ticket: ScanTicket, now_ms: u64) -> bool {
        if self.active.as_ref() != Some(&ticket) {
            return false;
        }
        self.active = None;
        self.phase = Phase::Live(now_ms);
        true
    }

    /// 失败不复用，迟到的失败也不能释放新任务。
    #[must_use]
    pub fn fail(&mut self, ticket: ScanTicket) -> bool {
        if self.active.as_ref() != Some(&ticket) {
            return false;
        }
        self.active = None;
        if !self.showing_cache() {
            self.phase = Phase::Waiting;
        }
        true
    }

    /// 安装、卸载开始与结束时各调用一次，包括失败结束。尚在等待的任务未改动本机。
    pub fn invalidate(&mut self) {
        self.active = None;
        self.phase = Phase::Waiting;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ScanDecision::*;

    fn start(scans: &mut ScanTracker, now: u64, force: bool) -> ScanTicket {
        let Start(ticket) = scans.begin(now, force, false) else {
            panic!("expected a new scan")
        };
        assert!(scans.is_scanning());
        assert!(!scans.has_current_result());
        ticket
    }

    #[test]
    fn quiet_start_can_display_a_cache_but_never_completes_a_scan() {
        let mut scans = ScanTracker::default();
        assert!(scans.accept_cache());
        assert!(!scans.accept_cache());
        assert_eq!(scans.begin(0, false, true), Defer);
        assert!(!scans.is_scanning());
        assert!(!scans.has_current_result());
        assert!(scans.showing_cache());
        let first = start(&mut scans, 100, false);
        assert!(scans.showing_cache());
        assert_eq!(scans.begin(101, false, false), Join);
        assert!(scans.finish(first, 120));
        assert!(!scans.showing_cache());
        assert!(scans.has_current_result());
        assert!(!scans.accept_cache());
    }

    #[test]
    fn a_late_cache_never_replaces_a_completed_or_forced_scan() {
        let mut scans = ScanTracker::default();
        let plain = start(&mut scans, 100, false);
        assert!(scans.accept_cache());
        let force = start(&mut scans, 101, true);
        assert!(!scans.showing_cache());
        assert!(!scans.accept_cache());
        assert!(!scans.fail(plain.clone()));
        assert_eq!(scans.begin(102, false, false), Join);
        assert!(scans.finish(force.clone(), 120));
        assert!(!scans.finish(plain, 121));
        assert!(!scans.finish(force, 122));
        assert!(!scans.accept_cache());
        assert_eq!(scans.begin(123, false, false), Reuse);

        let mut early = ScanTracker::default();
        let first = start(&mut early, 0, false);
        assert!(early.finish(first, 1));
        assert!(!early.accept_cache());
    }

    #[test]
    fn the_reuse_window_starts_at_completion_and_does_not_slide() {
        let mut scans = ScanTracker::default();
        let first = start(&mut scans, 0, false);
        assert!(scans.finish(first, 60_000));
        assert_eq!(scans.begin(75_000, false, false), Reuse);
        let next = start(&mut scans, 75_001, false);
        assert!(scans.finish(next, 80_000));
        let rollback = start(&mut scans, 79_999, false);
        assert!(scans.fail(rollback));
        let retry = start(&mut scans, 80_001, false);
        assert!(scans.finish(retry, 80_002));
        let manual = start(&mut scans, 80_003, true);
        assert!(scans.fail(manual));
        assert!(!scans.has_current_result());
        let _ = start(&mut scans, 80_004, false);
    }

    #[test]
    fn installation_start_and_end_each_invalidate_pending_and_completed_results() {
        let mut scans = ScanTracker::default();
        let before = start(&mut scans, 10, false);
        scans.invalidate();
        assert!(!scans.accept_cache());
        assert!(!scans.is_scanning());
        let during = start(&mut scans, 11, false);
        assert!(!scans.finish(before, 12));
        assert!(scans.finish(during, 13));
        scans.invalidate();
        assert!(!scans.has_current_result());
        let after = start(&mut scans, 14, false);
        let mut other = ScanTracker::default();
        let other_ticket = start(&mut other, 14, false);
        assert!(!scans.finish(other_ticket.clone(), 15));
        assert!(other.finish(other_ticket, 15));
        assert!(scans.finish(after, 16));
    }

    #[test]
    fn a_forced_refresh_deferred_by_startup_cannot_reuse_the_previous_result() {
        let mut scans = ScanTracker::default();
        let first = start(&mut scans, 0, false);
        assert!(scans.finish(first, 10));
        assert_eq!(scans.begin(11, true, true), Defer);
        assert!(!scans.has_current_result());
        assert!(!scans.accept_cache());
        let _ = start(&mut scans, 12, false);
    }
}
