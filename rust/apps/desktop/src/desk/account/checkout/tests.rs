use super::*;

const NOW: u64 = 1_800_000_000_000;

fn login(realm: Realm) -> Session {
    let name = if realm == Realm::Legacy {
        SAMPLE_EMAIL
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a practice session")
    };
    session
}

fn ticket(session: &Session, method: &str) -> CheckoutTicket {
    let service = session.topup().unwrap();
    assert!(service.practice());
    let info = service.info().unwrap();
    let choice = service.choose(&info, method, 50).unwrap();
    let review = service.review(choice, None).unwrap();
    service.order(review, true).unwrap()
}

#[test]
fn practice_orders_close_without_settling_and_expire_with_the_login() {
    for (realm, method, expected) in [
        (Realm::Xingmang, "alipay", Kind::Form),
        (Realm::Legacy, "alipay", Kind::Url),
        (Realm::Legacy, "wxpay", Kind::QrCode),
    ] {
        let session = login(realm);
        let marker = Arc::new(());
        let watch = session.watch_profile().unwrap();
        let mut state = State::default();
        let id = state
            .start(ticket(&session, method), &watch, &marker, None, NOW)
            .unwrap();
        assert_eq!(state.kind(), Some(expected));
        assert!(state.trade_no().is_some());
        let close = state.close_action().unwrap();
        assert!(state.permits(close));
        let reader = session.orders().unwrap();
        let result = state.monitor.begin_poll(NOW + 3000).unwrap().read(&reader);
        state.monitor.finish_poll(result, NOW + 3000);
        assert!(state.active());
        assert!(state.monitor.take_event().is_none());
        state.monitor.close(id, NOW + 4000);
        let closed = state.monitor.take_event().unwrap();
        assert_eq!(closed.refresh(), None);
        assert!(state.slip.as_ref().unwrap().accepts(&closed));
        assert!(!state.permits(close));
        assert!(!state.active() && state.running());
        assert!(state.monitor.after_close());
        let pending = state.monitor.begin_poll(NOW + 9000).unwrap();
        assert!(session.sign_out());
        state.monitor.finish_poll(pending.read(&reader), NOW + 9001);
        assert!(!state.running());
        assert!(state.monitor.take_event().is_none());
    }
}

#[test]
fn a_new_ticket_rejects_old_controls_even_for_the_same_user() {
    let session = login(Realm::Xingmang);
    let other = login(Realm::Xingmang);
    let marker = Arc::new(());
    let watch = session.watch_profile().unwrap();
    let mut state = State::default();
    let id = state
        .start(ticket(&session, "alipay"), &watch, &marker, None, NOW)
        .unwrap();
    let close = state.close_action().unwrap();
    state.monitor.close(id, NOW + 1);
    let event = state.monitor.take_event().unwrap();
    state.notice = Some(event.status);
    let orders = Action {
        id,
        command: Command::Orders,
    };
    assert!(state.permits(orders));
    assert_eq!(
        state.start(ticket(&other, "alipay"), &watch, &marker, None, NOW + 2),
        Err(Failure::Stale),
    );
    assert!(state.monitor.after_close());
    state
        .start(ticket(&session, "alipay"), &watch, &marker, None, NOW + 3)
        .unwrap();
    assert!(!state.permits(close));
    assert!(!state.permits(orders));
    assert!(state.notice.is_none());
    assert!(session.sign_out());
    assert!(!state.active());
    assert!(other.sign_out());
}

#[test]
fn a_subscription_without_a_number_cannot_poll_or_claim_activation() {
    use xingmang_account_service::plans::{Method, Outcome};
    let session = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    assert!(service.practice());
    let page = service.load().unwrap();
    let review = service.review(&page, 8, false, Method::Stripe).unwrap();
    let Outcome::Checkout(ticket) = service.confirm(review).unwrap() else {
        panic!("expected a synthetic subscription")
    };
    let watch = session.watch_profile().unwrap();
    let marker = Arc::new(());
    let mut state = State::default();
    let summary = (
        "$29.90".to_owned(),
        "示例订阅".to_owned(),
        "Stripe".to_owned(),
    );
    let id = state
        .start(ticket, &watch, &marker, Some(summary), NOW)
        .unwrap();
    assert_eq!(state.kind(), Some(Kind::Url));
    assert_eq!(state.trade_no(), None);
    assert_eq!(
        state.slip.as_ref().unwrap().detail.as_deref(),
        Some("示例订阅")
    );
    assert!(!state.monitor.confirming());
    assert!(state.monitor.begin_poll(NOW + 3000).is_none());
    state.monitor.close(id, NOW + 4000);
    let closed = state.monitor.take_event().unwrap();
    assert_eq!(closed.purpose, Purpose::Subscription);
    assert_eq!(closed.refresh(), None);
    assert!(
        view::notice_copy(closed.status, closed.purpose)
            .1
            .contains("无法自动核对")
    );
    assert!(!state.running());
    assert!(service.load().unwrap().renewal(8).is_none());
    assert!(session.sign_out());
}

#[test]
fn the_local_deadline_never_claims_an_order_failed_or_settled() {
    let session = login(Realm::Legacy);
    let marker = Arc::new(());
    let watch = session.watch_profile().unwrap();
    let mut state = State::default();
    state
        .start(ticket(&session, "wxpay"), &watch, &marker, None, NOW)
        .unwrap();
    let until = state.monitor.deadline_ms().unwrap();
    assert_eq!(view::clock(until, NOW), "10:00");
    assert_eq!(view::clock(until, until - 1), "00:01");
    assert_eq!(view::clock(until, until + 1), "00:00");
    state.monitor.tick(until);
    let closed = state.monitor.take_event().unwrap();
    assert_eq!(
        closed.status,
        Status::Closed {
            reason: CloseReason::TimeLimit,
            confirming: true
        }
    );
    let (title, message) = view::notice_copy(closed.status, closed.purpose);
    assert!(title.contains("到时关闭") && message.contains("后台查询"));
    state.monitor.tick(state.monitor.deadline_ms().unwrap());
    let result = state.monitor.take_event().unwrap();
    assert_eq!(result.status, Status::Unconfirmed);
    assert_eq!(result.refresh(), None);
    assert!(
        view::notice_copy(result.status, result.purpose)
            .0
            .contains("待确认")
    );
    assert!(!state.running());
    assert!(session.sign_out());
}
