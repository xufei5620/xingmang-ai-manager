use super::*;
use crate::{
    AccountId, Body, Client, Line, Route, recovery::Operation as Password, transport::Exchange,
};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use xingmang_account_core::Remember;
use zeroize::Zeroizing;

type Reply = std::result::Result<Response, Failure>;
struct Script<F>(F);

impl<F: Fn(Call<'_>) -> Reply + Send + Sync> Exchange for Script<F> {
    fn send(&self, _route: Route, call: Call<'_>) -> Reply {
        (self.0)(call)
    }
}

fn reply(status: u16, value: Value) -> Reply {
    Ok(Response {
        status,
        body: Body::new(serde_json::to_vec(&value).unwrap()),
    })
}

fn primary(data: Value) -> Reply {
    reply(200, json!({"success":true,"data":data}))
}

fn profile() -> Reply {
    primary(
        json!({"id":71, "username":"preview", "display_name":"示例", "email":"preview@example.test"}),
    )
}

fn proof() -> Reply {
    primary(json!({"method":"password", "scope":"account.password.change","proof_token":"one-use"}))
}

fn client(f: impl Fn(Call<'_>) -> Reply + Send + Sync + 'static) -> Session {
    let owner = Client {
        route: Route {
            realm: Realm::Xingmang,
            line: Line::Direct,
        },
        wire: Arc::new(Script(f)),
    };
    owner
        .check(Bearer {
            account: AccountId::new(Realm::Xingmang, 71).unwrap(),
            token: Zeroizing::new("before".to_owned()),
            expires_at_ms: None,
        })
        .unwrap()
}

#[test]
fn primary_verifies_then_submits_once_and_retires_existing_readers() {
    let counter = Arc::new(AtomicUsize::new(0));
    let step = counter.clone();
    let mut s = client(move |call| {
        let index = step.fetch_add(1, Ordering::SeqCst);
        match call {
            Call::User(auth) => {
                assert!(matches!(
                    (index, auth.token.as_str()),
                    (0, "before") | (3, "after") | (4, "after")
                ));
                profile()
            }
            Call::Recovery(Password::Proof(auth, body)) => {
                assert!(index == 1 && auth.token.as_str() == "before");
                let check: Value = serde_json::from_slice(&body).unwrap();
                assert!(
                    check
                        == json!({"method":"password","scope":"account.password.change","password":" old "})
                );
                proof()
            }
            Call::Recovery(Password::Change(auth, body, token)) => {
                assert!(index == 2 && auth.token.as_str() == "before" && token == "one-use");
                let write: Value = serde_json::from_slice(&body).unwrap();
                assert!(write == json!({"original_password":" old ","password":" sample "}));
                primary(json!({"access_token":"after","token_type":"Bearer"}))
            }
            Call::Logout(auth) => {
                assert!(index == 5 && auth.token.as_str() == "after");
                primary(Value::Null)
            }
            _ => panic!("unexpected request"),
        }
    });
    let permit = s.installation().unwrap();
    assert_eq!(
        s.change_password(" old ", " sample ", " sample "),
        Ok(PasswordChange::Renewed)
    );
    assert!(!permit.current());
    assert!(
        s.installation()
            .unwrap()
            .authorized()
            .unwrap()
            .token
            .as_str()
            == "after"
    );
    s.refresh_profile().unwrap();
    assert!(s.sign_out());
    assert_eq!(counter.load(Ordering::SeqCst), 6);
}

#[test]
fn proof_failure_never_sends_the_new_password_or_ends_a_working_login() {
    let mut s = client(|call| match call {
        Call::User(_) => profile(),
        Call::Recovery(Password::Proof(..)) => reply(
            403,
            json!({"success":false,
            "code":"SECURITY_VERIFICATION_FAILED","message":"ignore-private-message"}),
        ),
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("the password must not have been submitted"),
    });
    let permit = s.installation().unwrap();
    let result = s.change_password("wrong", "new-pass", "new-pass");
    assert_eq!(result, Err(Problem::IncorrectPassword));
    assert!(!result.unwrap_err().message().contains("ignore-private"));
    assert!(permit.current());
    s.refresh_profile().unwrap();
    assert!(s.sign_out());
}

#[test]
fn lost_receipts_invalidate_the_old_login_and_never_ask_for_a_retry() {
    for mode in 0..4 {
        let mut s = client(move |call| match call {
            Call::User(_) => profile(),
            Call::Recovery(Password::Proof(..)) => proof(),
            Call::Recovery(Password::Change(..)) => match mode {
                0 => Err(Failure::Timeout),
                1 => reply(401, json!({"success":false,"code":"AUTH_SESSION_LOST"})),
                2 => reply(503, json!({"success":false,"message":"do not show this"})),
                _ => reply(200, json!({"unexpected":"private"})),
            },
            _ => panic!("no further operation on a lost session"),
        });
        let watch = s.watch_profile().unwrap();
        let permit = s.installation().unwrap();
        let result = s.change_password("old", "new-pass", "new-pass");
        assert_eq!(result, Err(Problem::PasswordUnconfirmed));
        assert!(result.unwrap_err().message().contains("请勿重复"));
        assert!(s.expired() && watch.current().is_none() && !permit.current());
        assert_eq!(s.refresh_profile(), Err(Failure::SessionLost));
    }
}

#[test]
fn a_confirmed_change_is_never_reported_as_rejected_if_reauthentication_is_required() {
    for rotated in [false, true] {
        let mut s = client(move |call| match call {
            Call::User(auth) if auth.token.as_str() == "before" => profile(),
            Call::Recovery(Password::Proof(..)) => proof(),
            Call::Recovery(Password::Change(..)) if rotated => {
                primary(json!({"access_token":"unexpected-user"}))
            }
            Call::Recovery(Password::Change(..)) => primary(Value::Null),
            Call::User(_) => primary(json!({"id":72,"username":"stranger"})),
            _ => panic!("unexpected request"),
        });
        assert_eq!(
            s.change_password("old", "new-pass", "new-pass"),
            Ok(PasswordChange::SignInAgain)
        );
        assert!(s.expired());
        assert_eq!(s.profile().name, "preview");
    }
}

#[test]
fn remembered_password_actions_require_a_matching_record_and_an_unambiguous_result() {
    let s = super::tests::session(Realm::Xingmang);
    let profile = s.profile();
    let owner = profile.account;
    let other = AccountId::new(Realm::Xingmang, 72).unwrap();
    let ok = Ok(PasswordChange::Renewed);
    let lost = Err(Problem::PasswordUnconfirmed);
    let plan = |realm, id: &str, hint, outcome| {
        remembered_password_action(profile, realm, id, |_| hint, outcome)
    };
    assert_eq!(
        plan(Realm::Xingmang, &profile.name, None, ok),
        Remember::Save
    );
    assert_eq!(
        plan(Realm::Xingmang, "preview@example.test", Some(owner), lost),
        Remember::Clear
    );
    for outcome in [ok, lost, Err(Problem::IncorrectPassword)] {
        assert_eq!(
            plan(Realm::Xingmang, &profile.name, Some(other), outcome),
            Remember::LeaveUnchanged
        );
        assert_eq!(
            plan(Realm::Legacy, &profile.name, Some(owner), outcome),
            Remember::LeaveUnchanged
        );
        assert_eq!(
            plan(Realm::Xingmang, "unknown", None, outcome),
            Remember::LeaveUnchanged
        );
    }
    assert_eq!(
        plan(
            Realm::Xingmang,
            &profile.name,
            Some(owner),
            Err(Problem::IncorrectPassword)
        ),
        Remember::LeaveUnchanged
    );
}

#[test]
fn only_a_display_name_and_the_unchanged_login_are_sent_to_update_self() {
    let changed = Arc::new(AtomicUsize::new(0));
    let state = changed.clone();
    let mut s = client(move |call| match call {
        Call::User(_) if state.load(Ordering::SeqCst) == 0 => profile(),
        Call::Personal(
            _,
            Operation {
                action: Action::Name(body),
                ..
            },
        ) => {
            let input: Value = serde_json::from_slice(&body).unwrap();
            assert!(input == json!({"username":"preview","display_name":"新名"}));
            state.fetch_add(1, Ordering::SeqCst);
            primary(Value::Null)
        }
        Call::User(_) => primary(json!({"id":71,"username":"preview","display_name":"新名"})),
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("unexpected request"),
    });
    assert_eq!(s.update_display_name(" 示例 "), Err(Problem::Unchanged));
    s.update_display_name(" 新名 ").unwrap();
    assert_eq!(s.display_name(), Some("新名"));
    assert_eq!(s.profile().name, "preview");
    assert_eq!(changed.load(Ordering::SeqCst), 1);
    assert!(s.sign_out());
}

#[test]
fn untrusted_device_metadata_cannot_become_navigation_or_free_form_ui_text() {
    let mut s = client(|call| match call {
        Call::User(_) => profile(),
        Call::Personal(
            _,
            Operation {
                action: Action::List,
                ..
            },
        ) => primary(json!([
            {"sid":"../../wrong","current":false},
            {"sid":"a0000000-0000-4000-8000-000000000001","current":true,"user_agent":"private string"},
            {"sid":"a0000000-0000-4000-8000-000000000002","current":false,"user_agent":"private Edge/12 Chrome/4 Windows","ip":"invalid and private","last_active_at":now()/1000 - 320}
        ])),
        Call::Personal(
            _,
            Operation {
                action: Action::One(_),
                ..
            },
        ) => primary(json!({"current":false,"revoked_sid":"wrong"})),
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("unexpected request"),
    });
    let rows = s.devices().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].kind, "其他设备");
    assert_eq!(rows[1].kind, "Edge 浏览器 · Windows 电脑");
    assert_eq!(rows[1].activity(), "5 分钟前活动");
    assert_eq!(s.revoke_device(&rows[1]), Err(Problem::Unconfirmed));
    assert!(s.revoke_other_devices().is_err());
    assert!(s.sign_out());
}

#[test]
fn an_empty_or_failed_device_load_cannot_authorize_a_bulk_write() {
    let reads = AtomicUsize::new(0);
    let mut s = client(move |call| match call {
        Call::User(_) => profile(),
        Call::Personal(
            _,
            Operation {
                action: Action::List,
                ..
            },
        ) => match reads.fetch_add(1, Ordering::SeqCst) {
            0 => primary(json!([])),
            1 => primary(json!([{"sid":"a0000000-0000-4000-8000-000000000003","current":false}])),
            _ => Err(Failure::Network),
        },
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("unexpected write"),
    });
    assert!(s.devices().unwrap().is_empty());
    assert!(s.revoke_other_devices().is_err());
    let list = s.devices().unwrap();
    assert!(s.devices().is_err());
    assert!(s.revoke_device(&list[0]).is_err() && s.revoke_other_devices().is_err());
    assert!(s.sign_out());
}

#[test]
fn existing_reads_finish_before_verification_and_renewal_invalidates_old_watches() {
    use std::{sync::mpsc, thread, time::Duration};
    let (send, receive) = mpsc::channel();
    let mut s = client(move |call| match call {
        Call::User(_) => profile(),
        Call::Recovery(Password::Proof(..)) => {
            send.send(()).unwrap();
            proof()
        }
        Call::Recovery(Password::Change(..)) => primary(json!({"access_token":"rotated"})),
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("unexpected request"),
    });
    let watch = s.watch_profile().unwrap();
    let permit = s.installation().unwrap();
    let reading = permit.authorized().unwrap();
    thread::scope(|scope| {
        let (enter, started) = mpsc::channel();
        let account = &mut s;
        let change = scope.spawn(move || {
            enter.send(()).unwrap();
            account.change_password("old", "new-pass", "new-pass")
        });
        started.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(matches!(
            receive.recv_timeout(Duration::from_millis(40)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        drop(reading);
        receive.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(change.join().unwrap(), Ok(PasswordChange::Renewed));
    });
    assert!(watch.current().is_none() && !permit.current());
    assert_eq!(
        s.watch_profile().unwrap().current(),
        Some(s.profile().account)
    );
    assert!(s.sign_out());
}

#[test]
fn active_device_replies_clear_the_affected_login_and_reject_future_requests() {
    let mut s = client(|call| match call {
        Call::User(_) => profile(),
        Call::Personal(
            _,
            Operation {
                action: Action::List,
                ..
            },
        ) => primary(json!([
            {"sid":"a0000000-0000-4000-8000-000000000003","current":false}
        ])),
        Call::Personal(
            _,
            Operation {
                action: Action::One(id),
                ..
            },
        ) => primary(json!({"current":true,"revoked_sid":id})),
        _ => panic!("unexpected request after expiration"),
    });
    let list = s.devices().unwrap();
    assert_eq!(
        s.revoke_device(&list[0]),
        Err(Problem::Service(Failure::SessionLost))
    );
    assert!(s.expired() && s.devices().is_err());
}

#[test]
fn password_refusal_and_network_loss_have_different_legacy_outcomes() {
    for lost in [false, true] {
        let legacy = Client {
            route: Route {
                realm: Realm::Legacy,
                line: Line::Primary,
            },
            wire: Arc::new(Script(move |call: Call<'_>| match call {
                Call::User(_) => reply(
                    200,
                    json!({"code":0,"data":{
                        "id":71,"username":"preview","status":"active","balance":1.0,"email":"preview@example.test"
                    }}),
                ),
                Call::Personal(
                    _,
                    Operation {
                        action: Action::LegacyPassword(body),
                        ..
                    },
                ) => {
                    let input: Value = serde_json::from_slice(&body).unwrap();
                    assert!(input == json!({"old_password":"old","new_password":" new  "}));
                    if lost {
                        Err(Failure::Network)
                    } else {
                        reply(200, json!({"code":400,"message":"private"}))
                    }
                }
                _ => panic!("legacy must never verify a password or send a logout request"),
            })),
        };
        let mut s = legacy
            .check(Bearer {
                account: AccountId::new(Realm::Legacy, 71).unwrap(),
                token: Zeroizing::new("legacy-login".into()),
                expires_at_ms: None,
            })
            .unwrap();
        let outcome = s.change_password("old", " new  ", " new  ");
        assert_eq!(
            outcome,
            Err(if lost {
                Problem::PasswordUnconfirmed
            } else {
                Problem::Refused
            })
        );
        assert_eq!(s.expired(), lost);
    }
}

#[test]
fn private_tokens_and_foreign_accounts_cannot_become_display_names() {
    let mut s = client(|call| match call {
        Call::User(_) => {
            primary(json!({"id":71,"username":"preview","display_name":"echo-before"}))
        }
        Call::Logout(_) => primary(Value::Null),
        _ => panic!("unexpected request"),
    });
    assert!(s.display_name().is_none());
    assert_eq!(s.update_display_name(" "), Err(Problem::DisplayName));
    assert!(s.sign_out());
}

#[test]
fn operations_are_realm_bound_and_a_device_path_accepts_only_uuid_segments() {
    let practice = practice::Practice::default();
    let account = AccountId::new(Realm::Xingmang, 71).unwrap();
    let old = AccountId::new(Realm::Legacy, 71).unwrap();
    let list = Operation {
        action: Action::List,
        practice: &practice,
    };
    assert_eq!(
        list.path(Realm::Xingmang, account).unwrap(),
        "/api/user/sessions"
    );
    assert!(list.path(Realm::Legacy, old).is_err() && list.path(Realm::Xingmang, old).is_err());
    for id in [
        "..",
        "../../other",
        "a0000000-0000-4000-8000-000000000001?other",
        "a0000000-0000-4000-1000-000000000001",
    ] {
        let op = Operation {
            action: Action::One(id),
            practice: &practice,
        };
        assert!(op.path(Realm::Xingmang, account).is_err());
    }
    let password = Operation {
        action: Action::LegacyPassword(Body::new(b"{}".to_vec())),
        practice: &practice,
    };
    assert_eq!(
        password.path(Realm::Legacy, old).unwrap(),
        "/api/v1/user/password"
    );
    assert!(password.path(Realm::Xingmang, account).is_err());
    #[cfg(feature = "https")]
    {
        assert_eq!(password.method(), reqwest::Method::PUT);
        assert_eq!(list.method(), reqwest::Method::GET);
        assert_eq!(
            Operation {
                action: Action::Others,
                practice: &practice
            }
            .method(),
            reqwest::Method::POST
        );
        assert_eq!(
            Operation {
                action: Action::One("a0000000-0000-4000-8000-000000000001"),
                practice: &practice
            }
            .method(),
            reqwest::Method::DELETE
        );
    }
}
