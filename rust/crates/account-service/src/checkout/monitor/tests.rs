use super::*;
use crate::checkout::{parse_subscription, parse_topup};
use xingmang_account_core::Realm;

const FORM: &str = r#"{"success":true,"url":"https://pay.example.invalid/submit?sig=secret","data":{"out_trade_no":"T_123"}}"#;
const LINK: &str = r#"{"success":true,"data":{"pay_link":"https://pay.example.invalid/pay"}}"#;

fn owner(login: &Arc<()>, realm: Realm, user_id: u64) -> ProfileWatch {
    ProfileWatch {
        id: AccountId::new(realm, user_id).unwrap(),
        active: Arc::downgrade(login),
        until: None,
    }
}

struct Fixture {
    monitor: Monitor,
    login: Arc<()>,
    profile: ProfileWatch,
    id: WindowId,
}

impl Fixture {
    fn new() -> Self {
        let login = Arc::new(());
        let profile = owner(&login, Realm::Xingmang, 1);
        let mut monitor = Monitor::default();
        let ticket = parse_topup(profile.id, &profile.active, FORM, 1.0).unwrap();
        let id = monitor.start(ticket, &profile, 0).unwrap();
        Self {
            monitor,
            login,
            profile,
            id,
        }
    }

    fn open() -> Self {
        let mut fixture = Self::new();
        fixture.monitor.committed(fixture.id, 0);
        fixture
    }

    fn replace(&mut self, raw: &str, provider: &str, at: u64) {
        let ticket =
            parse_subscription(self.profile.id, &self.profile.active, raw, provider).unwrap();
        self.id = self.monitor.start(ticket, &self.profile, at).unwrap();
        self.monitor.committed(self.id, at);
    }
}

fn answer(m: &mut Monitor, at: u64, result: Result<OrderStatus, Failure>) {
    let poll = m.begin_poll(at).unwrap();
    m.finish_poll(Receipt { poll, result }, at);
}

fn closed(m: &mut Monitor, reason: CloseReason, confirming: bool) {
    let event = m.take_event().unwrap();
    assert_eq!(event.status, Status::Closed { reason, confirming });
    assert!(!event.after_close);
    assert_eq!(event.refresh(), None);
    assert_eq!(m.window_id(), None);
    assert_eq!(m.confirming(), confirming);
}

#[test]
fn a_main_frame_commit_is_enough_even_if_other_resources_never_finish() {
    let mut f = Fixture::new();
    let m = &mut f.monitor;
    assert_eq!(m.deadline_ms(), Some(30_000));
    assert!(m.begin_poll(10_000).is_none());
    assert!(!m.should_show(f.id, 10_000));
    m.committed(f.id, 12_000);
    m.load_failed(f.id, 12_100);
    m.committed(f.id, 13_000);
    assert_eq!(m.deadline_ms(), Some(612_000));
    assert!(!m.should_show(f.id, 13_499));
    assert!(m.should_show(f.id, 13_500));
    assert!(m.begin_poll(14_999).is_none());
    assert!(m.begin_poll(15_000).is_some());
    m.ready_to_show(f.id);
    m.close(f.id, 20_000);
    assert!(!m.should_show(f.id, 20_001));
    assert!(m.policy(f.id).is_none());
}

#[test]
fn the_first_document_has_a_hard_timeout_and_no_url_can_enter_a_failure() {
    for (at, reason) in [(29_999, Failure::Network), (30_000, Failure::Timeout)] {
        let mut f = Fixture::new();
        let m = &mut f.monitor;
        m.load_failed(f.id, at);
        m.committed(f.id, at + 1);
        assert_eq!(m.window_id(), None);
        assert_eq!(m.take_event().unwrap().status, Status::OpenFailed(reason));
        assert!(m.take_event().is_none());
        assert!(m.begin_poll(40_000).is_none());
    }
    let mut f = Fixture::new();
    f.monitor.tick(30_000);
    assert_eq!(
        f.monitor.take_event().unwrap().status,
        Status::OpenFailed(Failure::Timeout)
    );
}

#[test]
fn page_success_or_placeholder_text_never_decides_an_order() {
    let mut f = Fixture::open();
    let m = &mut f.monitor;
    for message in [
        "支付剩余时间 Na:Na\n订单已超时\n00:00",
        "订单已超时",
        "04:59\n支付成功\n到账成功",
        "04:58\n支付超时后，请重新创建订单",
        "请在今天 00:00 前完成付款",
        "Na:Na\n交易失败",
    ] {
        m.observe(f.id, message, 100);
        assert_eq!(m.window_id(), Some(f.id));
        assert!(m.take_event().is_none());
    }
    for (index, result) in [
        Ok(OrderStatus::Pending),
        Err(Failure::Network),
        Err(Failure::Timeout),
        Ok(OrderStatus::Unknown),
    ]
    .into_iter()
    .enumerate()
    {
        answer(m, 3000 * (index + 1) as u64, result);
        assert_eq!(m.window_id(), Some(f.id));
        assert!(m.take_event().is_none());
    }
    answer(m, 15_000, Ok(OrderStatus::Success));
    let event = m.take_event().unwrap();
    assert_eq!(event.refresh(), Some(Purpose::Topup));
    assert!(!event.after_close);
    assert_eq!(event.trade_no.as_deref(), Some("T_123"));
    assert!(!m.confirming());
    assert!(m.begin_poll(30_000).is_none());
}

#[test]
fn page_expiry_or_failure_closes_the_window_but_only_the_backend_can_finish_it() {
    for (message, reason) in [
        ("支付失败！", CloseReason::PageFailed),
        ("交易已关闭", CloseReason::PageExpired),
        ("二维码 过期", CloseReason::PageExpired),
        ("订单已超时，请重试", CloseReason::PageExpired),
        ("00:00", CloseReason::PageExpired),
    ] {
        let mut f = Fixture::open();
        let m = &mut f.monitor;
        m.observe(f.id, "剩余 4 分 59 秒", 100);
        m.observe(f.id, message, 200);
        closed(m, reason, true);
        answer(m, 5200, Ok(OrderStatus::Expired));
        let event = m.take_event().unwrap();
        assert_eq!(event.status, Status::Expired);
        assert!(event.after_close);
        assert_eq!(event.refresh(), None);
    }
}

#[test]
fn no_overlap_across_close_and_late_in_window_settlement_cannot_confirm() {
    let mut f = Fixture::open();
    let m = &mut f.monitor;
    let old = m.begin_poll(3000).unwrap();
    assert!(m.begin_poll(9000).is_none());
    m.close(f.id, 10_000);
    closed(m, CloseReason::User, true);
    assert!(m.begin_poll(16_000).is_none());
    m.finish_poll(
        Receipt {
            poll: old,
            result: Ok(OrderStatus::Success),
        },
        17_000,
    );
    assert!(m.take_event().is_none());
    let current = m.begin_poll(17_000).unwrap();
    assert!(m.begin_poll(40_000).is_none());
    m.finish_poll(
        Receipt {
            poll: current,
            result: Ok(OrderStatus::Success),
        },
        41_000,
    );
    let event = m.take_event().unwrap();
    assert_eq!(event.refresh(), Some(Purpose::Topup));
    assert!(event.after_close);
}

#[test]
fn ten_minutes_then_fifteen_minutes_never_gives_credit_on_timeout() {
    let mut f = Fixture::open();
    let m = &mut f.monitor;
    m.tick(599_999);
    assert_eq!(m.window_id(), Some(f.id));
    m.tick(600_000);
    closed(m, CloseReason::TimeLimit, true);
    assert_eq!(m.deadline_ms(), Some(1_500_000));
    assert!(m.begin_poll(604_999).is_none());
    answer(m, 605_000, Err(Failure::Offline));
    assert!(m.begin_poll(609_999).is_none());
    answer(m, 610_000, Ok(OrderStatus::Unknown));
    answer(m, 720_000, Ok(OrderStatus::Pending));
    assert!(m.begin_poll(749_999).is_none());
    let overdue = m.begin_poll(750_000).unwrap();
    m.tick(1_500_000);
    m.finish_poll(
        Receipt {
            poll: overdue,
            result: Ok(OrderStatus::Success),
        },
        1_500_001,
    );
    let event = m.take_event().unwrap();
    assert!(event.after_close);
    assert_eq!(event.status, Status::Unconfirmed);
    assert_eq!(event.refresh(), None);
    assert!(m.take_event().is_none());
    assert!(m.begin_poll(2_000_000).is_none());
}

#[test]
fn a_late_timer_tick_cannot_extend_either_deadline() {
    let mut f = Fixture::open();
    f.monitor.tick(1_800_000);
    assert_eq!(
        f.monitor.take_event().unwrap().status,
        Status::Closed {
            reason: CloseReason::TimeLimit,
            confirming: true,
        }
    );
    assert_eq!(f.monitor.take_event().unwrap().status, Status::Unconfirmed);
    assert_eq!(f.monitor.deadline_ms(), None);
}

#[test]
fn tickets_without_a_queryable_number_close_without_guessing_settlement() {
    let mut f = Fixture::open();
    f.replace(LINK, "stripe", 100);
    assert!(!f.monitor.confirming());
    assert!(f.monitor.begin_poll(5000).is_none());
    f.monitor.close(f.id, 6000);
    closed(&mut f.monitor, CloseReason::User, false);
    assert!(f.monitor.begin_poll(30_000).is_none());
    f.replace(&FORM.replace("T_123", &"T".repeat(129)), "epay", 40_000);
    assert!(!f.monitor.confirming());
}

#[test]
fn a_replacement_kills_old_callbacks_even_when_the_number_is_reused() {
    let mut f = Fixture::open();
    let old_id = f.id;
    let old = f.monitor.begin_poll(3000).unwrap();
    f.replace(FORM, "epay", 4000);
    let m = &mut f.monitor;
    assert_ne!(old_id, f.id);
    m.committed(old_id, 4100);
    m.observe(old_id, "00:00", 4200);
    m.load_failed(old_id, 4300);
    m.close(old_id, 4400);
    m.finish_poll(
        Receipt {
            poll: old,
            result: Ok(OrderStatus::Success),
        },
        4500,
    );
    assert!(m.take_event().is_none());
    assert_eq!(m.window_id(), Some(f.id));
    answer(m, 7000, Ok(OrderStatus::Success));
    assert_eq!(
        m.take_event().unwrap().refresh(),
        Some(Purpose::Subscription)
    );
}

#[test]
fn starting_and_finishing_are_bound_to_one_login_revision_and_realm() {
    let mut f = Fixture::open();
    let other = Arc::new(());
    for profile in [
        owner(&other, Realm::Xingmang, 1),
        owner(&f.login, Realm::Xingmang, 2),
        owner(&f.login, Realm::Legacy, 1),
    ] {
        let ticket = parse_topup(f.profile.id, &f.profile.active, FORM, 1.0).unwrap();
        assert_eq!(f.monitor.start(ticket, &profile, 10), Err(Failure::Stale));
        assert_eq!(f.monitor.window_id(), Some(f.id));
    }
    let poll = f.monitor.begin_poll(3000).unwrap();
    drop(f.login);
    f.monitor.finish_poll(
        Receipt {
            poll,
            result: Ok(OrderStatus::Success),
        },
        3100,
    );
    assert!(f.monitor.take_event().is_none());
    assert_eq!(f.monitor.window_id(), None);
}

#[test]
fn a_failed_switch_reuses_the_original_deadline_but_requires_a_fresh_reader() {
    for already_closed in [false, true] {
        let mut f = Fixture::open();
        let m = &mut f.monitor;
        if already_closed {
            m.close(f.id, 1000);
            closed(m, CloseReason::User, true);
        }
        let poll = m.begin_poll(6000).unwrap();
        m.suspend(10_000);
        drop(f.login);
        assert!(m.begin_poll(15_000).is_none());
        let login = Arc::new(());
        m.resume(Some(&owner(&login, Realm::Xingmang, 1)), 20_000);
        assert_eq!(
            m.deadline_ms(),
            Some(if already_closed { 901_000 } else { 910_000 })
        );
        if !already_closed {
            closed(m, CloseReason::AccountSwitch, true);
        }
        m.finish_poll(
            Receipt {
                poll,
                result: Ok(OrderStatus::Success),
            },
            21_000,
        );
        assert!(m.take_event().is_none());
        answer(m, 25_000, Ok(OrderStatus::Failed));
        let event = m.take_event().unwrap();
        assert_eq!(event.status, Status::Failed);
        assert_eq!(event.refresh(), None);
    }
}

#[test]
fn sign_out_replacement_or_changed_identity_discard_suspended_work_silently() {
    for mode in 0..5 {
        let mut f = Fixture::open();
        f.monitor.suspend(1000);
        match mode {
            0 => f.monitor.resume(None, 2000),
            1 => f
                .monitor
                .resume(Some(&owner(&f.login, Realm::Legacy, 1)), 2000),
            2 => f
                .monitor
                .resume(Some(&owner(&f.login, Realm::Xingmang, 2)), 2000),
            3 => {
                f.monitor.destroy();
                f.monitor.resume(Some(&f.profile), 2000);
            }
            _ => {
                f.replace(LINK, "stripe", 2000);
                f.monitor.resume(Some(&f.profile), 2100);
                assert_eq!(f.monitor.window_id(), Some(f.id));
            }
        }
        assert!(f.monitor.begin_poll(10_000).is_none());
        assert!(f.monitor.take_event().is_none());
    }
}

#[test]
fn stale_results_are_silent_while_dropped_operations_can_be_retried() {
    let mut f = Fixture::open();
    drop(f.monitor.begin_poll(3000).unwrap());
    assert!(f.monitor.begin_poll(3001).is_none());
    answer(&mut f.monitor, 6000, Err(Failure::Stale));
    assert!(f.monitor.take_event().is_none());
    assert_eq!(f.monitor.window_id(), None);
    assert!(!f.monitor.confirming());
}
