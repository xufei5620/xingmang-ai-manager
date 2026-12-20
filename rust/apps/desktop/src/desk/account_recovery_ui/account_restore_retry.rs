//! Pure decision module mirroring `electron/account-restore-retry.ts` (`accountRestoreRetryDelaysMs`,
//! `resolveAccountRestoreRetryDelay`, `AccountRestoreRetry`, `createAccountRestoreRetry`) & tests.

/// Backoff delays (ms): 30s, 2min, then 5min indefinitely while stalled (no attempt cap).
pub const ACCOUNT_RESTORE_RETRY_DELAYS_MS: [u64; 3] = [30_000, 120_000, 300_000];
pub fn resolve_account_restore_retry_delay(attempt: i32) -> u64 {
    ACCOUNT_RESTORE_RETRY_DELAYS_MS
        [attempt.clamp(0, (ACCOUNT_RESTORE_RETRY_DELAYS_MS.len() - 1) as i32) as usize]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScheduledTimer {
    pub epoch: u64,
    pub delay_ms: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestoreToken {
    pub epoch: u64,
    pub attempt: i32,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryState {
    Active,
    Suspended,
    Disposed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreOutcome {
    Restored,
    Invalidated,
    Failed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FireDecision {
    IgnoredStale,
    StoppedNotStalled,
    StartRestore(RestoreToken),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleDecision {
    IgnoredStale,
    Settled {
        failed_attempt: Option<i32>,
        next: Option<ScheduledTimer>,
    },
}

#[derive(Debug)]
pub struct AccountRestoreRetry {
    state: RetryState,
    attempt: i32,
    epoch: u64,
    pending_timer: Option<u64>,
    in_flight: Option<RestoreToken>,
}

impl AccountRestoreRetry {
    pub fn new() -> Self {
        Self {
            state: RetryState::Active,
            attempt: 0,
            epoch: 0,
            pending_timer: None,
            in_flight: None,
        }
    }
    pub fn state(&self) -> RetryState {
        self.state
    }
    fn next_epoch(&mut self) -> u64 {
        self.epoch += 1;
        self.epoch
    }
    pub fn schedule(&mut self, stalled: bool) -> Option<ScheduledTimer> {
        if self.state != RetryState::Active
            || self.in_flight.is_some()
            || self.pending_timer.is_some()
            || !stalled
        {
            return None;
        }
        let epoch = self.next_epoch();
        self.pending_timer = Some(epoch);
        Some(ScheduledTimer {
            epoch,
            delay_ms: resolve_account_restore_retry_delay(self.attempt),
        })
    }
    pub fn fire_timer(&mut self, timer_epoch: u64, stalled: bool) -> FireDecision {
        if self.pending_timer.take_if(|e| *e == timer_epoch).is_none() {
            return FireDecision::IgnoredStale;
        }
        if self.state != RetryState::Active || !stalled {
            return FireDecision::StoppedNotStalled;
        }
        let req = RestoreToken {
            epoch: self.next_epoch(),
            attempt: self.attempt,
        };
        self.attempt = self.attempt.saturating_add(1);
        self.in_flight = Some(req);
        FireDecision::StartRestore(req)
    }
    pub fn finish_restore(
        &mut self,
        token: RestoreToken,
        outcome: RestoreOutcome,
        stalled: bool,
    ) -> SettleDecision {
        if self.in_flight.take_if(|r| *r == token).is_none() {
            return SettleDecision::IgnoredStale;
        }
        SettleDecision::Settled {
            failed_attempt: matches!(outcome, RestoreOutcome::Failed).then_some(token.attempt),
            next: self.schedule(stalled),
        }
    }
    pub fn suspend_for_quit(&mut self) -> Option<u64> {
        if self.state == RetryState::Disposed {
            return None;
        }
        self.state = RetryState::Suspended;
        self.pending_timer.take()
    }
    pub fn resume_after_aborted_quit(&mut self, stalled: bool) -> Option<ScheduledTimer> {
        if self.state != RetryState::Suspended {
            return None;
        }
        self.state = RetryState::Active;
        self.schedule(stalled)
    }
    pub fn dispose(&mut self) -> Option<u64> {
        let cancelled = self.suspend_for_quit();
        self.state = RetryState::Disposed;
        self.in_flight = None;
        cancelled
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fire(r: &mut AccountRestoreRetry, t: ScheduledTimer) -> RestoreToken {
        match r.fire_timer(t.epoch, true) {
            FireDecision::StartRestore(req) => req,
            d => panic!("{d:?}"),
        }
    }
    fn start(r: &mut AccountRestoreRetry) -> RestoreToken {
        let t = r.schedule(true).unwrap();
        fire(r, t)
    }
    fn next_of(d: SettleDecision, fail: Option<i32>) -> Option<ScheduledTimer> {
        match d {
            SettleDecision::Settled {
                failed_attempt,
                next,
            } => {
                assert_eq!(failed_attempt, fail);
                next
            }
            _ => panic!("{d:?}"),
        }
    }

    #[test]
    fn backoff_progression_and_stale_rejection() {
        assert_eq!(ACCOUNT_RESTORE_RETRY_DELAYS_MS, [30_000, 120_000, 300_000]);
        assert_eq!(
            [-1, 0, 1, 2, 3, 10, i32::MAX].map(resolve_account_restore_retry_delay),
            [30_000, 30_000, 120_000, 300_000, 300_000, 300_000, 300_000]
        );
        let mut r = AccountRestoreRetry::new();
        let mut cur = r.schedule(true).unwrap();
        assert_eq!(r.schedule(true), None);
        for (i, ms) in [(0, 30_000), (1, 120_000), (2, 300_000), (3, 300_000)] {
            assert_eq!(cur.delay_ms, ms);
            let req = fire(&mut r, cur);
            assert_eq!(
                (req.attempt, r.schedule(true), r.fire_timer(cur.epoch, true)),
                (i, None, FireDecision::IgnoredStale)
            );
            assert_eq!(
                r.finish_restore(
                    RestoreToken {
                        epoch: 999,
                        attempt: i
                    },
                    RestoreOutcome::Failed,
                    true
                ),
                SettleDecision::IgnoredStale
            );
            cur = next_of(r.finish_restore(req, RestoreOutcome::Failed, true), Some(i)).unwrap();
            assert_eq!(
                r.finish_restore(req, RestoreOutcome::Failed, true),
                SettleDecision::IgnoredStale
            );
        }
        let req = fire(&mut r, cur);
        assert_eq!(
            (
                cur.delay_ms,
                next_of(r.finish_restore(req, RestoreOutcome::Restored, false), None)
            ),
            (300_000, None)
        );
    }

    #[test]
    fn stops_on_not_stalled_invalidated_and_user_intervention() {
        let mut r = AccountRestoreRetry::new();
        assert_eq!(r.schedule(false), None);
        let t0 = r.schedule(true).unwrap();
        assert_eq!(
            (r.fire_timer(t0.epoch, false), r.fire_timer(t0.epoch, true)),
            (FireDecision::StoppedNotStalled, FireDecision::IgnoredStale)
        );
        let t1 = r.schedule(true).unwrap();
        let req0 = fire(&mut r, t1);
        assert_eq!(
            (
                t1.delay_ms,
                next_of(
                    r.finish_restore(req0, RestoreOutcome::Failed, false),
                    Some(0)
                )
            ),
            (30_000, None)
        );
        let req1 = start(&mut r);
        assert_eq!(
            next_of(
                r.finish_restore(req1, RestoreOutcome::Invalidated, false),
                None
            ),
            None
        );
    }

    #[test]
    fn suspend_resume_inflight_and_dispose() {
        let mut s = AccountRestoreRetry::new();
        let sreq0 = start(&mut s);
        let st1 = next_of(
            s.finish_restore(sreq0, RestoreOutcome::Failed, true),
            Some(0),
        )
        .unwrap();
        assert_eq!(
            (
                st1.delay_ms,
                s.suspend_for_quit(),
                s.state(),
                s.schedule(true),
                s.fire_timer(st1.epoch, true)
            ),
            (
                120_000,
                Some(st1.epoch),
                RetryState::Suspended,
                None,
                FireDecision::IgnoredStale
            )
        );
        let st2 = s.resume_after_aborted_quit(true).unwrap();
        assert_eq!(
            (
                s.state(),
                st2.delay_ms,
                s.resume_after_aborted_quit(true),
                s.fire_timer(st1.epoch, true)
            ),
            (
                RetryState::Active,
                120_000,
                None,
                FireDecision::IgnoredStale
            )
        );
        let sreq1 = fire(&mut s, st2);
        assert_eq!(
            (
                sreq1.attempt,
                s.suspend_for_quit(),
                next_of(
                    s.finish_restore(sreq1, RestoreOutcome::Failed, true),
                    Some(1)
                )
            ),
            (1, None, None)
        );
        assert_eq!(s.resume_after_aborted_quit(true).unwrap().delay_ms, 300_000);
        assert!(s.suspend_for_quit().is_some() && s.resume_after_aborted_quit(false).is_none());
        let (mut w, mut d) = (AccountRestoreRetry::new(), AccountRestoreRetry::new());
        let wreq = start(&mut w);
        assert_eq!(
            (w.suspend_for_quit(), w.resume_after_aborted_quit(true)),
            (None, None)
        );
        let wn = next_of(
            w.finish_restore(wreq, RestoreOutcome::Invalidated, true),
            None,
        )
        .unwrap();
        let wreq2 = fire(&mut w, wn);
        assert_eq!(
            (
                wn.delay_ms,
                w.dispose(),
                w.state(),
                w.suspend_for_quit(),
                w.resume_after_aborted_quit(true),
                w.schedule(true)
            ),
            (120_000, None, RetryState::Disposed, None, None, None)
        );
        assert_eq!(
            w.finish_restore(wreq2, RestoreOutcome::Failed, true),
            SettleDecision::IgnoredStale
        );
        let dt = d.schedule(true).unwrap();
        assert_eq!(
            (d.dispose(), d.fire_timer(dt.epoch, true)),
            (Some(dt.epoch), FireDecision::IgnoredStale)
        );
    }
}
