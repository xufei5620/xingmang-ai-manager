use super::controller::Loaded;
use super::*;
use xingmang_account_core::Realm;
use xingmang_account_service::{Client, Login};

fn login(realm: Realm) -> Session {
    let name = if realm == Realm::Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a synthetic login");
    };
    session
}

fn load(panel: &mut Panel, session: &Session) -> Loaded {
    let revision = panel.begin().unwrap();
    let source = panel
        .source
        .get_or_insert_with(|| session.announcements().unwrap());
    Loaded {
        revision,
        feed: source.load(),
        saved: Ok(None),
    }
}

pub(super) fn sample(realm: Realm) -> (Panel, Session) {
    let mut panel = Panel::default();
    let session = login(realm);
    let reply = load(&mut panel, &session);
    assert!(panel.accept(reply, &session, now_ms(), true));
    assert!(panel.feed.is_some());
    (panel, session)
}

#[test]
fn opening_the_list_only_clears_the_bell_and_failed_markers_can_be_retried() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (mut panel, session) = sample(realm);
        let now = now_ms();
        assert!(panel.unseen());
        assert!(panel.acknowledge(Action::Open, now));
        assert!(!panel.unseen());
        let first = panel
            .feed
            .as_ref()
            .unwrap()
            .entries
            .iter()
            .position(|a| !a.read)
            .unwrap();
        let jobs = panel.start_mark(Some(first));
        assert_eq!(jobs.len(), 1);
        assert!(panel.start_mark(Some(first)).is_empty());
        assert!(panel.begin().is_none());
        panel.finish_mark(panel.revision, vec![(first, false)], &session);
        assert_eq!(panel.mark_errors, [first]);
        let (_, article) = panel.start_mark(Some(first)).pop().unwrap();
        assert!(!article.read);
        panel.source.as_ref().unwrap().mark_read(&article).unwrap();
        panel.finish_mark(panel.revision, vec![(first, true)], &session);
        assert!(panel.mark_errors.is_empty());
        assert!(panel.feed.as_ref().unwrap().entries[first].read);
        assert!(panel.start_mark(Some(first)).is_empty());
        let reply = load(&mut panel, &session);
        assert!(panel.accept(reply, &session, now, true));
        assert!(panel.feed.as_ref().unwrap().entries[first].read);
        assert!(!panel.unseen());
    }
}

#[test]
fn stale_loads_and_mark_completions_do_not_cross_relogin_or_realm_boundaries() {
    let mut panel = Panel::default();
    let old_login = login(Realm::Xingmang);
    let old = load(&mut panel, &old_login);
    let old_revision = old.revision;
    assert!(panel.begin().is_none());
    panel.reset();
    let current = login(Realm::Xingmang);
    let current_feed = load(&mut panel, &current);
    assert!(!panel.accept(old, &current, now_ms(), true));
    assert!(panel.loading && panel.feed.is_none());
    assert!(panel.accept(current_feed, &current, now_ms(), true));
    assert!(!panel.current(&old_login));
    assert!(!panel.current(&login(Realm::Legacy)));
    let (index, _) = panel.start_mark(None).pop().unwrap();
    panel.finish_mark(old_revision, vec![(index, true)], &current);
    panel.finish_mark(panel.revision, vec![(index, true)], &old_login);
    assert!(panel.marking.contains(&index));
    assert!(!panel.feed.as_ref().unwrap().entries[index].read);
    panel.reset();
    assert!(panel.source.is_none() && panel.feed.is_none() && !panel.open());
    assert!(panel.marking.is_empty() && panel.reminder.is_none());
}

#[test]
fn memory_only_read_markers_follow_their_own_account_across_switches() {
    let (mut panel, session) = sample(Realm::Xingmang);
    let now = now_ms();
    assert!(panel.acknowledge(Action::Open, now));
    let (index, article) = panel.start_mark(Some(0)).pop().unwrap();
    panel.source.as_ref().unwrap().mark_read(&article).unwrap();
    panel.finish_mark(panel.revision, vec![(index, true)], &session);
    panel.reset();
    let other = login(Realm::Legacy);
    let second = load(&mut panel, &other);
    assert!(panel.accept(second, &other, now, true));
    assert!(panel.unseen());
    panel.reset();
    let returned = login(Realm::Xingmang);
    let first = load(&mut panel, &returned);
    assert!(panel.accept(first, &returned, now, true));
    assert!(!panel.unseen());
    assert!(panel.feed.as_ref().unwrap().entries[index].read);
}

#[test]
fn corrupt_read_state_and_feed_errors_do_not_prevent_a_fresh_read() {
    let mut panel = Panel::default();
    let session = login(Realm::Xingmang);
    let mut reply = load(&mut panel, &session);
    reply.feed = Err(Failure::Network);
    assert!(panel.accept(reply, &session, now_ms(), true));
    assert!(panel.failed && !panel.loading && panel.feed.is_none());
    let mut retry = load(&mut panel, &session);
    retry.saved = Ok(Some(b"damaged".to_vec()));
    assert!(panel.accept(retry, &session, now_ms(), true));
    assert!(!panel.failed && !panel.feed.as_ref().unwrap().entries.is_empty());
    assert!(panel.records.blocked(session.profile().account));
}

#[test]
fn only_current_discounted_recharge_amounts_can_be_selected() {
    let (mut panel, _session) = sample(Realm::Xingmang);
    let now = now_ms();
    let feed = panel.feed.as_mut().unwrap();
    let index = feed
        .entries
        .iter()
        .position(|entry| entry.promo.is_some_and(|p| p.kind == PromoKind::Recharge))
        .unwrap();
    let expires = feed.entries[index].promo.unwrap().ends_ms;
    let amount = feed.tiers.iter().find(|t| t.best).unwrap().amount;
    assert!(offered(feed, index, amount, now));
    assert!(!offered(feed, index, amount, expires));
    assert!(!offered(feed, index, u64::MAX, now));
    assert!(!offered(feed, usize::MAX, amount, now));
    assert!(
        feed.entries
            .iter()
            .enumerate()
            .all(|(i, _)| i == index || !offered(feed, i, amount, now))
    );
    feed.can_topup = false;
    assert!(!offered(feed, index, amount, now));
    feed.can_topup = true;
    assert!(panel.valid_home_tier(index, amount, now));
    assert!(!panel.valid_home_tier(index, u64::MAX, now));
    assert!(!panel.valid_home_tier(index, amount, expires));
    assert!(panel.acknowledge(Action::HideBar, now));
    assert!(!panel.valid_home_tier(index, amount, now));
    assert!(!panel.valid_tier(index, amount, now), "no detail is open");
}

#[test]
fn muting_one_promotion_does_not_mark_the_others_as_seen() {
    let (mut panel, _session) = sample(Realm::Xingmang);
    let now = now_ms();
    let (feed, state) = panel.data().unwrap();
    let promo = state.visible(feed, now).unwrap();
    let index = feed
        .entries
        .iter()
        .position(|entry| entry.id == promo.id)
        .unwrap();
    assert!(panel.acknowledge(Action::Snooze(index), now));
    let (feed, state) = panel.data().unwrap();
    assert!(state.visible(feed, now).is_none());
    assert!(state.unseen(feed));
    assert!(panel.acknowledge(Action::HideBar, now));
    let (feed, state) = panel.data().unwrap();
    assert!(!state.bar_visible(now) && state.bar_visible(now + 86_400_000));
    assert!(state.unseen(feed));
    assert!(panel.acknowledge(Action::Dismiss(index), now));
    let (feed, state) = panel.data().unwrap();
    assert!(state.visible(feed, now + 86_400_000).is_none());
}
