use super::*;
use work::Reply;

fn sample(realm: Realm) -> Session {
    let client = Client::sample(realm);
    let login = if realm == Realm::Xingmang {
        "preview"
    } else {
        SAMPLE_EMAIL
    };
    let Login::Verified(session) = client.login(login, "example-only", true).unwrap() else {
        panic!("expected a signed-in sample")
    };
    session
}

fn perform(session: Session, request: Request) -> Completion {
    *Job { session, request }.perform()
}

#[test]
fn display_update_preserves_the_login_identifier_and_round_trips_on_reload() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let session = sample(realm);
        let name = session.profile().name.clone();
        let email = session.profile().email.clone();
        let result = perform(session, Request::Display("  晚风工作室 ".into()));
        assert!(matches!(result.reply, Reply::Display(Ok(()))));
        let result = perform(result.session, Request::Reload);
        assert!(matches!(result.reply, Reply::Reload(Ok(()))));
        let profile = result.session.profile();
        assert_eq!(result.session.display_name(), Some("晚风工作室"));
        if realm == Realm::Xingmang {
            assert_eq!(profile.name, name);
        }
        assert_eq!(profile.email, email);
        assert!(result.session.sign_out());
    }
}

#[test]
fn password_work_distinguishes_renewal_from_sign_in_again() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let session = sample(realm);
        let args = ["demo-before", "demo-after", "demo-after"].map(|s| Secret::new(s.to_owned()));
        let changed = perform(session, Request::Password(args));
        match realm {
            Realm::Xingmang => {
                assert!(matches!(
                    changed.reply,
                    Reply::Password(Ok(PasswordChange::Renewed))
                ));
                assert!(!changed.session.expired());
                assert!(changed.session.sign_out());
            }
            Realm::Legacy => {
                assert!(matches!(
                    changed.reply,
                    Reply::Password(Ok(PasswordChange::SignInAgain))
                ));
                assert!(changed.session.expired());
                let late = perform(changed.session, Request::Devices);
                assert!(matches!(late.reply, Reply::Lost));
            }
        }
    }
}

#[test]
fn only_another_device_from_the_current_batch_can_be_selected() {
    let initial = perform(sample(Realm::Xingmang), Request::Devices);
    let Reply::Devices(Ok(rows)) = initial.reply else {
        panic!("expected a device list")
    };
    let current = rows.iter().position(|d| d.current).unwrap();
    let other = rows.iter().position(|d| !d.current).unwrap();
    let size = rows.len();
    let list = Devices::Ready(rows);
    let choice = |index| Choice {
        generation: 7,
        index,
    };
    assert!(list.target(choice(Some(current)), 7).is_none());
    assert!(list.target(choice(Some(size)), 7).is_none());
    assert!(list.target(choice(Some(other)), 8).is_none());
    let selected = list.target(choice(Some(other)), 7).unwrap();
    let ignored = perform(initial.session, Request::Remove(selected));
    let Reply::Removed {
        result: Ok(1),
        refreshed: Some(Ok(rows)),
    } = ignored.reply
    else {
        panic!("expected a refreshed list after removal")
    };
    assert_eq!(rows.len() + 1, size);
    let rest = Devices::Ready(rows)
        .target(
            Choice {
                generation: 9,
                index: None,
            },
            9,
        )
        .unwrap();
    let result = perform(ignored.session, Request::Remove(rest));
    let Reply::Removed {
        result: Ok(_),
        refreshed: Some(Ok(rows)),
    } = result.reply
    else {
        panic!("expected an updated list after removing the other devices")
    };
    assert!(rows.iter().all(|d| d.current));
    assert!(Devices::Ready(rows).target(choice(None), 7).is_none());
    assert!(result.session.sign_out());
}
