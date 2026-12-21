use super::*;
use crate::{Client, Login};

fn login(realm: Realm, alternate: bool) -> Session {
    let (client, name) = if alternate {
        (Client::sample_alternate(realm), "preview2@example.test")
    } else if realm == Realm::Legacy {
        (Client::sample(realm), "preview@example.test")
    } else {
        (Client::sample(realm), "preview")
    };
    let Login::Verified(session) = client.login(name, "sample-only", true).unwrap() else {
        panic!("expected synthetic login")
    };
    session
}

#[test]
fn legacy_reads_are_bound_to_the_latest_list_and_login() {
    let login = login(Realm::Legacy, false);
    let service = login.announcements().unwrap();
    let page = service.load().unwrap();
    let entry = &page.entries[0];
    assert!(page.current(&login));
    assert!(entry.current(&login));
    assert!(!entry.read && entry.promo.is_none());
    let newer = service.load().unwrap();
    assert_eq!(service.mark_read(entry), Err(Failure::Stale));
    let mut changed = newer.entries[0].clone();
    changed.id = "1234567".into();
    assert!(service.mark_read(&changed).is_err());
    service.mark_read(&newer.entries[0]).unwrap();
    service.mark_read(&newer.entries[0]).unwrap();
    assert!(login.sign_out());
    assert!(!service.current());
    assert!(service.load().is_err());
}

#[test]
fn discounts_are_real_presets_and_do_not_grant_payment_permission() {
    let login = login(Realm::Xingmang, false);
    let service = login.announcements().unwrap();
    let page = service.load().unwrap();
    assert_eq!(
        page.tiers
            .iter()
            .map(|tier| tier.amount)
            .collect::<Vec<_>>(),
        [50, 100, 200, 500]
    );
    assert_eq!(
        page.tiers
            .iter()
            .filter(|t| t.best)
            .map(|t| t.amount)
            .collect::<Vec<_>>(),
        [500]
    );
    assert_eq!(page.tiers[0].pay, 45.0);
    assert!(page.can_topup);
    login
        .topup()
        .unwrap()
        .set_hidden_methods(&["alipay".into(), "wxpay".into()])
        .unwrap();
    let disabled = service.load().unwrap();
    assert!(!disabled.can_topup);
    assert_eq!(disabled.tiers, page.tiers);
    assert_eq!(disabled.entries.len(), 4);
}

#[test]
fn seen_read_notified_and_daily_promos_survive_a_restart_without_crossing_users() {
    let login = login(Realm::Xingmang, false);
    let service = login.announcements().unwrap();
    let mut page = service.load().unwrap();
    let mut state = ReadState::restore(service.account(), None);
    let now = now_ms();
    state.apply(&mut page, now);
    assert!(state.unseen(&page));
    let promo = state.visible(&page, now).unwrap().clone();
    assert_eq!(state.active_promos(&page, now).len(), 2);
    let first = state.remind(&page, now, true).unwrap();
    assert_eq!(first.kind, ReminderKind::Arrival);
    assert!(first.notify);
    assert_eq!(first.id, promo.id);
    assert!(state.remind(&page, now, true).is_none());
    let news = state.remind(&page, now, false).unwrap();
    assert_eq!(news.kind, ReminderKind::News);
    assert_ne!(news.id, promo.id);
    assert!(!news.event_key.contains(&page.entries[0].title));
    assert!(state.remind(&page, now, false).is_none());
    state.snooze(&promo, now);
    assert!(state.visible(&page, now).is_none());
    state.see(&page);
    assert!(!state.unseen(&page));
    assert!(!page.entries[0].read);
    state.read(&mut page.entries[0]);
    let saved = state.encode();
    assert!(!saved.contains(&page.entries[0].title));
    assert!(!saved.contains(&page.entries[0].body));
    let mut again = ReadState::restore(service.account(), Some(&saved));
    let mut next = service.load().unwrap();
    again.apply(&mut next, now);
    assert!(next.entries[0].read);
    assert!(!again.unseen(&next));
    assert!(again.remind(&next, now, false).is_none());
    for foreign in [
        AccountId::new(Realm::Legacy, 71).unwrap(),
        AccountId::new(Realm::Xingmang, 72).unwrap(),
    ] {
        let wrong = ReadState::restore(foreign, Some(&saved));
        assert!(!wrong.writable());
        assert!(!wrong.unseen(&next));
    }
}

#[test]
fn fixed_operations_do_not_cross_sites_or_accept_arbitrary_read_ids() {
    let current = AccountId::new(Realm::Xingmang, 71).unwrap();
    let historic = AccountId::new(Realm::Legacy, 71).unwrap();
    for op in [Operation::System, Operation::Timeline] {
        assert!(!op.authenticated());
        assert!(op.path(Realm::Legacy, historic).is_err());
        assert!(op.path(Realm::Xingmang, historic).is_err());
    }
    for op in [Operation::Read(2), Operation::History] {
        assert!(op.authenticated());
        assert!(op.path(Realm::Xingmang, current).is_err());
        assert!(op.path(Realm::Legacy, current).is_err());
    }
    assert_eq!(
        Operation::Read(2).path(Realm::Legacy, historic).unwrap(),
        "/api/v1/announcements/2/read"
    );
    for id in [0, 1 << 53, u64::MAX] {
        assert!(Operation::Read(id).path(Realm::Legacy, historic).is_err());
    }
    assert_eq!(Operation::System.limit(), 4 * 1024 * 1024);
    assert_eq!(Operation::History.limit(), 4 * 1024 * 1024);
    assert_eq!(Operation::System.timeout_secs(), 60);
}

#[test]
fn beijing_midnight_resets_daily_but_not_permanent_dismissal() {
    let session = login(Realm::Xingmang, false);
    let service = session.announcements().unwrap();
    let mut page = service.load().unwrap();
    page.entries.truncate(1);
    let at = |s: &str| {
        time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339)
            .unwrap()
            .unix_timestamp()
            * 1000
    };
    let before = at("2026-10-01T15:59:59Z");
    let after = before + 1_000;
    let promo = Promo::from_timeline("充值满赠", "截止10月7日", "", before).unwrap();
    page.entries[0].published_ms = Some(before);
    page.entries[0].promo = Some(promo);
    let mut state = ReadState::restore(service.account(), None);
    state.apply(&mut page, before);
    assert!(state.remind(&page, before, false).unwrap().notify);
    state.snooze(&page.entries[0], before);
    state.hide_bar(before);
    let mut restored = ReadState::restore(service.account(), Some(&state.encode()));
    assert!(restored.visible(&page, before).is_none());
    assert!(!restored.bar_visible(before));
    assert!(restored.visible(&page, after).is_some());
    assert!(restored.bar_visible(after));
    let next = restored.remind(&page, after, false).unwrap();
    assert!(next.notify);
    assert_eq!(next.kind, ReminderKind::Daily);
    assert!(next.event_key.ends_with(":20261002"));
    assert!(restored.remind(&page, after, false).is_none());
    let foreground = restored.remind(&page, after + DAY, true).unwrap();
    assert!(!foreground.notify);
    assert!(restored.remind(&page, after + DAY, false).is_none());
    assert!(restored.remind(&page, promo.ends_ms, false).is_none());
    restored.acknowledge(&page.entries[0]);
    let mut saved = ReadState::restore(service.account(), Some(&restored.encode()));
    assert!(saved.visible(&page, after + 2 * DAY).is_none());
    assert!(saved.remind(&page, after + 2 * DAY, false).is_none());
}

#[test]
fn first_timeline_import_only_suppresses_old_or_previously_read_titles() {
    let session = login(Realm::Xingmang, false);
    let service = session.announcements().unwrap();
    let mut page = service.load().unwrap();
    let now = now_ms();
    page.entries[3].source = Source::Collection;
    page.entries[3].title = "已 读 公 告".into();
    page.entries[0].title = "已读公告".into();
    page.entries[0].published_ms = Some(now);
    page.entries[1].published_ms = Some(now - WEEK - 1);
    page.entries[2].published_ms = Some(now - WEEK);
    let legacy =
        serde_json::json!({"version":1,"scope":"xm-account:71","ids":[page.entries[3].id]})
            .to_string();
    let mut state = ReadState::restore(service.account(), Some(&legacy));
    assert!(state.writable());
    state.apply(&mut page, now);
    assert_eq!(
        page.entries
            .iter()
            .map(|entry| entry.read)
            .collect::<Vec<_>>(),
        [true, true, false, true]
    );
    let mut restored = ReadState::restore(service.account(), Some(&state.encode()));
    restored.apply(&mut page, now + WEEK);
    assert!(!page.entries[2].read);
    for bad in [
        "broken",
        r#"{"version":1,"scope":"xm-account:71","ids":["not-an-id"]}"#,
    ] {
        let mut fallback = ReadState::restore(service.account(), Some(bad));
        assert!(!fallback.writable());
        fallback.see(&page);
        assert!(!fallback.unseen(&page));
    }
}

#[test]
fn later_logins_and_other_account_samples_do_not_share_local_or_remote_read_authority() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let a = login(realm, false);
        let b = login(realm, true);
        let owner = a.announcements().unwrap();
        let other = b.announcements().unwrap();
        let page = owner.load().unwrap();
        let second = other.load().unwrap();
        assert!(second.current(&b));
        assert!(!second.current(&a));
        assert!(other.mark_read(&page.entries[0]).is_err());
        assert!(owner.mark_read(&second.entries[0]).is_err());
        assert!(!ReadState::restore(owner.account(), None).unseen(&second));
    }
}
