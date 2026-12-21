use super::controller::Effect;
use super::*;

fn sample(realm: Realm) -> (Session, AccountId, State) {
    let name = if realm == Realm::Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a synthetic login")
    };
    let service = session.plans().unwrap();
    let owner = service.account();
    let mut state = State {
        service: Some(service),
        active: true,
        ..State::default()
    };
    run(&mut state, owner, Action::Open);
    (session, owner, state)
}

fn run(state: &mut State, owner: AccountId, action: Action) -> Effect {
    state
        .act(owner, action)
        .unwrap_or_else(|e| panic!("{}", e.message()))
}

#[test]
fn each_cycle_and_usage_window_handles_missing_and_over_limit_values() {
    for unit in ["year", "month", "day", "hour", "custom"] {
        assert!(Cycle::All.accepts(unit));
        assert_eq!(
            Cycle::ALL[1..].iter().filter(|c| c.accepts(unit)).count(),
            1
        );
    }
    assert_eq!(status::quota_ratio(Some(4), Some(8)), Some(0.5));
    assert_eq!(status::quota_ratio(Some(15), Some(8)), Some(1.));
    assert_eq!(status::quota_ratio(None, Some(8)), None);
    assert_eq!(status::quota_ratio(Some(0), Some(0)), None);
    assert_eq!(status::quota_ratio(Some(-1), Some(8)), None);
}

#[test]
fn a_changed_renewal_needs_a_new_click_and_a_withdrawn_one_stays_blocked() {
    for (change, (_, kind)) in CHANGES.into_iter().enumerate() {
        let (_session, owner, mut state) = sample(Realm::Xingmang);
        let balance = state.loaded(owner).unwrap().balance_micro_usd;
        run(&mut state, owner, Action::Renew(7));
        let serial = state.serial;
        run(&mut state, owner, Action::Simulate(change, serial));
        let submit = Action::Confirm(state.serial);
        assert!(matches!(run(&mut state, owner, submit), Effect::None));
        let order = state.purchase().unwrap();
        assert!(order.renewing && order.warning.is_some());
        match kind {
            SampleChange::Withdraw => assert!(order.gone && order.proof.is_none()),
            SampleChange::BalanceOff => assert_ne!(order.method, Some(Method::Balance)),
            _ => assert!(!order.gone),
        }
        assert!(matches!(run(&mut state, owner, submit), Effect::None));
        assert!(state.purchase().is_some());
        assert_eq!(state.loaded(owner).unwrap().balance_micro_usd, balance);
        run(&mut state, owner, Action::Restore);
        assert!(state.purchase().is_none());
        assert!(plan_by_id(state.loaded(owner).unwrap(), 7).is_some());
    }
}

#[test]
fn a_new_approval_uses_the_updated_price_exactly_once() {
    let (_session, owner, mut state) = sample(Realm::Xingmang);
    run(&mut state, owner, Action::Renew(7));
    let serial = state.serial;
    run(&mut state, owner, Action::Simulate(0, serial));
    let first = Action::Confirm(state.serial);
    assert!(matches!(run(&mut state, owner, first), Effect::None));
    let review = state.purchase().unwrap().proof.as_ref().unwrap();
    assert_eq!(review.plan().price_micros, 2_500_000);
    assert!(review.renewing());
    let revised = Action::Confirm(state.serial);
    assert!(matches!(run(&mut state, owner, first), Effect::None));
    assert!(matches!(run(&mut state, owner, revised), Effect::Purchased));
    assert!(matches!(run(&mut state, owner, revised), Effect::None));
    assert_eq!(state.loaded(owner).unwrap().balance_micro_usd, Some(60_000));
}

#[test]
fn an_insufficient_wallet_cannot_use_a_previous_online_approval() {
    let (_session, owner, mut state) = sample(Realm::Xingmang);
    run(&mut state, owner, Action::Select(8));
    let initial = state.purchase().unwrap();
    assert!(initial.proof.is_some() && initial.method != Some(Method::Balance));
    let online = state.serial;
    run(&mut state, owner, Action::Method(0, online));
    let order = state.purchase().unwrap();
    assert_eq!(order.method, Some(Method::Balance));
    assert!(order.proof.is_none());
    let invalid = Action::Confirm(state.serial);
    assert!(matches!(
        run(&mut state, owner, Action::Confirm(online)),
        Effect::None
    ));
    assert!(matches!(run(&mut state, owner, invalid), Effect::None));
    assert!(state.checkout_summary().is_none());
    assert_eq!(
        state.loaded(owner).unwrap().balance_micro_usd,
        Some(2_560_000)
    );
}

#[test]
fn cancelling_or_leaving_a_preview_does_not_hide_a_plan_on_the_next_visit() {
    let (session, owner, mut state) = sample(Realm::Xingmang);
    for confirmed in [false, true] {
        run(&mut state, owner, Action::Renew(7));
        let serial = state.serial;
        run(&mut state, owner, Action::Simulate(3, serial));
        if confirmed {
            let approve = Action::Confirm(state.serial);
            run(&mut state, owner, approve);
            assert!(state.purchase().unwrap().gone);
            state.exit();
            state.service = Some(session.plans().unwrap());
            state.active = true;
        } else {
            run(&mut state, owner, Action::Cancel);
        }
        run(&mut state, owner, Action::Refresh);
        let data = state.loaded(owner).unwrap();
        assert!(plan_by_id(data, 7).is_some());
        assert_eq!(data.balance_micro_usd, Some(2_560_000));
        assert!(state.simulated.is_none());
    }
}

#[test]
fn balance_purchase_spends_once_and_only_usd_shortfall_prefills_the_wallet() {
    let (_session, owner, mut state) = sample(Realm::Xingmang);
    let before = state.loaded(owner).unwrap();
    let expiry = before.renewal(7).unwrap().ends_at_ms;
    assert_eq!(shortfall(before, plan_by_id(before, 8).unwrap()), Some(28));
    assert_eq!(shortfall(before, plan_by_id(before, 9).unwrap()), None);
    run(&mut state, owner, Action::Select(8));
    let transfer = Action::Shortfall(state.serial);
    assert!(matches!(
        run(&mut state, owner, transfer),
        Effect::Shortfall(28)
    ));
    assert!(matches!(run(&mut state, owner, transfer), Effect::None));
    run(&mut state, owner, Action::Renew(7));
    let submit = Action::Confirm(state.serial);
    assert!(matches!(run(&mut state, owner, submit), Effect::Purchased));
    assert!(matches!(run(&mut state, owner, submit), Effect::None));
    let after = state.loaded(owner).unwrap();
    assert_eq!(after.balance_micro_usd, Some(560_000));
    assert!(after.renewal(7).unwrap().ends_at_ms > expiry);
}

#[test]
fn preference_requires_confirmation_and_is_preserved_by_reload() {
    let (_session, owner, mut state) = sample(Realm::Xingmang);
    for pref in [
        Preference::WalletFirst,
        Preference::SubscriptionOnly,
        Preference::WalletOnly,
        Preference::SubscriptionFirst,
    ] {
        run(&mut state, owner, Action::Preference(pref));
        assert_ne!(state.loaded(owner).unwrap().preference, Some(pref));
        let confirm = Action::Confirm(state.serial);
        assert!(matches!(run(&mut state, owner, confirm), Effect::Saved));
        run(&mut state, owner, Action::Refresh);
        assert_eq!(state.loaded(owner).unwrap().preference, Some(pref));
    }
}

#[test]
fn legacy_groups_do_not_unlock_renewal_preference_or_balance_payments() {
    let (_session, owner, mut state) = sample(Realm::Legacy);
    run(
        &mut state,
        owner,
        Action::Preference(Preference::WalletOnly),
    );
    run(&mut state, owner, Action::Renew(7));
    assert!(!state.nested());
    let data = state.loaded(owner).unwrap();
    assert!(!methods(data, plan_by_id(data, 7).unwrap()).contains(&Method::Balance));
    run(&mut state, owner, Action::Select(7));
    assert!(!state.purchase().unwrap().renewing);
    let transfer = Action::Shortfall(state.serial);
    assert!(matches!(run(&mut state, owner, transfer), Effect::None));
    let confirm = Action::Confirm(state.serial);
    let Effect::Checkout(ticket) = run(&mut state, owner, confirm) else {
        panic!("expected a synthetic subscription ticket")
    };
    assert_eq!(
        ticket.kind(),
        xingmang_account_service::checkout::Kind::QrCode
    );
    assert_eq!(
        ticket.purpose(),
        xingmang_account_service::checkout::Purpose::Subscription
    );
    assert!(state.checkout_summary().is_some());
    state.exit();
    assert!(state.checkout_summary().is_none());
}

#[test]
fn losing_the_original_login_disables_a_pending_review_even_for_the_same_user_id() {
    let (session, owner, mut state) = sample(Realm::Xingmang);
    run(&mut state, owner, Action::Renew(7));
    let action = Action::Confirm(state.serial);
    drop(session);
    assert!(state.loaded(owner).is_none());
    assert!(state.act(owner, action).is_err());
    assert!(!state.active() && !state.nested());
}
