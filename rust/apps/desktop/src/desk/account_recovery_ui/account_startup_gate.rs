//! Pure startup-gate & restore decision logic (Rust 2024 stdlib only; no I/O, clock, or credentials).
//! Mirrors `electron/account-startup-gate.ts`, `electron/realm-account-service.ts`, and `electron/realm-account.ts`.
use std::ops::RangeInclusive;

pub const DEFAULT_STARTUP_GATE_BUDGET_MS: u64 = 3_000;
pub const DEFAULT_PREPARE_TIMEOUT_MS: u64 = 30_000;
pub const PREPARE_TIMEOUT_RANGE_MS: RangeInclusive<i64> = 1..=120_000;
pub const DEFAULT_STARTUP_RETRY_DELAY_MS: u64 = 3_000;
pub const STARTUP_RETRY_DELAY_RANGE_MS: RangeInclusive<i64> = 0..=10_000;
pub const STARTUP_RETRY_MINIMUM_BUDGET_MS: u64 = 12_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SiteId {
    Solov,
    SolovApi,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestoringAccount {
    pub site: SiteId,
    pub user_id: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RealmErrorCode {
    Invalid,
    Unsupported,
    Disabled,
    Busy,
    Stale,
    SignedOut,
    Storage,
    SavedExpired,
    AccountLimit,
    Network,
    Unavailable,
    Timeout,
    Aborted,
    Unauthorized,
    LoginRejected,
    TwoFactorRequired,
    Protocol,
    OtherPackage,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkFailureReason {
    Offline,
    Dns,
    Tls,
    CertDate,
    Proxy,
    Refused,
    Timeout,
    Intercepted,
    ServiceUnavailable,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreError {
    Realm(RealmErrorCode),
    NewApiNetwork(NetworkFailureReason),
    Other,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreOutcome {
    Valid,
    InvalidSession,
    Error(RestoreError),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreDecision {
    NoActiveSession,
    ForeignPackageUntouched,
    Restored,
    KeepLocalAndRetry(RestoringAccount),
    KeepLocalNoRetry,
    ExpiredSignOut,
    StaleIgnored,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionRestoring {
    None,
    InFlight(Option<RestoringAccount>),
    Retrying(RestoringAccount),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StartupGate {
    settled: bool,
    early: bool,
    released: bool,
    armed_budget_ms: Option<u64>,
}

impl StartupGate {
    pub fn new(budget_ms: i64, offline: bool) -> Self {
        Self {
            settled: false,
            early: offline,
            released: offline,
            armed_budget_ms: (!offline).then_some(budget_ms.max(0) as u64),
        }
    }
    pub fn on_budget_elapsed(&mut self, elapsed_ms: u64) {
        if !self.settled && self.armed_budget_ms.is_some_and(|b| elapsed_ms >= b) {
            self.early = true;
            self.released = true;
            self.armed_budget_ms = None;
        }
    }
    pub fn on_settled(&mut self) {
        self.settled = true;
        self.released = true;
        self.armed_budget_ms = None;
    } // resolved or rejected
    pub fn is_released(&self) -> bool {
        self.released
    }
    pub fn pending(&self) -> bool {
        !self.settled
    }
    pub fn released_early(&self) -> bool {
        self.early
    }
    pub fn armed_budget_ms(&self) -> Option<u64> {
        self.armed_budget_ms
    }
    pub fn restoring_account(&self, active: Option<RestoringAccount>) -> Option<RestoringAccount> {
        (!self.settled).then_some(active).flatten()
    }
    pub fn needs_settled_push(&self, restored: bool, has_stalled: bool) -> bool {
        self.settled && self.early && !restored && !has_stalled
    }
}

pub fn session_restoring(
    gate: StartupGate,
    active: Option<RestoringAccount>,
    stalled: Option<RestoringAccount>,
    authenticated: bool,
) -> SessionRestoring {
    if gate.pending() {
        SessionRestoring::InFlight(gate.restoring_account(active))
    } else if !authenticated {
        stalled.map_or(SessionRestoring::None, SessionRestoring::Retrying)
    } else {
        SessionRestoring::None
    }
}
pub fn validate_restore_budget(
    prepare_timeout_ms: i64,
    retry_delay_ms: i64,
) -> Result<(u64, u64), RealmErrorCode> {
    if PREPARE_TIMEOUT_RANGE_MS.contains(&prepare_timeout_ms)
        && STARTUP_RETRY_DELAY_RANGE_MS.contains(&retry_delay_ms)
    {
        Ok((prepare_timeout_ms as u64, retry_delay_ms as u64))
    } else {
        Err(RealmErrorCode::Invalid)
    }
}
pub fn remaining_budget_ms(budget_ms: u64, elapsed_ms: u64) -> Result<u64, RealmErrorCode> {
    budget_ms
        .checked_sub(elapsed_ms)
        .filter(|&r| r > 0)
        .ok_or(RealmErrorCode::Timeout)
}
pub fn restore_may_recover(err: RestoreError) -> bool {
    !matches!(
        err,
        RestoreError::Realm(
            RealmErrorCode::Invalid
                | RealmErrorCode::Protocol
                | RealmErrorCode::Storage
                | RealmErrorCode::AccountLimit
                | RealmErrorCode::Unsupported
        )
    )
}
pub fn restore_timed_out(err: RestoreError) -> bool {
    matches!(
        err,
        RestoreError::Realm(RealmErrorCode::Timeout)
            | RestoreError::NewApiNetwork(NetworkFailureReason::Timeout)
    )
}
pub fn should_quick_retry(
    err: RestoreError,
    already_retried: bool,
    prepare_timeout_ms: u64,
    first_elapsed_ms: u64,
    retry_delay_ms: u64,
    latest_readable: bool,
) -> Option<u64> {
    if already_retried || !restore_timed_out(err) || !latest_readable {
        return None;
    }
    let remaining = prepare_timeout_ms
        .saturating_sub(first_elapsed_ms)
        .saturating_sub(retry_delay_ms);
    (remaining >= STARTUP_RETRY_MINIMUM_BUDGET_MS).then_some(remaining)
}
pub fn classify_restore(
    saved: Option<RestoringAccount>,
    package_site: Option<SiteId>,
    outcome: RestoreOutcome,
    can_commit_stalled_retry: bool,
) -> RestoreDecision {
    let Some(owner) = saved else {
        return RestoreDecision::NoActiveSession;
    };
    if package_site.is_some_and(|only| only != owner.site) {
        return RestoreDecision::ForeignPackageUntouched;
    }
    if !can_commit_stalled_retry {
        return RestoreDecision::StaleIgnored;
    }
    match outcome {
        RestoreOutcome::Valid => RestoreDecision::Restored,
        RestoreOutcome::InvalidSession
        | RestoreOutcome::Error(RestoreError::Realm(RealmErrorCode::Unauthorized)) => {
            RestoreDecision::ExpiredSignOut
        }
        RestoreOutcome::Error(err) if restore_may_recover(err) && owner.user_id > 0 => {
            RestoreDecision::KeepLocalAndRetry(owner)
        }
        RestoreOutcome::Error(_) => RestoreDecision::KeepLocalNoRetry,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ACC: RestoringAccount = RestoringAccount {
        site: SiteId::Solov,
        user_id: 7,
    };
    const API: RestoringAccount = RestoringAccount {
        site: SiteId::SolovApi,
        user_id: 42,
    };
    #[test]
    fn gate_budget_offline_and_settle_paths() {
        let mut g = StartupGate::new(DEFAULT_STARTUP_GATE_BUDGET_MS as i64, false);
        assert_eq!(
            (
                g.armed_budget_ms(),
                g.is_released(),
                g.pending(),
                g.released_early()
            ),
            (Some(3_000), false, true, false)
        );
        g.on_budget_elapsed(2_999);
        assert!(!g.is_released());
        g.on_settled();
        g.on_budget_elapsed(3_000);
        assert_eq!(
            (
                g.is_released(),
                g.pending(),
                g.released_early(),
                g.armed_budget_ms(),
                g.restoring_account(Some(ACC))
            ),
            (true, false, false, None, None)
        );
        let mut early = StartupGate::new(-50, false);
        assert_eq!(
            (early.armed_budget_ms(), early.is_released()),
            (Some(0), false)
        );
        early.on_budget_elapsed(0);
        assert_eq!(
            (
                early.is_released(),
                early.pending(),
                early.released_early(),
                session_restoring(early, Some(ACC), None, false),
                early.needs_settled_push(false, false)
            ),
            (
                true,
                true,
                true,
                SessionRestoring::InFlight(Some(ACC)),
                false
            )
        );
        early.on_settled();
        assert_eq!(
            (
                early.pending(),
                early.released_early(),
                early.restoring_account(Some(ACC))
            ),
            (false, true, None)
        );
        assert_eq!(
            (
                session_restoring(early, Some(ACC), Some(API), false),
                session_restoring(early, Some(ACC), Some(API), true),
                session_restoring(early, Some(ACC), None, false)
            ),
            (
                SessionRestoring::Retrying(API),
                SessionRestoring::None,
                SessionRestoring::None
            )
        );
        assert_eq!(
            (
                early.needs_settled_push(false, false),
                early.needs_settled_push(true, false),
                early.needs_settled_push(false, true)
            ),
            (true, false, false)
        );
        let mut off = StartupGate::new(3_000, true);
        assert_eq!(
            (
                off.armed_budget_ms(),
                off.is_released(),
                off.pending(),
                off.released_early()
            ),
            (None, true, true, true)
        );
        off.on_settled();
        assert_eq!(
            (off.is_released(), off.pending(), off.released_early()),
            (true, false, true)
        );
    }
    #[test]
    fn budget_validation_and_quick_retry_boundaries() {
        assert_eq!(
            (
                validate_restore_budget(
                    DEFAULT_PREPARE_TIMEOUT_MS as i64,
                    DEFAULT_STARTUP_RETRY_DELAY_MS as i64
                ),
                validate_restore_budget(1, 0),
                validate_restore_budget(120_000, 10_000)
            ),
            (Ok((30_000, 3_000)), Ok((1, 0)), Ok((120_000, 10_000)))
        );
        for (p, d) in [
            (0, 0),
            (-1, 0),
            (120_001, 0),
            (30_000, -1),
            (30_000, 10_001),
        ] {
            assert_eq!(validate_restore_budget(p, d), Err(RealmErrorCode::Invalid));
        }
        assert_eq!(
            (
                remaining_budget_ms(30_000, 29_999),
                remaining_budget_ms(30_000, 30_000),
                remaining_budget_ms(30_000, 31_000)
            ),
            (
                Ok(1),
                Err(RealmErrorCode::Timeout),
                Err(RealmErrorCode::Timeout)
            )
        );
        for err in [
            RestoreError::Realm(RealmErrorCode::Timeout),
            RestoreError::NewApiNetwork(NetworkFailureReason::Timeout),
        ] {
            assert_eq!(
                (
                    should_quick_retry(err, false, 30_000, 15_000, 3_000, true),
                    should_quick_retry(err, false, 30_000, 15_001, 3_000, true)
                ),
                (Some(12_000), None)
            );
            assert_eq!(
                (
                    should_quick_retry(err, false, 5_000, 0, 0, true),
                    should_quick_retry(err, true, 30_000, 0, 0, true),
                    should_quick_retry(err, false, 30_000, 0, 0, false)
                ),
                (None, None, None)
            );
        }
        assert_eq!(
            (
                should_quick_retry(
                    RestoreError::Realm(RealmErrorCode::Unavailable),
                    false,
                    30_000,
                    0,
                    0,
                    true
                ),
                should_quick_retry(
                    RestoreError::NewApiNetwork(NetworkFailureReason::Offline),
                    false,
                    30_000,
                    0,
                    0,
                    true
                )
            ),
            (None, None)
        );
    }
    #[test]
    fn restore_classification_priority_and_all_error_codes() {
        use {
            NetworkFailureReason as N, RealmErrorCode as R, RestoreDecision as D,
            RestoreError as E, RestoreOutcome as O,
        };
        assert_eq!(
            (
                classify_restore(None, None, O::Valid, true),
                classify_restore(Some(API), Some(SiteId::Solov), O::InvalidSession, true),
                classify_restore(Some(API), Some(SiteId::SolovApi), O::Valid, true)
            ),
            (D::NoActiveSession, D::ForeignPackageUntouched, D::Restored)
        );
        for o in [
            O::Valid,
            O::InvalidSession,
            O::Error(E::Realm(R::Unauthorized)),
            O::Error(E::Realm(R::Unavailable)),
        ] {
            assert_eq!(classify_restore(Some(API), None, o, false), D::StaleIgnored);
        }
        assert!(restore_may_recover(E::Realm(R::Unauthorized)));
        assert_eq!(
            (
                classify_restore(Some(API), None, O::InvalidSession, true),
                classify_restore(Some(API), None, O::Error(E::Realm(R::Unauthorized)), true)
            ),
            (D::ExpiredSignOut, D::ExpiredSignOut)
        );
        for code in [
            R::Invalid,
            R::Protocol,
            R::Storage,
            R::AccountLimit,
            R::Unsupported,
        ] {
            assert!(!restore_may_recover(E::Realm(code)));
            assert_eq!(
                classify_restore(Some(API), None, O::Error(E::Realm(code)), true),
                D::KeepLocalNoRetry
            );
        }
        for code in [
            R::Disabled,
            R::Busy,
            R::Stale,
            R::SignedOut,
            R::SavedExpired,
            R::Network,
            R::Unavailable,
            R::Timeout,
            R::Aborted,
            R::LoginRejected,
            R::TwoFactorRequired,
            R::OtherPackage,
        ] {
            assert!(restore_may_recover(E::Realm(code)));
            assert_eq!(
                classify_restore(Some(API), None, O::Error(E::Realm(code)), true),
                D::KeepLocalAndRetry(API)
            );
        }
        for net in [
            N::Offline,
            N::Dns,
            N::Tls,
            N::CertDate,
            N::Proxy,
            N::Refused,
            N::Timeout,
            N::Intercepted,
            N::ServiceUnavailable,
        ] {
            assert_eq!(
                (
                    classify_restore(Some(ACC), None, O::Error(E::NewApiNetwork(net)), true),
                    restore_timed_out(E::NewApiNetwork(net))
                ),
                (D::KeepLocalAndRetry(ACC), net == N::Timeout)
            );
        }
        assert_eq!(
            (
                classify_restore(Some(ACC), None, O::Error(E::Other), true),
                classify_restore(
                    Some(RestoringAccount {
                        site: SiteId::Solov,
                        user_id: 0
                    }),
                    None,
                    O::Error(E::Realm(R::Network)),
                    true
                )
            ),
            (D::KeepLocalAndRetry(ACC), D::KeepLocalNoRetry)
        );
    }
}
