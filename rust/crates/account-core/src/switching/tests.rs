use super::*;
use crate::{Alias, LoginInput, LoginReply, Package, Storage};

fn xm(user: u64) -> AccountId {
    AccountId::new(Realm::Xingmang, user).unwrap()
}

fn legacy(user: u64) -> AccountId {
    AccountId::new(Realm::Legacy, user).unwrap()
}

fn active() -> LoginFlow {
    let mut flow = LoginFlow::new(Package::Bound(Realm::Xingmang), Storage::Protected);
    flow.add_saved(xm(1)).unwrap();
    flow.add_saved(xm(2)).unwrap();
    flow.load_binding(Alias(1), xm(1));
    let LoginAction::CheckSession(ticket, _) = flow.begin_saved(xm(1)).unwrap() else {
        panic!()
    };
    let _ = flow.session_reply(ticket, Some(xm(1))).unwrap();
    flow
}

fn input() -> LoginInput<'static> {
    LoginInput {
        identifier: "Sample＠Example。TEST",
        selected: None,
        has_password: true,
        agreed: true,
        remember: true,
    }
}

fn enter(switch: &mut SwitchFlow, flow: &LoginFlow, request: SwitchRequest) -> Ticket {
    let SwitchAction::EnterLogin(ticket, Realm::Xingmang) =
        switch.begin(flow, request, false, 0).unwrap()
    else {
        panic!()
    };
    ticket
}

fn submit(switch: &mut SwitchFlow, flow: &LoginFlow, request: SwitchRequest) -> Ticket {
    let form = enter(switch, flow, request);
    let SwitchAction::Login(LoginAction::SubmitLogin(ticket, Realm::Xingmang)) =
        switch.login(form, input(), |_| Alias(2)).unwrap()
    else {
        panic!()
    };
    ticket
}

fn check(switch: &mut SwitchFlow, flow: &LoginFlow) -> Ticket {
    let SwitchAction::Login(LoginAction::CheckSession(ticket, account)) = switch
        .begin(flow, SwitchRequest::Switch(xm(2)), false, 0)
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(account, xm(2));
    ticket
}

fn accepted(switch: &mut SwitchFlow, submit: Ticket, account: AccountId) -> Ticket {
    let SwitchAction::Login(LoginAction::CheckSession(ticket, target)) = switch
        .login_reply(submit, Ok(LoginReply::Accepted(account)), 20)
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(target, account);
    ticket
}

fn persist(switch: &mut SwitchFlow, check: Ticket, account: AccountId) -> Ticket {
    let SwitchAction::Persist(ticket, target) = switch.session_reply(check, Some(account)).unwrap()
    else {
        panic!()
    };
    assert_eq!(target, account);
    ticket
}

#[test]
fn paid_work_finishing_does_not_authorize_any_transition() {
    for request in [
        SwitchRequest::Add(Realm::Xingmang),
        SwitchRequest::Relogin(xm(2)),
        SwitchRequest::Switch(xm(2)),
    ] {
        let flow = active();
        let mut switch = SwitchFlow::default();
        let job = switch.start_operation().unwrap();
        let SwitchAction::ConfirmPaid(prompt) = switch.begin(&flow, request, true, 0).unwrap()
        else {
            panic!()
        };
        switch.finish_operation(job).unwrap();
        assert_eq!(switch.poll(prompt, 40_000), Err(Failure::Stale));
        assert_eq!(switch.ticket(), Some(prompt));
        assert_eq!(
            switch.confirm(prompt, false, 40_000),
            Ok(SwitchAction::Cancelled)
        );
        assert!(!switch.busy());
        assert_eq!(switch.confirm(prompt, true, 40_001), Err(Failure::Stale));
        assert_eq!(flow.active(), Some(xm(1)));
        assert_eq!(switch.take_cleanup(), None);
    }
}

#[test]
fn quiesce_rejects_overlapping_jobs_and_times_out_before_starting_auth() {
    let flow = active();
    let mut switch = SwitchFlow::default();
    let request = SwitchRequest::Switch(xm(2));
    let first = switch.start_operation().unwrap();
    let second = switch.start_operation().unwrap();
    let SwitchAction::ConfirmPaid(prompt) = switch.begin(&flow, request, true, 0).unwrap() else {
        panic!()
    };
    let SwitchAction::Wait(wait) = switch.confirm(prompt, true, 50_000).unwrap() else {
        panic!()
    };
    assert_eq!(switch.cancel_ticket(prompt), Err(Failure::Stale));
    assert_eq!(
        switch.begin(&flow, request, false, 50_001),
        Err(Failure::Busy)
    );
    assert_eq!(switch.start_operation(), Err(Failure::Busy));
    switch.finish_operation(first).unwrap();
    assert_eq!(switch.finish_operation(first), Err(Failure::Stale));
    assert_eq!(switch.poll(wait, 79_999), Ok(SwitchAction::Wait(wait)));
    assert_eq!(switch.poll(wait, 80_000), Err(Failure::Timeout));
    assert_eq!(switch.poll(wait, 80_001), Err(Failure::Stale));
    assert_eq!(switch.take_cleanup(), None);
    assert_eq!(flow.active(), Some(xm(1)));
    let SwitchAction::Wait(again) = switch.begin(&flow, request, false, 90_000).unwrap() else {
        panic!()
    };
    switch.finish_operation(second).unwrap();
    assert!(matches!(
        switch.poll(again, 90_001),
        Ok(SwitchAction::Login(LoginAction::CheckSession(_, target))) if target == xm(2)
    ));
    assert_eq!(switch.poll(again, 90_002), Err(Failure::Stale));
}

#[test]
fn package_checks_precede_prompts_and_same_number_in_another_realm_is_distinct() {
    let mut flow = active();
    flow.add_saved(legacy(2)).unwrap();
    let mut switch = SwitchFlow::default();
    for request in [
        SwitchRequest::Add(Realm::Legacy),
        SwitchRequest::Switch(legacy(2)),
        SwitchRequest::Remove(legacy(2)),
        SwitchRequest::Relogin(legacy(2)),
    ] {
        assert_eq!(
            switch.begin(&flow, request, true, 0),
            Err(Failure::WrongRealm)
        );
        assert!(!switch.busy());
    }
    assert_eq!(
        switch.begin(&flow, SwitchRequest::Switch(xm(3)), false, 0),
        Err(Failure::UnknownAccount)
    );
    let form = enter(&mut switch, &flow, SwitchRequest::Relogin(xm(2)));
    let mut foreign = input();
    foreign.selected = Some(Realm::Legacy);
    assert_eq!(
        switch.login(form, foreign, |_| panic!()),
        Err(Failure::WrongRealm)
    );
    assert_eq!(switch.ticket(), Some(form));
    assert_eq!(switch.cancel_ticket(form), Ok(SwitchAction::Cancelled));
    assert_eq!(relogin_identifier(Realm::Legacy, "nickname"), "");
    assert_eq!(
        relogin_identifier(Realm::Legacy, " Sample＠Example。TEST "),
        "Sample@Example.TEST"
    );
    assert_eq!(
        relogin_identifier(Realm::Xingmang, " nickname "),
        "nickname"
    );
}

#[test]
fn failed_saved_session_is_distinct_from_network_errors_and_preserves_the_source() {
    let flow = active();
    let mut switch = SwitchFlow::default();
    let ticket = check(&mut switch, &flow);
    assert_eq!(
        switch.session_failed(ticket, Failure::Network),
        Err(Failure::Network)
    );
    assert_eq!(switch.expired(), None);
    for live in [None, Some(xm(3)), Some(legacy(2))] {
        let ticket = check(&mut switch, &flow);
        assert_eq!(
            switch.session_reply(ticket, live),
            Ok(SwitchAction::Expired(xm(2)))
        );
        assert_eq!(switch.expired(), Some(xm(2)));
        assert!(!switch.busy());
        assert_eq!(flow.active(), Some(xm(1)));
        assert_eq!(flow.visible_accounts().collect::<Vec<_>>(), [xm(1), xm(2)]);
        assert_eq!(switch.take_cleanup(), None);
    }
}

#[test]
fn saved_switch_publishes_after_commit_only_and_never_revokes_the_previous_session() {
    let mut flow = active();
    let mut switch = SwitchFlow::default();
    let check_id = check(&mut switch, &flow);
    let write_id = persist(&mut switch, check_id, xm(2));
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(
        switch.commit(&mut flow, check_id, Ok(())),
        Err(Failure::Stale)
    );
    assert_eq!(switch.ticket(), Some(write_id));
    assert_eq!(
        switch.commit(&mut flow, write_id, Err(Failure::StorageUnavailable)),
        Err(Failure::StorageUnavailable)
    );
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(switch.take_cleanup(), None);
    let check_id = check(&mut switch, &flow);
    let write_id = persist(&mut switch, check_id, xm(2));
    assert_eq!(
        switch.commit_with(&mut flow, write_id, |step| {
            assert_eq!(step, SwitchAction::Persist(write_id, xm(2)));
            Ok(())
        }),
        Ok(SwitchAction::Switched {
            account: xm(2),
            remember: Remember::LeaveUnchanged
        })
    );
    assert_eq!(flow.active(), Some(xm(2)));
    assert_eq!(flow.hint_owner(Alias(1)), Some(xm(1)));
    assert_eq!(
        switch.commit_with(&mut flow, write_id, |_| panic!()),
        Err(Failure::Stale)
    );
    assert_eq!(switch.take_cleanup(), None);
}

#[test]
fn changed_source_including_same_account_relogin_rejects_the_write_before_io() {
    for new_owner in [xm(1), xm(2)] {
        let mut flow = active();
        let mut switch = SwitchFlow::default();
        let login = submit(&mut switch, &flow, SwitchRequest::Add(Realm::Xingmang));
        let check = accepted(&mut switch, login, xm(3));
        let write_id = persist(&mut switch, check, xm(3));
        let LoginAction::CheckSession(t, _) = flow.begin_saved(new_owner).unwrap() else {
            panic!()
        };
        let _ = flow.session_reply(t, Some(new_owner)).unwrap();
        assert_eq!(
            switch.commit_with(&mut flow, write_id, |_| panic!()),
            Err(Failure::Stale)
        );
        assert_eq!(flow.active(), Some(new_owner));
        assert_eq!(
            switch.take_cleanup(),
            Some(SessionCleanup::Candidate(login, xm(3)))
        );
        assert!(!switch.busy());
    }
}

#[test]
fn relogin_persistence_failure_discards_only_the_new_session_and_retains_old_aliases() {
    for target in [xm(1), xm(2)] {
        let mut flow = active();
        let mut switch = SwitchFlow::default();
        let request = SwitchRequest::Relogin(target);
        let submit_id = submit(&mut switch, &flow, request);
        let check = accepted(&mut switch, submit_id, target);
        let write = persist(&mut switch, check, target);
        assert_eq!(switch.take_cleanup(), None);
        assert_eq!(
            switch.commit(&mut flow, write, Err(Failure::DiskFull)),
            Err(Failure::DiskFull)
        );
        assert_eq!(flow.active(), Some(xm(1)));
        assert_eq!(flow.hint_owner(Alias(2)), None);
        assert_eq!(
            switch.take_cleanup(),
            Some(SessionCleanup::Candidate(submit_id, target))
        );
        assert_eq!(switch.take_cleanup(), None);
        let login = submit(&mut switch, &flow, request);
        let check = accepted(&mut switch, login, target);
        let write = persist(&mut switch, check, target);
        assert_eq!(
            switch.commit(&mut flow, write, Ok(())),
            Ok(SwitchAction::Switched {
                account: target,
                remember: Remember::Save
            })
        );
        assert_eq!(flow.active(), Some(target));
        assert_eq!(flow.hint_owner(Alias(2)), Some(target));
        assert_eq!(
            switch.take_cleanup(),
            Some(SessionCleanup::Replaced(write, target))
        );
        assert_eq!(switch.take_cleanup(), None);
    }
}

#[test]
fn cancelled_and_mismatched_logins_cannot_dismiss_or_replace_the_original_account() {
    let flow = active();
    let mut switch = SwitchFlow::default();
    let request = SwitchRequest::Relogin(xm(2));
    let old = submit(&mut switch, &flow, request);
    assert_eq!(switch.cancel_ticket(old), Ok(SwitchAction::Cancelled));
    assert_eq!(switch.take_cleanup(), Some(SessionCleanup::Abandoned(old)));
    let login = submit(&mut switch, &flow, request);
    assert_eq!(
        switch.login_reply(old, Ok(LoginReply::Accepted(xm(2))), 0),
        Err(Failure::Stale)
    );
    assert_eq!(switch.ticket(), Some(login));
    assert_eq!(
        switch.login_reply(login, Err(Failure::Credentials), 0),
        Err(Failure::Credentials)
    );
    assert_eq!(switch.take_cleanup(), None);
    for wrong in [xm(1), legacy(2)] {
        let login = submit(&mut switch, &flow, request);
        assert_eq!(
            switch.login_reply(login, Ok(LoginReply::Accepted(wrong)), 0),
            Err(Failure::SessionLost)
        );
        assert_eq!(
            switch.take_cleanup(),
            Some(SessionCleanup::Candidate(login, wrong))
        );
    }
    let login = submit(&mut switch, &flow, request);
    let check = accepted(&mut switch, login, xm(2));
    assert_eq!(switch.session_reply(check, None), Err(Failure::SessionLost));
    assert_eq!(
        switch.take_cleanup(),
        Some(SessionCleanup::Candidate(login, xm(2)))
    );
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(flow.hint_owner(Alias(2)), None);
}

#[test]
fn only_confirmed_local_removal_or_logout_can_end_the_exact_session() {
    let mut flow = active();
    let mut switch = SwitchFlow::default();
    assert_eq!(
        switch.begin(&flow, SwitchRequest::Remove(xm(1)), false, 0),
        Err(Failure::Busy)
    );
    let remove = SwitchRequest::Remove(xm(2));
    for request in [remove, SwitchRequest::SignOut] {
        let write = switch
            .begin(&flow, request, false, 0)
            .unwrap()
            .ticket()
            .unwrap();
        assert_eq!(
            switch.commit(&mut flow, write, Err(Failure::StorageUnavailable)),
            Err(Failure::StorageUnavailable)
        );
        assert_eq!(switch.take_cleanup(), None);
        assert_eq!(flow.active(), Some(xm(1)));
        assert_eq!(flow.visible_accounts().collect::<Vec<_>>(), [xm(1), xm(2)]);
    }
    let SwitchAction::Remove(write, _) = switch.begin(&flow, remove, false, 0).unwrap() else {
        panic!()
    };
    assert_eq!(
        switch.commit(&mut flow, write, Ok(())),
        Ok(SwitchAction::Removed(xm(2)))
    );
    assert_eq!(flow.visible_accounts().collect::<Vec<_>>(), [xm(1)]);
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(
        switch.take_cleanup(),
        Some(SessionCleanup::Removed(write, xm(2)))
    );
    assert_eq!(
        switch.begin(&flow, remove, false, 0),
        Err(Failure::UnknownAccount)
    );
    assert_eq!(switch.take_cleanup(), None);
    let SwitchAction::SignOut(write, _) = switch
        .begin(&flow, SwitchRequest::SignOut, false, 0)
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(
        switch.commit(&mut flow, write, Ok(())),
        Ok(SwitchAction::SignedOut(xm(1)))
    );
    assert_eq!(flow.active(), None);
    assert_eq!(flow.hint_owner(Alias(1)), Some(xm(1)));
    assert_eq!(flow.begin_saved(xm(1)), Err(Failure::UnknownAccount));
    assert_eq!(
        switch.take_cleanup(),
        Some(SessionCleanup::SignedOut(write, xm(1)))
    );
    assert_eq!(switch.take_cleanup(), None);
}

#[test]
fn add_follows_real_consent_and_retryable_factor_login_before_publishing() {
    let mut flow = active();
    let mut switch = SwitchFlow::default();
    let request = SwitchRequest::Add(Realm::Xingmang);
    let form = enter(&mut switch, &flow, request);
    let mut details = input();
    details.agreed = false;
    let SwitchAction::Login(LoginAction::AskConsent(consent)) = switch
        .login(form, details, |value| {
            assert_eq!(value, "sample@example.test");
            Alias(3)
        })
        .unwrap()
    else {
        panic!()
    };
    let SwitchAction::Login(LoginAction::SubmitLogin(submit, _)) =
        switch.consent(consent, true).unwrap()
    else {
        panic!()
    };
    let SwitchAction::Login(LoginAction::AskFactor(prompt)) = switch
        .login_reply(submit, Ok(LoginReply::SecondFactor), 100)
        .unwrap()
    else {
        panic!()
    };
    let code = crate::FactorCode::parse("１２３ ４-５６", false).unwrap();
    let SwitchAction::Login(LoginAction::SubmitFactor(first)) =
        switch.submit_factor(prompt, &code, 101).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        switch.factor_reply(first, Err(Failure::IncorrectFactor), 102),
        Err(Failure::IncorrectFactor)
    );
    let retry = switch.factor_prompt().unwrap();
    assert_ne!(retry, prompt);
    assert_eq!(
        switch.submit_factor(prompt, &code, 103),
        Err(Failure::Stale)
    );
    assert_eq!(switch.ticket(), Some(retry));
    let SwitchAction::Login(LoginAction::SubmitFactor(second)) =
        switch.submit_factor(retry, &code, 104).unwrap()
    else {
        panic!()
    };
    let SwitchAction::Login(LoginAction::CheckSession(check, _)) =
        switch.factor_reply(second, Ok(xm(3)), 105).unwrap()
    else {
        panic!()
    };
    let write = persist(&mut switch, check, xm(3));
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(flow.hint_owner(Alias(3)), None);
    assert_eq!(
        switch.commit(&mut flow, write, Ok(())),
        Ok(SwitchAction::Switched {
            account: xm(3),
            remember: Remember::Save
        })
    );
    assert_eq!(flow.hint_owner(Alias(3)), Some(xm(3)));
    assert_eq!(flow.active(), Some(xm(3)));
    assert_eq!(switch.take_cleanup(), None);
}

#[test]
fn a_full_history_never_evicts_an_account_or_commits_the_candidate() {
    let mut flow = active();
    for user in 3..=16 {
        flow.add_saved(xm(user)).unwrap();
    }
    let mut switch = SwitchFlow::default();
    let submit = submit(&mut switch, &flow, SwitchRequest::Add(Realm::Xingmang));
    let check = accepted(&mut switch, submit, xm(17));
    assert_eq!(
        switch.session_reply(check, Some(xm(17))),
        Err(Failure::AccountsFull)
    );
    assert_eq!(flow.visible_accounts().count(), 16);
    assert_eq!(flow.active(), Some(xm(1)));
    assert_eq!(
        switch.take_cleanup(),
        Some(SessionCleanup::Candidate(submit, xm(17)))
    );
    assert!(!switch.busy());
}

#[test]
fn expiry_is_cleared_only_after_successful_relogin_of_the_target() {
    let mut flow = active();
    let mut switch = SwitchFlow::default();
    let check_id = check(&mut switch, &flow);
    assert_eq!(
        switch.session_failed(check_id, Failure::SessionLost),
        Ok(SwitchAction::Expired(xm(2)))
    );
    let login = submit(&mut switch, &flow, SwitchRequest::Relogin(xm(2)));
    let check_id = accepted(&mut switch, login, xm(2));
    let write = persist(&mut switch, check_id, xm(2));
    assert_eq!(switch.expired(), Some(xm(2)));
    assert!(matches!(
        switch.commit(&mut flow, write, Ok(())),
        Ok(SwitchAction::Switched { .. })
    ));
    assert_eq!(switch.expired(), None);
}
