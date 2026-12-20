use super::*;
use crate::Line;
use std::path::Path;
use xingmang_cli_config::managed::{
    ManagedLimits,
    replacement::{self as journal, Pending, Phase},
};

fn link(m: &KeyManager, root: &Path) {
    let scope = Scope {
        account: m.account(),
        generation: 42,
    };
    let linked = m.permit.link(
        root,
        Request::installed(Tool::Codex, scope, 1),
        Line::Direct,
        &AtomicBool::new(false),
    );
    assert!(linked.outcome.report.linked(), "{:?}", linked.problem);
}
fn row(m: &KeyManager, root: &Path, id: u64) -> Key {
    m.list_for_tools(&Query::default(), root, 42)
        .unwrap()
        .keys
        .into_iter()
        .find(|r| r.id() == id)
        .unwrap()
}
fn pending(m: &KeyManager, root: &Path) -> Replacement {
    let mut items = m.replacements(Some(root), 42).unwrap();
    assert_eq!(items.len(), 1);
    items.pop().unwrap()
}
fn old() -> Pending {
    Pending {
        tool: Tool::Codex,
        old_id: 101,
        limits: ManagedLimits {
            quota: ManagedQuota::Remaining(250_000),
            expires_at: None,
        },
        phase: Phase::Removed,
    }
}

#[test]
fn restart_cannot_reclaim_an_existing_profile_and_only_a_confirmed_save_acknowledges_the_warning() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    {
        let session = login(Xingmang);
        let manager = session.keys().unwrap();
        link(&manager, root);
        journal::change(root, manager.account(), None, Some(old())).unwrap();
    }
    let session = login(Xingmang);
    let manager = session.keys().unwrap();
    manager.send(Action::Revoke(101)).unwrap();
    let warning = pending(&manager, root);
    assert_eq!(warning.state(), ReplacementState::Configure);
    let before = xingmang_cli_config::auto_apply::Selection::start(root, Tool::Codex).unwrap();
    assert!(matches!(
        manager.retry_replacement(&warning, false),
        Ok(RevokeResult::Pending(_))
    ));
    before.current().unwrap();
    assert!(!manager.listed(105).unwrap());
    let selected_group = manager
        .groups()
        .unwrap()
        .into_iter()
        .find(|s| {
            let target =
                xingmang_cli_config::groups::managed_cli_profile(Tool::Codex, Xingmang).unwrap();
            s == target.group
        })
        .unwrap();
    manager
        .create(&NewKey {
            name: "单独选择".into(),
            group: selected_group,
            limit: Limit::Dollars("0.50".into()),
            expiry: Expiry::Never,
        })
        .unwrap();
    let stop = AtomicBool::new(false);
    let select = || {
        session
            .installation()
            .unwrap()
            .key_menu(root, Tool::Codex, 42, Line::Direct, &stop)
            .unwrap()
            .choose(105, &stop)
            .unwrap()
    };
    drop(select());
    before.current().unwrap();
    assert_eq!(pending(&manager, root).state(), ReplacementState::Configure);
    let cancelled = select();
    assert!(
        cancelled
            .confirm("gpt-6-astra", &AtomicBool::new(true))
            .is_err()
    );
    before.current().unwrap();
    assert_eq!(pending(&manager, root).state(), ReplacementState::Configure);
    assert!(select().confirm("gpt-6-astra", &stop).unwrap().has_backup);
    assert!(manager.replacements(Some(root), 42).unwrap().is_empty());
    let manually_selected = row(&manager, root, 105);
    assert!(
        manager
            .review_revoke(Some(root), 42, &manually_selected)
            .is_err()
    );
}

#[test]
fn revoked_keys_cannot_be_committed_from_an_open_model_menu() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let session = login(Xingmang);
    let manager = session.keys().unwrap();
    link(&manager, root);
    let stop = AtomicBool::new(false);
    let menu = session
        .installation()
        .unwrap()
        .key_menu(root, Tool::Codex, 42, Line::Direct, &stop)
        .unwrap()
        .choose(101, &stop)
        .unwrap();
    assert!(menu.active());
    let original = row(&manager, root, 101);
    let review = manager.review_revoke(Some(root), 42, &original).unwrap();
    assert!(matches!(
        manager.revoke(review),
        Ok(RevokeResult::Replaced(Tool::Codex))
    ));
    assert!(!menu.active());
    let after = xingmang_cli_config::auto_apply::Selection::start(root, Tool::Codex).unwrap();
    assert!(menu.confirm("gpt-6-astra", &stop).is_err());
    after.current().unwrap();
}

#[cfg(feature = "https")]
#[test]
fn revocation_is_an_empty_delete_against_one_authorized_site_and_id() {
    for (site, path) in [(Xingmang, "/api/token/101"), (Legacy, "/api/v1/keys/101")] {
        let session = login(site);
        let m = session.keys().unwrap();
        let operation = Operation::new(m.account(), Action::Revoke(101), m.state());
        assert_eq!(operation.path(site, m.account()).unwrap(), path);
        assert_eq!(operation.method(), reqwest::Method::DELETE);
        assert!(operation.query().is_empty());
        assert!(operation.body().is_none());
        for id in [0, MAX_ID + 1, u64::MAX] {
            assert!(
                Operation::new(m.account(), Action::Revoke(id), m.state())
                    .path(site, m.account())
                    .is_err()
            );
        }
    }
}

#[test]
fn confirmed_managed_replacement_carries_the_exact_cap_and_end_and_invalidates_the_old_row() {
    for site in [Xingmang, Legacy] {
        let session = login(site);
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let m = session.keys().unwrap();
        link(&m, root);
        let first = row(&m, root, 101);
        let end = now() / 1000 + 27 * 3600 + 33;
        m.edit(
            &first,
            &Changes {
                limit: Some(Limit::Dollars("3.25".into())),
                expiry: Some(Expiry::At(end)),
                ..Default::default()
            },
        )
        .unwrap();
        let first = row(&m, root, 101);
        let revealed = m.reveal(&first).unwrap();
        let review = m.review_revoke(Some(root), 42, &first).unwrap();
        assert_eq!(review.tool(), Some(Tool::Codex));
        assert_eq!(review.name(), first.name);
        assert_eq!(review.key().id(), 101);
        assert!(!review.expired());
        assert!(revealed.expose().is_some());
        let result = m.revoke(review).unwrap();
        if let RevokeResult::Pending(item) = &result {
            panic!(
                "pending after successful revocation: {:?} {:?}",
                site,
                item.state()
            );
        }
        assert!(matches!(result, RevokeResult::Replaced(Tool::Codex)));
        assert!(revealed.expose().is_none());
        assert!(m.reveal(&first).is_err());
        assert!(m.edit(&first, &rename("不应提交")).is_err());
        assert!(!m.listed(first.id()).unwrap());
        let next = row(&m, root, 105);
        assert_eq!(next.in_use_by, Some(Tool::Codex));
        assert_eq!(
            m.review_revoke(Some(root), 42, &next).unwrap().tool(),
            Some(Tool::Codex)
        );
        assert_eq!(
            next.remaining.unwrap().checked_exact_microusd(),
            Some(3_250_000)
        );
        assert_eq!(next.expires_at, Some(end));
        assert!(m.replacements(Some(root), 42).unwrap().is_empty());
    }
}

#[test]
fn confirmation_is_single_login_and_refuses_unowned_changed_or_half_synced_records() {
    let session = login(Xingmang);
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let m = session.keys().unwrap();
    let key = row(&m, root, 101);
    assert!(m.review_revoke(None, 42, &key).is_err());
    assert!(m.review_revoke(Some(root), 42, &key).is_err());
    link(&m, root);
    assert!(m.review_revoke(Some(root), 43, &key).is_err());
    let active = m.permit.provisioning.key_write().unwrap();
    assert!(matches!(
        m.review_revoke(Some(root), 42, &key),
        Err(Problem::Service(Failure::Busy))
    ));
    drop(active);
    let review = m.review_revoke(Some(root), 42, &key).unwrap();
    m.edit(
        &key,
        &Changes {
            limit: Some(Limit::Dollars("7".into())),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(matches!(m.revoke(review), Err(Problem::Changed)));
    let review = m.review_revoke(Some(root), 42, &key).unwrap();
    let other = login(Xingmang);
    assert!(matches!(
        other.keys().unwrap().revoke(review),
        Err(Problem::Service(Failure::Stale))
    ));
    assert!(m.listed(101).unwrap());
    assert!(m.replacements(Some(root), 42).unwrap().is_empty());
    let review = m.review_revoke(Some(root), 42, &key).unwrap();
    assert!(session.sign_out());
    assert!(m.revoke(review).is_err());
}

#[test]
fn practice_does_not_require_a_directory_to_confirm_a_personal_key() {
    for site in [Xingmang, Legacy] {
        let session = login(site);
        let m = session.keys().unwrap();
        let key = m
            .list(&Query::default())
            .unwrap()
            .keys
            .into_iter()
            .find(|k| k.id() == 104)
            .unwrap();
        let cancelled = m.review_revoke(None, 42, &key).unwrap();
        assert_eq!(cancelled.tool(), None);
        drop(cancelled);
        assert!(m.listed(104).unwrap());
        let confirmed = m.review_revoke(None, 42, &key).unwrap();
        assert!(matches!(m.revoke(confirmed), Ok(RevokeResult::Removed)));
        assert!(!m.listed(104).unwrap());
        assert!(m.replacements(None, 42).unwrap().is_empty());
    }
}

#[test]
fn a_damaged_journal_before_commit_prevents_the_delete() {
    let session = login(Xingmang);
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let m = session.keys().unwrap();
    link(&m, root);
    let key = row(&m, root, 101);
    let review = m.review_revoke(Some(root), 42, &key).unwrap();
    let slot = root.join("XingmangRust-Workspace-v1");
    if slot.exists() {
        std::fs::write(slot.join("key-replacement-xm-account-71"), b"invalid").unwrap();
    } else {
        std::fs::write(slot, b"invalid").unwrap();
    }
    assert!(matches!(m.revoke(review), Err(Problem::Storage)));
    assert!(m.listed(101).unwrap());
}

#[test]
fn a_failed_personal_delete_and_a_failed_readback_require_a_new_positive_page() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let requests = attempts.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Keys(_, op) = &call {
            match op.action {
                Action::Revoke(104) => {
                    requests.fetch_add(1, Ordering::AcqRel);
                    return Err(Failure::Timeout);
                }
                Action::List(_, 100) if requests.load(Ordering::Acquire) == 1 => {
                    return Err(Failure::Offline);
                }
                _ => {}
            }
        }
        Offline.send(route, call)
    });
    let m = session.keys().unwrap();
    let old = m
        .list(&Query::default())
        .unwrap()
        .keys
        .into_iter()
        .find(|r| r.id() == 104)
        .unwrap();
    let review = m.review_revoke(None, 42, &old).unwrap();
    assert!(matches!(m.revoke(review), Err(Problem::Unconfirmed)));
    m.accept_personal_read(std::slice::from_ref(&old));
    assert!(!m.permit.provisioning.key_current(104));
    m.list(&Query {
        page_size: 1,
        ..Default::default()
    })
    .unwrap();
    assert!(!m.permit.provisioning.key_current(104));
    let fresh = m
        .list(&Query::default())
        .unwrap()
        .keys
        .into_iter()
        .find(|r| r.id() == 104)
        .unwrap();
    assert!(m.review_revoke(None, 42, &fresh).is_ok());
    assert_eq!(attempts.load(Ordering::Acquire), 1);
}

#[test]
fn ambiguous_revocation_only_clears_a_cap_when_the_old_id_is_seen() {
    for removed in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = root.to_owned();
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let session = scripted(Xingmang, move |route, call| {
            if let Call::Keys(auth, op) = &call
                && matches!(op.action, Action::Revoke(101))
            {
                assert_eq!(counter.fetch_add(1, Ordering::AcqRel), 0);
                assert!(
                    journal::get(&path, auth.account, Tool::Codex)
                        .unwrap()
                        .is_some_and(
                            |record| record.phase == Phase::Revoking && record.old_id == 101
                        )
                );
                if removed {
                    Offline.send(route, call)?;
                }
                return Err(Failure::Timeout);
            }
            Offline.send(route, call)
        });
        let m = session.keys().unwrap();
        link(&m, root);
        let first = row(&m, root, 101);
        let review = m.review_revoke(Some(root), 42, &first).unwrap();
        let result = m.revoke(review);
        if removed {
            assert!(matches!(result, Ok(RevokeResult::Pending(_))));
            let item = pending(&m, root);
            assert_eq!(item.state(), ReplacementState::Unconfirmed);
            assert!(matches!(
                m.retry_replacement(&item, false),
                Ok(RevokeResult::Pending(_))
            ));
            assert!(!m.listed(105).unwrap());
            let checked = pending(&m, root);
            assert_eq!(checked.state(), ReplacementState::Retry);
            assert!(matches!(
                m.retry_replacement(&checked, false),
                Ok(RevokeResult::Replaced(Tool::Codex))
            ));
            assert!(m.retry_replacement(&checked, false).is_err());
        } else {
            assert!(matches!(result, Err(Problem::StillPresent)));
            assert!(m.permit.provisioning.key_current(101));
        }
        assert!(m.replacements(Some(root), 42).unwrap().is_empty());
        assert_eq!(calls.load(Ordering::Acquire), 1);
    }
}

#[test]
fn lost_issue_receipt_cannot_cause_a_second_post() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Keys(_, op) = &call
            && matches!(op.action, Action::Common(Op::Create(..)))
        {
            assert_eq!(counter.fetch_add(1, Ordering::AcqRel), 0);
            Offline.send(route, call)?;
            return Err(Failure::Timeout);
        }
        Offline.send(route, call)
    });
    let m = session.keys().unwrap();
    link(&m, root);
    let key = row(&m, root, 101);
    let review = m.review_revoke(Some(root), 42, &key).unwrap();
    assert!(matches!(m.revoke(review), Ok(RevokeResult::Pending(_))));
    let item = pending(&m, root);
    assert_eq!(item.state(), ReplacementState::Unconfirmed);
    assert!(matches!(
        m.retry_replacement(&item, false),
        Ok(RevokeResult::Replaced(Tool::Codex))
    ));
    assert_eq!(calls.load(Ordering::Acquire), 1);
    assert!(m.replacements(Some(root), 42).unwrap().is_empty());
}

#[test]
fn a_concurrent_removal_during_server_readback_cannot_turn_a_retry_into_unlimited_issuance() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.to_owned();
    let cleared = Arc::new(AtomicBool::new(false));
    let once = cleared.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Keys(auth, op) = &call {
            match op.action {
                Action::Common(Op::Groups) if !once.swap(true, Ordering::AcqRel) => {
                    journal::change(&path, auth.account, Some(old()), None).unwrap();
                }
                Action::Common(Op::Create(..)) => panic!("stale retry must not create"),
                _ => {}
            }
        }
        Offline.send(route, call)
    });
    let manager = session.keys().unwrap();
    manager.send(Action::Revoke(101)).unwrap();
    journal::change(root, manager.account(), None, Some(old())).unwrap();
    let item = pending(&manager, root);
    assert!(manager.retry_replacement(&item, false).is_err());
    assert!(cleared.load(Ordering::Acquire));
    assert!(!manager.listed(105).unwrap());
}

#[test]
fn a_restarted_host_never_implicitly_removes_an_expired_deadline_or_cap() {
    for site in [Xingmang, Legacy] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let record = Pending {
            limits: ManagedLimits {
                quota: ManagedQuota::Remaining(0),
                expires_at: Some(1),
            },
            ..old()
        };
        let old_item = {
            let session = login(site);
            let m = session.keys().unwrap();
            journal::change(root, m.account(), None, Some(record)).unwrap();
            pending(&m, root)
        };
        let session = login(site);
        let m = session.keys().unwrap();
        m.send(Action::Revoke(record.old_id)).unwrap();
        let scope = Scope {
            account: m.account(),
            generation: 42,
        };
        let auto = m.permit.link(
            root,
            Request::installed(Tool::Codex, scope, 1),
            Line::Direct,
            &AtomicBool::new(false),
        );
        assert!(!auto.outcome.report.linked());
        assert!(!m.listed(105).unwrap());
        assert!(m.retry_replacement(&old_item, true).is_err());
        let item = pending(&m, root);
        assert_eq!(item.state(), ReplacementState::Expired);
        assert!(matches!(
            m.retry_replacement(&item, false),
            Ok(RevokeResult::Pending(_))
        ));
        assert!(matches!(
            m.retry_replacement(&item, true),
            Ok(RevokeResult::Replaced(Tool::Codex))
        ));
        let next = row(&m, root, 105);
        assert!(!next.unlimited);
        assert_eq!(
            next.remaining.unwrap().checked_exact_microusd(),
            Some(if site == Legacy { 10_000 } else { 2 })
        );
        assert!(next.expires_at.is_none());
        assert!(m.replacements(Some(root), 42).unwrap().is_empty());
    }
}
