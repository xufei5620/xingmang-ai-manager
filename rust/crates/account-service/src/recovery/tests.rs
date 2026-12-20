use super::*;
use crate::transport::{Exchange, Response, Route};
use crate::{Body, Line};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const ADDRESS: &str = "sample@example.test";
const GENERATED: &str = " temporary sample ";
const NEW: &str = " password 新 ";
const OK: &str = r#"{"success":true}"#;
const RESET: &str = r#"{"success":true,"data":" temporary sample "}"#;
const LOGIN: &str = r#"{"success":true,"data":{"user":{"id":7,"username":"preview"},"access_token":"sample-before"}}"#;
const PROFILE: &str =
    r#"{"success":true,"data":{"id":7,"username":"preview","email":"Sample@example.test"}}"#;
const PROOF: &str = r#"{"success":true,"data":{"method":"password","scope":"account.password.change","proof_token":"sample-proof"}}"#;
const CHANGED: &str =
    r#"{"success":true,"data":{"access_token":"sample-after","access_expires_at":null}}"#;

struct Mock(Mutex<VecDeque<(&'static str, u16, &'static str)>>);

impl Exchange for Mock {
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
        assert_eq!(route.realm, Realm::Xingmang);
        assert_eq!(route.line, Line::Direct);
        let path = call.path(route.realm).unwrap();
        let check = |body: &Body, expected| {
            assert!(serde_json::from_slice::<serde_json::Value>(body).unwrap() == expected);
        };
        let op = match call {
            Call::Recovery(Operation::Mail(email)) => {
                assert_eq!(path, "/api/reset_password");
                assert!(email == ADDRESS);
                "mail"
            }
            Call::Recovery(Operation::Reset(body)) => {
                assert_eq!(path, "/api/user/reset");
                check(&body, json!({"email":ADDRESS,"token":"example+code"}));
                "reset"
            }
            Call::Login(body) => {
                check(&body, json!({"username":ADDRESS,"password":GENERATED}));
                "login"
            }
            Call::Verify(body) => {
                check(&body, json!({"code":"123456","flow_token":"example-flow"}));
                "factor"
            }
            Call::User(auth) => {
                assert_eq!(auth.account.user_id(), 7);
                match auth.token.as_str() {
                    "sample-before" => "before",
                    "sample-after" => "after",
                    _ => panic!("unexpected session"),
                }
            }
            Call::Recovery(Operation::Proof(auth, body)) => {
                assert_eq!(path, "/api/verify");
                assert!(auth.token.as_str() == "sample-before");
                check(
                    &body,
                    json!({"method":"password","scope":"account.password.change","password":GENERATED}),
                );
                "proof"
            }
            Call::Recovery(Operation::Change(auth, body, proof)) => {
                assert_eq!(path, "/api/user/self");
                assert!(auth.token.as_str() == "sample-before" && proof == "sample-proof");
                check(&body, json!({"password":NEW,"original_password":GENERATED}));
                "change"
            }
            Call::Logout(_) => "logout",
            _ => panic!("unexpected operation"),
        };
        let (expected, status, body) = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .expect("no extra requests");
        assert_eq!(op, expected);
        if status == 0 {
            return Err(Failure::Timeout);
        }
        Ok(Response {
            status,
            body: Body::new(body.as_bytes().to_vec()),
        })
    }
}

fn mock(steps: &[(&'static str, u16, &'static str)]) -> (Client, Arc<Mock>) {
    let wire = Arc::new(Mock(Mutex::new(steps.iter().copied().collect())));
    (
        Client {
            route: Route {
                realm: Realm::Xingmang,
                line: Line::Direct,
            },
            wire: wire.clone(),
        },
        wire,
    )
}

fn submitted(tail: &[(&'static str, u16, &'static str)]) -> (TemporaryPassword, Arc<Mock>) {
    let mut steps = vec![("mail", 200, OK), ("reset", 200, RESET)];
    steps.extend_from_slice(tail);
    let (client, wire) = mock(&steps);
    let mut mail = client
        .send_recovery_email(" Sample＠Example。Test ")
        .unwrap();
    let temp = mail.reset(" example+code ").unwrap();
    assert!(matches!(
        mail.reset("example+code"),
        Err(Error::Service(Failure::Stale))
    ));
    (temp, wire)
}

#[test]
fn historical_and_malformed_addresses_never_send_mail() {
    let (mut client, _) = mock(&[]);
    for address in [
        "nickname",
        "x@e.test\0",
        "x@y@example.test",
        &"a".repeat(400),
    ] {
        assert!(matches!(
            client.send_recovery_email(address),
            Err(Failure::InvalidRecoveryEmail)
        ));
    }
    client.route.realm = Realm::Legacy;
    assert!(matches!(
        client.send_recovery_email(ADDRESS),
        Err(Failure::WebsiteRequired)
    ));
    assert_eq!(
        Call::Recovery(Operation::Mail(ADDRESS)).validate(client.route),
        Err(Failure::WrongRealm)
    );
    assert_eq!(
        Call::Recovery(Operation::Reset(Body::new(vec![0]))).validate(client.route),
        Err(Failure::WrongRealm)
    );
}

#[test]
fn trusted_origin_is_independent_of_line_and_pasted_address() {
    let (client, wire) = mock(&[("mail", 200, OK), ("reset", 200, RESET)]);
    let mut mail = client.send_recovery_email(ADDRESS).unwrap();
    for bad in [
        "https://xm.solov.cc.evil.test/?token=bad",
        "https://api.solov.cc/?token=bad",
        "https://xm-direct.solov.cc/?token=bad",
        "http://xm.solov.cc/?token=bad",
        "https://xm.solov.cc/?token=test&%74oken=test",
        "https://xm.solov.cc/?token=abc+123",
        "https://xm.solov.cc/?token=%00",
        "https://xm.solov.cc/?token=%xx",
        "https://xm.solov.cc/#?token=1",
        "file:///tmp/code",
        "code one",
        &"x".repeat(257),
    ] {
        assert!(matches!(mail.reset(bad), Err(Error::Input(_))));
    }
    let temp = mail
        .reset(
            " https://xm.solov.cc/reset?email=other%40example.test&%74oken=example%2Bcode#ignored ",
        )
        .unwrap();
    assert!(temp.reveal() == GENERATED);
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn server_messages_and_account_existence_are_never_echoed() {
    for (status, body, expected) in [
        (429, "", Failure::RateLimited),
        (
            200,
            r#"{"success":false,"message":"sample@example.test not registered"}"#,
            Failure::MailRejected,
        ),
        (
            200,
            r#"{"success":false,"message_key":"Turnstile required"}"#,
            Failure::WebsiteRequired,
        ),
        (
            200,
            r#"{"success":false,"message_key":"too many requests"}"#,
            Failure::RateLimited,
        ),
        (200, "[true]", Failure::Network),
        (302, OK, Failure::Network),
        (503, OK, Failure::Network),
        (200, r#"{"success":true,"code":0}"#, Failure::Network),
    ] {
        let (client, wire) = mock(&[("mail", status, body)]);
        assert_eq!(client.send_recovery_email(ADDRESS).err(), Some(expected));
        assert!(!expected.message().contains(ADDRESS));
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn ambiguous_resets_are_consumed_and_cannot_be_replayed() {
    for (status, body) in [
        (0, ""),
        (503, r#"{"success":false}"#),
        (200, r#"{"success":true,"data":" "}"#),
        (200, r#"{"success":true,"data":"bad\r\n"}"#),
        (200, r#"{"success":true,"data":{"password":"wrong shape"}}"#),
        (200, r#"{"success":true,"data":"one","data":"two"}"#),
    ] {
        let (client, wire) = mock(&[("mail", 200, OK), ("reset", status, body)]);
        let mut mail = client.send_recovery_email(ADDRESS).unwrap();
        assert_eq!(mail.reset("example+code").err(), Some(Error::Unconfirmed));
        assert_eq!(
            mail.reset("example+code").err(),
            Some(Error::Service(Failure::Stale))
        );
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn explicit_code_rejection_allows_a_corrected_manual_attempt() {
    let (client, wire) = mock(&[
        ("mail", 200, OK),
        (
            "reset",
            200,
            r#"{"success":false,"message":"bad example+code"}"#,
        ),
        ("reset", 200, RESET),
    ]);
    let mut mail = client.send_recovery_email(ADDRESS).unwrap();
    let error = mail.reset("example+code").err().unwrap();
    assert_eq!(error, Error::Rejected);
    assert!(!error.message().contains("example+code"));
    assert!(mail.reset("example+code").is_ok());
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn validation_and_explicit_agreement_precede_the_temporary_login() {
    let (mut temp, wire) = submitted(&[]);
    for (new, confirm) in [
        ("1234567", "1234567"),
        (NEW, ""),
        (NEW, "different"),
        ("🌟🌟🌟🌟🌟🌟🌟🌟🌟🌟x", "🌟🌟🌟🌟🌟🌟🌟🌟🌟🌟x"),
    ] {
        assert_eq!(
            temp.login(Some((new, confirm)), true).err(),
            Some(Failure::InvalidIdentifier)
        );
    }
    assert_eq!(
        temp.login(None, false).err(),
        Some(Failure::InvalidIdentifier)
    );
    assert_eq!(
        temp.verify("123456", false).err(),
        Some(Failure::FactorExpired)
    );
    assert!(temp.reveal() == GENERATED);
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn temporary_only_login_does_not_try_to_change_the_password() {
    let (mut temp, wire) = submitted(&[
        ("login", 200, LOGIN),
        ("before", 200, PROFILE),
        ("logout", 200, OK),
    ]);
    let Outcome::Temporary(session) = temp.login(None, true).unwrap() else {
        panic!("expected session")
    };
    assert!(temp.reveal().is_empty());
    assert!(temp.take_login_password().is_none());
    assert!(session.sign_out());
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn cancelled_challenge_cannot_commit_an_earlier_password_choice() {
    let (mut temp, wire) = submitted(&[
        (
            "login",
            200,
            r#"{"success":true,"data":{"require_2fa":true,"flow_token":"example-flow"}}"#,
        ),
        ("login", 200, LOGIN),
        ("before", 200, PROFILE),
        ("logout", 200, OK),
    ]);
    assert!(matches!(
        temp.login(Some((NEW, NEW)), true),
        Ok(Outcome::Factor)
    ));
    temp.cancel_factor();
    assert_eq!(
        temp.verify("123456", false).err(),
        Some(Failure::FactorExpired)
    );
    assert!(!temp.factor_pending());
    assert!(temp.reveal() == GENERATED);
    let Outcome::Temporary(session) = temp.login(None, true).unwrap() else {
        panic!("new login must not reuse the earlier choice");
    };
    assert!(session.sign_out());
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn factor_is_completed_before_proof_and_rotation_is_rechecked() {
    let (mut temp, wire) = submitted(&[
        (
            "login",
            200,
            r#"{"success":true,"data":{"require_2fa":true,"flow_token":"example-flow"}}"#,
        ),
        (
            "factor",
            200,
            r#"{"success":false,"message":"invalid code"}"#,
        ),
        ("factor", 200, LOGIN),
        ("before", 200, PROFILE),
        ("proof", 200, PROOF),
        ("change", 200, CHANGED),
        ("after", 200, PROFILE),
        ("logout", 200, OK),
    ]);
    assert!(matches!(
        temp.login(Some((NEW, NEW)), true),
        Ok(Outcome::Factor)
    ));
    assert!(temp.factor_pending());
    assert_eq!(temp.login(None, true).err(), Some(Failure::Busy));
    assert_eq!(
        temp.verify("123456", false).err(),
        Some(Failure::IncorrectFactor)
    );
    assert!(temp.factor_pending());
    let Outcome::Changed(session) = temp.verify("123456", false).unwrap() else {
        panic!("expected rotation")
    };
    assert!(!temp.factor_pending());
    assert!(temp.reveal().is_empty());
    assert!(temp.take_login_password().is_none());
    assert!(session.sign_out());
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn mismatched_or_missing_email_never_receives_a_password_change() {
    for wrong in [
        r#"{"success":true,"data":{"id":7,"username":"preview","email":"another@example.test"}}"#,
        r#"{"success":true,"data":{"id":7,"username":"preview"}}"#,
    ] {
        let (mut temp, wire) = submitted(&[
            ("login", 200, LOGIN),
            ("before", 200, wrong),
            ("logout", 200, OK),
        ]);
        assert_eq!(
            temp.login(Some((NEW, NEW)), true).err(),
            Some(Failure::SessionLost)
        );
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn missing_invalid_or_wrong_scope_proofs_never_authorize_a_put() {
    for proof in [
        OK,
        r#"{"success":true,"data":{"proof_token":"one\r\ntwo"}}"#,
        r#"{"success":true,"data":{"proof_token":"example","scope":"unrelated"}}"#,
        r#"{"success":true,"data":{"proof_token":"example","expires_at":0}}"#,
        r#"{"success":false,"code":"SECURITY_PROOF_METHOD_MISMATCH"}"#,
    ] {
        let (mut temp, wire) = submitted(&[
            ("login", 200, LOGIN),
            ("before", 200, PROFILE),
            ("proof", 200, proof),
            ("before", 200, PROFILE),
            ("logout", 200, OK),
        ]);
        let Outcome::Refused {
            session: Some(session),
            ..
        } = temp.login(Some((NEW, NEW)), true).unwrap()
        else {
            panic!("expected no write")
        };
        assert!(temp.reveal() == GENERATED);
        assert!(session.sign_out());
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn refusal_only_keeps_the_session_if_the_same_account_is_still_active() {
    for live in [true, false] {
        let (mut temp, wire) = submitted(&[
            ("login", 200, LOGIN),
            ("before", 200, PROFILE),
            ("proof", 200, PROOF),
            (
                "change",
                400,
                r#"{"success":false,"code":"CURRENT_PASSWORD_INVALID"}"#,
            ),
            ("before", if live { 200 } else { 401 }, PROFILE),
            ("logout", 200, OK),
        ]);
        let Outcome::Refused { session, reason } = temp.login(Some((NEW, NEW)), true).unwrap()
        else {
            panic!("expected refusal")
        };
        assert_eq!(reason, Failure::Credentials);
        assert_eq!(session.is_some(), live);
        assert!(temp.reveal() == GENERATED);
        assert!(temp.take_login_password().is_none());
        if let Some(session) = session {
            assert!(session.sign_out());
        }
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn ambiguous_changes_never_replay_login_or_reuse_the_temporary_password() {
    for (status, body) in [
        (0, ""),
        (200, "gateway"),
        (500, r#"{"success":false}"#),
        (401, r#"{"success":false,"code":"AUTH_TOKEN_EXPIRED"}"#),
    ] {
        let (mut temp, wire) = submitted(&[
            ("login", 200, LOGIN),
            ("before", 200, PROFILE),
            ("proof", 200, PROOF),
            ("change", status, body),
            ("logout", 200, OK),
        ]);
        assert!(matches!(
            temp.login(Some((NEW, NEW)), true),
            Ok(Outcome::Unconfirmed)
        ));
        assert!(temp.reveal().is_empty());
        assert_eq!(temp.login(None, true).err(), Some(Failure::Stale));
        assert!(temp.take_login_password().unwrap().as_str() == NEW);
        assert!(temp.take_login_password().is_none());
        assert!(wire.0.lock().unwrap().is_empty());
    }
}

#[test]
fn change_success_followed_by_a_wrong_account_requires_fresh_login() {
    let (mut temp, wire) = submitted(&[
        ("login", 200, LOGIN),
        ("before", 200, PROFILE),
        ("proof", 200, PROOF),
        ("change", 200, CHANGED),
        (
            "after",
            200,
            r#"{"success":true,"data":{"id":8,"username":"preview","email":"sample@example.test"}}"#,
        ),
        ("logout", 200, OK),
    ]);
    assert!(matches!(
        temp.login(Some((NEW, NEW)), true),
        Ok(Outcome::ChangedSignInAgain)
    ));
    assert!(temp.reveal().is_empty());
    assert!(temp.take_login_password().unwrap().as_str() == NEW);
    assert!(wire.0.lock().unwrap().is_empty());
}

#[test]
fn remembered_password_cleanup_needs_a_proven_owner_on_the_same_site() {
    let (temp, _) = submitted(&[]);
    let hints = |alias: &str| match alias {
        "sample@example.test" | "preview" => AccountId::new(Realm::Xingmang, 7),
        "legacy" => AccountId::new(Realm::Legacy, 7),
        "different" => AccountId::new(Realm::Xingmang, 8),
        _ => None,
    };
    assert!(temp.matches_remembered(Realm::Xingmang, "Sample＠example。test", |_| None));
    assert!(temp.matches_remembered(Realm::Xingmang, "preview", hints));
    assert!(!temp.matches_remembered(Realm::Legacy, ADDRESS, hints));
    for name in ["unknown", "legacy", "different", ""] {
        assert!(!temp.matches_remembered(Realm::Xingmang, name, hints));
    }
    assert!(
        !temp.matches_remembered(Realm::Xingmang, "preview", |_| AccountId::new(
            Realm::Legacy,
            7
        ))
    );
}

#[test]
fn offline_example_never_depends_on_an_online_account() {
    let client = Client::sample(Realm::Xingmang);
    assert!(client.send_recovery_email(ADDRESS).is_err());
    let mut mail = client.send_recovery_email("preview@example.test").unwrap();
    assert!(mail.reset("wrong-sample").is_err());
    let mut temp = mail.reset("sample-reset").unwrap();
    assert!(matches!(
        temp.login(Some((NEW, NEW)), true),
        Ok(Outcome::Factor)
    ));
    let Outcome::Changed(session) = temp.verify("123456", false).unwrap() else {
        panic!("expected sample session")
    };
    assert!(session.sign_out());
}
