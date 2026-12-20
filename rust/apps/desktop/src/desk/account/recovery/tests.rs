use super::*;

#[test]
fn historical_recovery_never_exposes_a_mail_or_login_action() {
    assert_eq!(Stage::entry(Realm::Legacy), Stage::Website);
    assert_eq!(LEGACY_WEBSITE, "https://api.solov.cc");
    assert!(legacy_website(Realm::Legacy, false).is_none());
    assert!(legacy_website(Realm::Xingmang, true).is_none());
    assert!(
        legacy_website(Realm::Legacy, true).is_none(),
        "tests cannot open a browser"
    );
    assert!(Stage::Website.permits(Realm::Legacy, Action::VisitLegacy));
    assert!(!Stage::Email.permits(Realm::Legacy, Action::VisitLegacy));
    for action in [
        Action::Open,
        Action::Send,
        Action::Reset,
        Action::Choose,
        Action::UseTemporary,
        Action::Reveal,
        Action::Copy,
        Action::LoginTemporary,
        Action::Continue,
        Action::Backup,
        Action::Verify,
        Action::EditEmail,
        Action::RequestExit,
        Action::Discard,
    ] {
        assert!(!Stage::Website.permits(Realm::Legacy, action));
        assert!(!Stage::Email.permits(Realm::Legacy, action));
    }
    assert!(Stage::Website.permits(Realm::Legacy, Action::Back));
}

#[test]
fn stale_clicks_cannot_start_a_hidden_action() {
    use super::Action::*;
    use Realm::Xingmang;
    for (stage, expected) in [
        (Stage::Email, &[Send, Back][..]),
        (Stage::Code, &[Reset, Send, EditEmail, Back]),
        (Stage::Password, &[Choose, UseTemporary, RequestExit]),
        (
            Stage::Temporary,
            &[LoginTemporary, Reveal, Copy, RequestExit],
        ),
        (Stage::SignedIn, &[Continue, Reveal, Copy, Back]),
        (Stage::Factor, &[Backup, Verify, Back]),
        (Stage::ConfirmExit, &[Discard, Back]),
    ] {
        for action in [
            Open,
            VisitLegacy,
            Send,
            Reset,
            Choose,
            UseTemporary,
            Reveal,
            Copy,
            LoginTemporary,
            Continue,
            Backup,
            Verify,
            EditEmail,
            RequestExit,
            Discard,
            Back,
        ] {
            assert_eq!(stage.permits(Xingmang, action), expected.contains(&action));
        }
    }
}

#[test]
fn confirmation_matches_exactly_and_lengths_count_utf16_units() {
    assert!(password_error("🌟🌟🌟🌟", "🌟🌟🌟🌟").is_none());
    assert!(password_error("1234567", "1234567").is_some());
    assert!(password_error("12345678", "12345678 ").is_some());
    assert!(password_error("12345678", "").is_some());
    assert!(password_error(&"🌟".repeat(11), &"🌟".repeat(11)).is_some());
}

fn exercise_mail() -> (Client, TemporaryPassword) {
    let client = Client::sample(Realm::Xingmang);
    let mut mail = MailFlow::new(Package::Bound(client.realm()));
    let MailAction::Send(ticket) = mail
        .begin_recovery(client.realm(), SAMPLE_EMAIL, 0)
        .unwrap()
    else {
        panic!("expected send")
    };
    let reply = Job::Mail(ticket, Secret::new(SAMPLE_EMAIL.to_owned())).perform(&client);
    let Completion::Mail(returned, _, Ok(delivery)) = *reply else {
        panic!("expected sample receipt")
    };
    mail.reply(MailPurpose::Recovery, returned, Ok(()), 1)
        .unwrap();
    assert_eq!(
        mail.begin_recovery(client.realm(), SAMPLE_EMAIL, 1),
        Ok(MailAction::CoolingDown(60))
    );
    const LINK: &str = "https://xm.solov.cc/reset?token=sample-reset";
    let submit = mail.begin_reset(ticket, LINK, RECOVERY_ORIGIN).unwrap();
    let result = Job::Reset(submit, delivery, Secret::new(LINK.to_owned())).perform(&client);
    let Completion::Reset(returned, _, Ok(temp)) = *result else {
        panic!("expected sample reset")
    };
    mail.reset_reply(returned, Ok(())).unwrap();
    assert_eq!(mail.recovery_step(), RecoveryStep::NewPassword);
    mail.restart_recovery();
    assert_eq!(mail.remaining(MailPurpose::Recovery, 2), 60);
    (client, temp)
}

#[test]
fn sample_jobs_return_checked_sessions_for_both_password_choices() {
    for change in [true, false] {
        let (client, temp) = exercise_mail();
        let chosen = change.then(|| {
            (
                Secret::new("example-password".into()),
                Secret::new("example-password".into()),
            )
        });
        let reply = Job::Login(temp, chosen, true).perform(&client);
        let Completion::Login(temp, Ok(Outcome::Factor)) = *reply else {
            panic!("expected sample factor")
        };
        let reply = Job::Verify(temp, Secret::new("123456".into()), false).perform(&client);
        let Completion::Login(_, Ok(result)) = *reply else {
            panic!("expected session")
        };
        let session = match (change, result) {
            (true, Outcome::Changed(s)) | (false, Outcome::Temporary(s)) => s,
            _ => panic!("unexpected credential type"),
        };
        let Completion::Continue(session, Ok(())) = *Job::Continue(session).perform(&client) else {
            panic!("expected live session")
        };
        assert_eq!(session.profile().account.realm(), Realm::Xingmang);
        assert!(session.sign_out());
    }
}

#[test]
fn a_rejected_or_cancelled_login_does_not_spend_the_temporary_password() {
    let (client, temp) = exercise_mail();
    let result = Job::Login(temp, None, false).perform(&client);
    let Completion::Login(temp, Err(Failure::InvalidIdentifier)) = *result else {
        panic!("agreement required")
    };
    let result = Job::Login(temp, None, true).perform(&client);
    let Completion::Login(mut temp, Ok(Outcome::Factor)) = *result else {
        panic!("expected factor")
    };
    temp.cancel_factor();
    assert!(!temp.factor_pending());
    assert!(!temp.reveal().is_empty());
}
