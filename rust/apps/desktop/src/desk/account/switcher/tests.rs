use super::*;

fn account(realm: Realm, value: u64) -> AccountId {
    AccountId::new(realm, value).unwrap()
}

fn active(id: AccountId) -> LoginFlow {
    let mut flow = LoginFlow::new(Package::Bound(id.realm()), Storage::SessionOnly);
    flow.add_saved(id).unwrap();
    let LoginAction::CheckSession(ticket, _) = flow.begin_saved(id).unwrap() else {
        panic!("expected saved login check");
    };
    assert!(matches!(
        flow.session_reply(ticket, Some(id)),
        Ok(LoginAction::Authenticated { account, .. }) if account == id
    ));
    flow
}

#[test]
fn saved_actions_are_scoped_to_the_verified_realm_and_an_inactive_row() {
    let primary = account(Realm::Xingmang, 71);
    let other = account(Realm::Xingmang, 72);
    let historical = account(Realm::Legacy, 72);
    let mut state = State::default();
    assert!(state.allows(primary, Intent::Add(other)));
    assert!(!state.allows(primary, Intent::Add(historical)));
    assert!(!state.allows(primary, Intent::Remove(primary)));
    assert!(!state.allows(primary, Intent::Switch(other)));
    state.saved.push(Saved {
        id: other,
        name: "备用".to_owned(),
        session: None,
    });
    assert!(state.allows(primary, Intent::Relogin(other)));
    assert!(state.allows(primary, Intent::Remove(other)));
    assert!(!state.allows(primary, Intent::Relogin(historical)));
    assert!(!state.allows(primary, Intent::Add(other)));
    assert!(!state.allows(primary, Intent::Switch(other)));
    assert!(!state.allows(primary, Intent::Expire(other)));
}

#[test]
fn a_new_login_or_reopened_panel_invalidates_old_confirmations_and_results() {
    let mut state = State::default();
    let first = Scope {
        account: account(Realm::Legacy, 71),
        generation: 9,
    };
    state.open(first);
    let previous = state.revision;
    state.report = Some((first, Report::default()));
    state.dismiss();
    state.open(first);
    assert!(previous != state.revision);
    assert!(state.report.is_some());
    let next = Scope {
        generation: 10,
        ..first
    };
    state.open(next);
    assert!(state.report.is_none());
    assert_eq!(state.selection.as_ref().map(Selection::scope), Some(next));
    let mut reset = State::default();
    reset.open(next);
    assert!(previous != reset.revision);
}

#[test]
fn both_practice_sites_verify_the_exact_target_before_promoting_or_removing_it() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        for (from, to) in [(71, 72), (72, 71)] {
            let current = account(realm, from);
            let other = account(realm, to);
            let mut flow = active(current);
            let mut state = State::default();
            let SwitchAction::EnterLogin(request, _) = state
                .flow
                .begin(&flow, SwitchRequest::Add(realm), false, 0)
                .unwrap()
            else {
                panic!("expected example login")
            };
            let (action, session) = state.login(request, other, Alias(4), 1).unwrap();
            let (verified, session) = match action {
                SwitchAction::Login(LoginAction::AskFactor(prompt)) => {
                    assert_eq!((realm, to), (Realm::Xingmang, 71));
                    state.verify(prompt, 2).unwrap()
                }
                _ => (action, session),
            };
            let SwitchAction::Login(LoginAction::CheckSession(ticket, expected)) = verified else {
                panic!("expected independent session check")
            };
            assert_eq!(expected, other);
            assert_eq!(session.as_ref().and_then(checked_id), Some(other));
            let SwitchAction::Persist(commit, id) =
                state.flow.session_reply(ticket, Some(other)).unwrap()
            else {
                panic!("expected local commit")
            };
            assert_eq!(id, other);
            assert_eq!(flow.active(), Some(current));
            assert!(
                matches!(state.flow.commit(&mut flow, commit, Ok(())), Ok(SwitchAction::Switched {account, ..}) if account == other)
            );
            assert_eq!(flow.active(), Some(other));
            state.saved.push(Saved {
                id: current,
                name: String::new(),
                session: None,
            });
            let SwitchAction::Remove(ticket, _) = state
                .flow
                .begin(&flow, SwitchRequest::Remove(current), false, 3)
                .unwrap()
            else {
                panic!("expected inactive account removal")
            };
            assert_eq!(state.remove(&mut flow, ticket, other), Err(Failure::Busy));
            assert_eq!(state.saved.len(), 1);
            state.remove(&mut flow, ticket, current).unwrap();
            assert!(state.saved.is_empty());
            assert_eq!(flow.active(), Some(other));
            assert!(flow.visible_accounts().eq([other]));
        }
    }
}

#[test]
fn changed_login_flow_does_not_remove_or_end_a_saved_practice_session() {
    let current = account(Realm::Legacy, 71);
    let other = account(Realm::Legacy, 72);
    let mut flow = active(current);
    flow.add_saved(other).unwrap();
    let mut state = State::default();
    let client = Client::sample_alternate(other.realm());
    let Login::Verified(session) = client
        .login("preview2@example.test", "sample-only", true)
        .unwrap()
    else {
        panic!("expected practice session")
    };
    let watch = session.watch_profile().unwrap();
    state.saved.push(Saved {
        id: other,
        name: String::new(),
        session: Some(session),
    });
    let SwitchAction::Remove(ticket, _) = state
        .flow
        .begin(&flow, SwitchRequest::Remove(other), false, 0)
        .unwrap()
    else {
        panic!("expected inactive account removal")
    };
    flow.sign_out();
    assert_eq!(state.remove(&mut flow, ticket, other), Err(Failure::Stale));
    assert!(state.saved.iter().any(|row| row.id == other));
    assert_eq!(watch.current(), Some(other));
}
