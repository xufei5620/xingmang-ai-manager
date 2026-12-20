use super::*;
use std::fs;
use tempfile::tempdir;

fn account(realm: Realm, id: u64) -> AccountId {
    AccountId::new(realm, id).unwrap()
}
fn pending() -> Pending {
    Pending {
        tool: Tool::Codex,
        old_id: 17,
        phase: Phase::Revoking,
        limits: ManagedLimits {
            quota: ManagedQuota::Remaining(123456),
            expires_at: Some(1767312000),
        },
    }
}
#[test]
fn only_exact_compare_and_swap_advances_a_single_slot_across_logins() {
    let root = tempdir().unwrap();
    let base = root.path();
    let user = account(Realm::Xingmang, 7);
    assert!(entries(base, user).unwrap().is_empty());
    assert_eq!(fs::read_dir(base).unwrap().count(), 0);
    let before = pending();
    change(base, user, None, Some(before)).unwrap();
    let other = Pending {
        tool: Tool::Claude,
        old_id: 20,
        ..before
    };
    change(base, user, None, Some(other)).unwrap();
    let after = Pending {
        phase: Phase::Removed,
        ..before
    };
    change(base, user, Some(before), Some(after)).unwrap();
    assert!(change(base, user, Some(before), None).is_err());
    assert!(get(base, user, Tool::Codex).unwrap() == Some(after));
    assert!(entries(base, account(Realm::Legacy, 7)).unwrap().is_empty());
    assert!(
        entries(base, account(Realm::Xingmang, 8))
            .unwrap()
            .is_empty()
    );
    change(base, user, Some(after), None).unwrap();
    assert!(entries(base, user).unwrap() == [other]);
}

#[test]
fn invalid_or_damaged_records_never_fall_back_to_unlimited() {
    let root = tempdir().unwrap();
    let base = root.path();
    let user = account(Realm::Legacy, 7);
    for bad in [
        Pending {
            old_id: 0,
            ..pending()
        },
        Pending {
            tool: Tool::AntigravityCli,
            ..pending()
        },
        Pending {
            phase: Phase::Issued { id: 17 },
            ..pending()
        },
        Pending {
            limits: ManagedLimits {
                quota: ManagedQuota::Unknown,
                expires_at: None,
            },
            ..pending()
        },
    ] {
        assert!(change(base, user, None, Some(bad)).is_err());
    }
    workspace_state::replace(base, Slot::KeyReplacement(user), br#"{"version":1}"#, None).unwrap();
    assert!(get(base, user, Tool::Codex).is_err());
    assert!(change(base, user, None, Some(pending())).is_err());
}

#[test]
fn exhausted_balances_remain_capped_and_expiration_requires_explicit_resolution() {
    let mut record = pending();
    record.limits.quota = ManagedQuota::Remaining(0);
    assert_eq!(
        record.inherited(Realm::Xingmang, 1).unwrap().quota,
        ManagedQuota::Remaining(1)
    );
    assert_eq!(
        record.inherited(Realm::Legacy, 1).unwrap().quota,
        ManagedQuota::Remaining(10_000)
    );
    assert_eq!(
        record.inherited(Realm::Legacy, 1767312000),
        Err(ManagedError::Expired)
    );
    record.limits.quota = ManagedQuota::Remaining(500);
    assert_eq!(
        record.inherited(Realm::Legacy, 1).unwrap().quota,
        ManagedQuota::Remaining(10_000)
    );
    assert_eq!(
        record.inherited(Realm::Xingmang, 1).unwrap().quota,
        ManagedQuota::Remaining(500)
    );
}
